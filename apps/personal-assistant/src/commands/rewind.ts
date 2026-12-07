// Session rewind with filesystem rollback & branch preservation (PA-CTX-04):
// Restores conversation state and modified files back to a target user turn while keeping
// the original branch intact and explicitly warning on non-rollbackable external side effects.

import { join } from "node:path";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AssistantRuntime } from "../extension.ts";
import { appendJsonlAtomic } from "../runtime/file-lock.ts";
import type { BackupSnapshotRecord, RollbackBackupStore } from "../security/rollback-guard.ts";

export interface RewindPlan {
	sessionId: string;
	targetTurnIndex: number;
	targetEntryId?: string;
	targetTimestamp: string;
	targetPromptPreview: string;
	originalBranchHeadId?: string;
	snapshotsToRestore: BackupSnapshotRecord[];
	nonRollbackableSideEffects: string[];
}

export interface RewindBranchRecord {
	timestamp: string;
	sessionId: string;
	targetTurnIndex: number;
	targetEntryId?: string;
	preservedOriginalHeadId?: string;
	restoredFiles: string[];
	nonRollbackableWarnings: string[];
}

export interface RewindExecutionResult {
	ok: boolean;
	restoredFiles: string[];
	failedFiles: Array<{ path: string; error: string }>;
	preservedOriginalHeadId?: string;
	nonRollbackableWarnings: string[];
	message: string;
}

export interface AttachRewindOptions {
	rollbackStore: RollbackBackupStore;
}

const NON_ROLLBACKABLE_TOOLS = new Set([
	"web_search",
	"fetch_url",
	"mcp_call",
	"host_git",
	"clipboard_write",
	"bash",
	"monitor_shell",
]);

/** Build a deterministic preview plan for rewinding a session and filesystem state to a 1-based user turn. */
export function buildRewindPlan(params: {
	sessionId: string;
	targetTurn: number;
	entries: readonly SessionEntry[];
	rollbackStore: RollbackBackupStore;
}): { ok: true; plan: RewindPlan } | { ok: false; message: string } {
	if (!Number.isInteger(params.targetTurn) || params.targetTurn < 1) {
		return { ok: false, message: `无效的轮次号 "${params.targetTurn}"，必须为从 1 开始的正整数。` };
	}

	const userEntries: Array<{ index: number; entry: SessionEntry; preview: string }> = [];
	for (let i = 0; i < params.entries.length; i++) {
		const entry = params.entries[i];
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const text = extractText(entry.message.content).trim();
		if (!text || text.startsWith("<agent_status>")) continue;
		userEntries.push({ index: i, entry, preview: text.replace(/\s+/g, " ").slice(0, 80) });
	}

	if (userEntries.length === 0) {
		return { ok: false, message: "当前会话尚无可供回退的用户轮次。" };
	}

	if (params.targetTurn > userEntries.length) {
		return {
			ok: false,
			message: `轮次号 ${params.targetTurn} 超出范围（当前会话共有 ${userEntries.length} 轮用户输入）。`,
		};
	}

	const target = userEntries[params.targetTurn - 1];
	const targetTimestamp = target.entry.timestamp;
	const originalBranchHeadId = params.entries[params.entries.length - 1]?.id;

	// Collect all snapshots taken at or after targetTimestamp; for each originalPath keep the EARLIEST snapshot
	// in that range so restoring rolls back every subsequent edit to the pre-turn state.
	const allSnapshotsNewestFirst = params.rollbackStore.listSnapshots(params.sessionId);
	const earliestPerFile = new Map<string, BackupSnapshotRecord>();
	for (const snap of [...allSnapshotsNewestFirst].reverse()) {
		if (snap.timestamp.localeCompare(targetTimestamp) >= 0) {
			if (!earliestPerFile.has(snap.originalPath)) {
				earliestPerFile.set(snap.originalPath, snap);
			}
		}
	}
	const snapshotsToRestore = [...earliestPerFile.values()];

	// Identify non-rollbackable side effects executed after the target turn
	const nonRollbackableSideEffects: string[] = [];
	for (let i = target.index; i < params.entries.length; i++) {
		const entry = params.entries[i];
		if (entry.type !== "message") continue;
		if (entry.message.role === "assistant" && Array.isArray(entry.message.content)) {
			for (const block of entry.message.content) {
				if (block.type === "toolCall" && NON_ROLLBACKABLE_TOOLS.has(block.name)) {
					const desc = `${block.name} (${entry.timestamp})`;
					if (!nonRollbackableSideEffects.includes(desc)) {
						nonRollbackableSideEffects.push(desc);
					}
				}
			}
		}
	}

	return {
		ok: true,
		plan: {
			sessionId: params.sessionId,
			targetTurnIndex: params.targetTurn,
			targetEntryId: target.entry.id,
			targetTimestamp,
			targetPromptPreview: target.preview,
			originalBranchHeadId,
			snapshotsToRestore,
			nonRollbackableSideEffects,
		},
	};
}

/** Execute an approved RewindPlan: restore files via pre-write snapshots and preserve original branch metadata. */
export function executeRewindPlan(
	plan: RewindPlan,
	rollbackStore: RollbackBackupStore,
	options: { branchLogPath?: string } = {},
): RewindExecutionResult {
	const restoredFiles: string[] = [];
	const failedFiles: Array<{ path: string; error: string }> = [];

	for (const snap of plan.snapshotsToRestore) {
		const res = rollbackStore.rollback(plan.sessionId, snap.id);
		if (res.ok && res.restoredPath) {
			restoredFiles.push(res.restoredPath);
		} else {
			failedFiles.push({ path: snap.originalPath, error: res.message });
		}
	}

	const branchRecord: RewindBranchRecord = {
		timestamp: new Date().toISOString(),
		sessionId: plan.sessionId,
		targetTurnIndex: plan.targetTurnIndex,
		targetEntryId: plan.targetEntryId,
		preservedOriginalHeadId: plan.originalBranchHeadId,
		restoredFiles,
		nonRollbackableWarnings: plan.nonRollbackableSideEffects,
	};

	if (options.branchLogPath) {
		appendJsonlAtomic(options.branchLogPath, branchRecord);
	}

	const lines = [
		`已回退至第 ${plan.targetTurnIndex} 轮（"${plan.targetPromptPreview}"），原分支头 ${plan.originalBranchHeadId ?? "(unknown)"} 已保留未销毁。`,
		`- 已恢复文件数：${restoredFiles.length}`,
	];
	for (const f of restoredFiles) {
		lines.push(`  * ${f}`);
	}
	if (failedFiles.length > 0) {
		lines.push(`- 恢复失败文件数：${failedFiles.length}`);
		for (const fail of failedFiles) {
			lines.push(`  * ${fail.path}: ${fail.error}`);
		}
	}
	if (plan.nonRollbackableSideEffects.length > 0) {
		lines.push(`- [警告] 以下外部/不可回滚副作用无法自动撤销，请知悉：${plan.nonRollbackableSideEffects.join("; ")}`);
	}

	return {
		ok: failedFiles.length === 0,
		restoredFiles,
		failedFiles,
		preservedOriginalHeadId: plan.originalBranchHeadId,
		nonRollbackableWarnings: plan.nonRollbackableSideEffects,
		message: lines.join("\n"),
	};
}

/** Register the /rewind <turn> command onto pi's ExtensionAPI. */
export function attachRewindCommand(pi: ExtensionAPI, runtime: AssistantRuntime, options: AttachRewindOptions): void {
	const branchLogPath = join(runtime.workspace.root, ".pi", "rewind-branches.jsonl");

	pi.registerCommand("rewind", {
		description: "将对话与工作区文件同步回退至指定用户轮次并保留原分支：/rewind <轮次号>",
		handler: async (args, ctx) => {
			const rawTurn = args.trim();
			const targetTurn = Number.parseInt(rawTurn, 10);
			if (!rawTurn || Number.isNaN(targetTurn)) {
				notifyOrLog(ctx, "用法：/rewind <用户轮次号>（从 1 开始，如 /rewind 2）", "warning");
				return;
			}

			const sessionId = ctx.sessionManager.getSessionId();
			const entries = ctx.sessionManager.getBranch();
			const planned = buildRewindPlan({
				sessionId,
				targetTurn,
				entries,
				rollbackStore: options.rollbackStore,
			});

			if (!planned.ok) {
				notifyOrLog(ctx, planned.message, "warning");
				return;
			}

			const { plan } = planned;
			const summaryParts = [
				`准备回退至第 ${plan.targetTurnIndex} 轮（"${plan.targetPromptPreview}"），将恢复 ${plan.snapshotsToRestore.length} 个文件，并保留原分支 ${plan.originalBranchHeadId ?? "(head)"}。`,
			];
			if (plan.nonRollbackableSideEffects.length > 0) {
				summaryParts.push(`不可回滚副作用警告：${plan.nonRollbackableSideEffects.join(", ")}`);
			}

			if (runtime.hitlStore) {
				const decision = await runtime.hitlStore.promptForApproval(ctx, {
					sessionId,
					runId: runtime.taskRunManager?.getActiveRun()?.runId,
					tool: "rewind",
					args: { targetTurn, files: plan.snapshotsToRestore.map((s) => s.originalPath) },
					targetScope: `session:${sessionId}#turn-${targetTurn}`,
					actionSummary: summaryParts.join(" "),
					riskLevel: plan.snapshotsToRestore.length > 0 ? "high" : "medium",
					affectedPaths: plan.snapshotsToRestore.map((s) => s.originalPath),
				});
				if (!decision.approved) {
					notifyOrLog(ctx, `已取消 /rewind：${decision.reason ?? "未获确认"}`, "info");
					return;
				}
			} else if (!ctx.hasUI) {
				notifyOrLog(ctx, "非交互模式下 /rewind 需要人工确认，已按 fail-closed 中止。", "warning");
				return;
			}

			const result = executeRewindPlan(plan, options.rollbackStore, { branchLogPath });
			if (typeof pi.appendEntry === "function") {
				pi.appendEntry("pa-rewind-branch", {
					targetTurnIndex: plan.targetTurnIndex,
					targetEntryId: plan.targetEntryId,
					preservedOriginalHeadId: plan.originalBranchHeadId,
					restoredFiles: result.restoredFiles,
					nonRollbackableWarnings: result.nonRollbackableWarnings,
				});
			}
			notifyOrLog(ctx, result.message, result.ok ? "info" : "warning");
		},
	});
}

function extractText(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
	if (typeof content === "string") return content;
	return content
		.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

function notifyOrLog(
	ctx: { hasUI: boolean; ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
	message: string,
	type: "info" | "warning" | "error",
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, type);
	} else {
		console.log(message);
	}
}
