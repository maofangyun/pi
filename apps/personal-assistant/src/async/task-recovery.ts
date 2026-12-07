// Cross-process TaskRun checkpoint persistence and /runs, /resume <runId> recovery (PA-ASY-01, ORC-003, UX-005).

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TodoItem, TodoStore } from "../context/todo.ts";
import type { AssistantRuntime } from "../extension.ts";
import { withFileLockSync } from "../runtime/file-lock.ts";
import { CURRENT_SCHEMA_VERSIONS } from "../runtime/schema-version.ts";
import { isTerminalTaskRunStatus, type TaskRunManager, type TaskRunRecord } from "../runtime/task-run.ts";
import type { SideEffectIdempotencyLedger } from "../security/rollback-guard.ts";
import type { ApprovalTicket } from "../tools/hitl.ts";

export interface TaskCheckpointRecord {
	version: 1;
	schema_version?: number;
	run: TaskRunRecord;
	todos: TodoItem[];
	pendingApproval?: ApprovalTicket;
	completedIdempotencyKeys: string[];
	ephemeralContainerIds: string[];
	processPid: number;
	checkpointedAt: string;
	unrecoverableReason?: string;
}

export interface TaskRecoveryEvaluation {
	outcome: "recoverable" | "unrecoverable" | "already_terminal" | "not_found";
	checkpoint?: TaskCheckpointRecord;
	message: string;
	resumeContext?: string;
}

export interface AttachTaskRecoveryOptions {
	taskRunManager: TaskRunManager;
	todoStore: TodoStore;
	idempotencyLedger?: SideEffectIdempotencyLedger;
	getActiveEphemeralContainers?: () => string[];
	getPendingApproval?: (runId: string) => ApprovalTicket | undefined;
	processPid?: number;
}

/** Local checkpoint store persisting TaskRun state across process crashes and restarts. */
export class TaskCheckpointStore {
	private readonly checkpointsDir: string;

	constructor(checkpointsDir: string) {
		this.checkpointsDir = checkpointsDir;
	}

	/** Persist a TaskCheckpointRecord atomically under .pi/task-checkpoints/<runId>.json (PA-NFR-02, PA-NFR-03). */
	save(checkpoint: TaskCheckpointRecord): string {
		const filePath = join(this.checkpointsDir, `${sanitizeSegment(checkpoint.run.runId)}.json`);
		const stamped: TaskCheckpointRecord = {
			...checkpoint,
			schema_version: checkpoint.schema_version ?? CURRENT_SCHEMA_VERSIONS.checkpoint,
		};
		withFileLockSync(filePath, () => {
			mkdirSync(dirname(filePath), { recursive: true });
			writeFileSync(filePath, JSON.stringify(stamped, null, 2), "utf8");
		});
		return filePath;
	}

	/** Load a persisted checkpoint by runId. */
	load(runId: string): TaskCheckpointRecord | undefined {
		const filePath = join(this.checkpointsDir, `${sanitizeSegment(runId)}.json`);
		if (!existsSync(filePath)) return undefined;
		try {
			return JSON.parse(readFileSync(filePath, "utf8")) as TaskCheckpointRecord;
		} catch {
			return undefined;
		}
	}

	/** List all persisted checkpoints sorted by most recent update first. */
	listAll(): TaskCheckpointRecord[] {
		if (!existsSync(this.checkpointsDir)) return [];
		const files = readdirSync(this.checkpointsDir).filter((f) => f.endsWith(".json"));
		const records: TaskCheckpointRecord[] = [];
		for (const file of files) {
			try {
				const parsed = JSON.parse(readFileSync(join(this.checkpointsDir, file), "utf8")) as TaskCheckpointRecord;
				if (parsed.run?.runId) records.push(parsed);
			} catch {
				// Ignore corrupted checkpoint files.
			}
		}
		records.sort((a, b) => b.checkpointedAt.localeCompare(a.checkpointedAt));
		return records;
	}

	/**
	 * Evaluate whether a persisted run can safely resume after a process restart.
	 * If an ephemeral container execution was lost across process exit, converges status to partially_completed/failed.
	 */
	evaluateRecovery(runId: string, currentPid = process.pid): TaskRecoveryEvaluation {
		const cp = this.load(runId);
		if (!cp) {
			return {
				outcome: "not_found",
				message: `未找到 runId="${runId}" 对应的检查点记录。请先运行 /runs 查看历史运行列表。`,
			};
		}

		if (isTerminalTaskRunStatus(cp.run.status) && cp.run.status !== "partially_completed") {
			return {
				outcome: "already_terminal",
				checkpoint: cp,
				message: `任务 ${runId} 已处于终态 "${cp.run.status}"（原因：${cp.run.terminationReason ?? "已结束"}），无需续跑。`,
			};
		}

		// Ephemeral sandbox containers do not survive an unexpected host/process crash.
		if (cp.ephemeralContainerIds.length > 0 && cp.processPid !== currentPid) {
			const completedTodos = cp.todos.filter((t) => t.status === "completed");
			const hasProgress = completedTodos.length > 0 || cp.completedIdempotencyKeys.length > 0;
			const nextStatus = hasProgress ? "partially_completed" : "failed";
			const reason = `不可恢复：原进程 (PID=${cp.processPid}) 退出后临时沙箱容器 (${cp.ephemeralContainerIds.join(", ")}) 已销毁，无法恢复容器内瞬态执行现场。已完成步骤：${completedTodos.length} 项 TODO / ${cp.completedIdempotencyKeys.length} 项幂等副作用。`;
			cp.run.status = nextStatus;
			cp.run.endedAt = new Date().toISOString();
			cp.run.terminationReason = reason;
			cp.unrecoverableReason = reason;
			cp.checkpointedAt = cp.run.endedAt;
			this.save(cp);

			return {
				outcome: "unrecoverable",
				checkpoint: cp,
				message: `任务 ${runId} 无法直接续跑，已收敛为 ${nextStatus}。${reason}`,
			};
		}

		const completedCount = cp.todos.filter((t) => t.status === "completed").length;
		const remaining = cp.todos.filter((t) => t.status === "pending" || t.status === "in_progress");
		const resumeLines = [
			`[检查点恢复 | runId=${cp.run.runId} | 原状态=${cp.run.status}]`,
			`任务目标：${cp.run.goal}`,
			`已完成：${completedCount} 项 TODO，${cp.completedIdempotencyKeys.length} 项已提交幂等副作用（续跑时将自动跳过重复副作用）。`,
		];
		if (cp.pendingApproval) {
			resumeLines.push(
				`待确认审批快照：approvalId=${cp.pendingApproval.approvalId}, tool=${cp.pendingApproval.tool}, scope=${cp.pendingApproval.targetScope}`,
			);
		}
		if (remaining.length > 0) {
			resumeLines.push("剩余待办步骤：");
			for (const item of remaining) {
				resumeLines.push(`- [${item.id}] (${item.status}) ${item.title}`);
			}
		}

		return {
			outcome: "recoverable",
			checkpoint: cp,
			resumeContext: resumeLines.join("\n"),
			message: `已从检查点恢复任务 ${runId}（原状态=${cp.run.status}，跳过 ${cp.completedIdempotencyKeys.length} 个已完成幂等步骤，剩余 ${remaining.length} 项 TODO）。`,
		};
	}
}

/** Attach automatic checkpoint persistence and /runs, /resume commands onto pi's ExtensionAPI. */
export function attachTaskRecoveryModule(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	options: AttachTaskRecoveryOptions,
): TaskCheckpointStore {
	const store = new TaskCheckpointStore(join(runtime.workspace.root, ".pi", "task-checkpoints"));
	const currentPid = options.processPid ?? process.pid;

	const persistRun = (run: TaskRunRecord) => {
		store.save({
			version: 1,
			run: { ...run, budgetUsage: { ...run.budgetUsage } },
			todos: options.todoStore.getItems(),
			pendingApproval: options.getPendingApproval?.(run.runId),
			completedIdempotencyKeys: options.idempotencyLedger?.listCompletedKeys(run.runId) ?? [],
			ephemeralContainerIds: options.getActiveEphemeralContainers?.() ?? [],
			processPid: currentPid,
			checkpointedAt: new Date().toISOString(),
		});
	};

	options.taskRunManager.onChange((run) => {
		persistRun(run);
	});

	pi.on("tool_result", () => {
		const active = options.taskRunManager.getActiveRun();
		if (active) persistRun(active);
	});

	pi.registerCommand("runs", {
		description: "查看持久化任务运行历史与检查点状态（支持跨进程重启后查看）",
		handler: async (_args, ctx) => {
			const all = store.listAll();
			const text =
				all.length === 0
					? "当前暂无持久化任务检查点记录。"
					: all
							.slice(0, 20)
							.map((cp) => {
								const done = cp.todos.filter((t) => t.status === "completed").length;
								const total = cp.todos.length;
								const extra = cp.unrecoverableReason ? ` | 不可恢复` : "";
								return `- ${cp.run.runId} [${cp.run.status}] TODO ${done}/${total} | ${cp.run.goal.slice(0, 48)}${extra}`;
							})
							.join("\n");
			notifyOrLog(ctx, text, "info");
		},
	});

	pi.registerCommand("resume", {
		description: "从持久化检查点安全续跑指定任务：/resume <runId>",
		handler: async (args, ctx) => {
			const runId = args.trim();
			if (!runId) {
				notifyOrLog(ctx, "用法：/resume <runId>（先执行 /runs 查看可恢复的 runId）", "warning");
				return;
			}

			const evaluation = store.evaluateRecovery(runId, currentPid);
			if (evaluation.outcome !== "recoverable" || !evaluation.checkpoint) {
				notifyOrLog(ctx, evaluation.message, evaluation.outcome === "unrecoverable" ? "warning" : "info");
				return;
			}

			const restored = { ...evaluation.checkpoint.run };
			if (restored.status === "partially_completed") {
				restored.status = "running";
				restored.endedAt = undefined;
				restored.terminationReason = undefined;
			}
			options.taskRunManager.restoreRun(restored, true);
			if (evaluation.checkpoint.todos.length > 0) {
				options.todoStore.rewrite(
					evaluation.checkpoint.todos.map((t) => ({ id: t.id, title: t.title, status: t.status })),
				);
			}
			if (evaluation.resumeContext && typeof pi.sendUserMessage === "function") {
				pi.sendUserMessage(evaluation.resumeContext, { deliverAs: "followUp" });
			}
			notifyOrLog(ctx, evaluation.message, "info");
		},
	});

	return store;
}

function sanitizeSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]/g, "_") || "run";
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
