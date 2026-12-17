// 1A `/sessions` project-scoped management (keyword search, logical `archived_at` in `state.sqlite`,
// active-lease-guarded cascade deletion preserving `knowledge/` & `traces/`) + `[1B]` Claude-Code-style
// active-branch turn selector showing files modified after each turn (PA-MEM-02, PA-CTX-04).

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { type ExtensionAPI, formatSize, parseSessionEntries, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { AssistantError } from "../errors.ts";
import type { SessionRow, StateDatabase } from "../runtime/state-db.ts";
import type { ProcessLivenessChecker } from "../runtime/writer-lock.ts";
import { isProcessAlive } from "../runtime/writer-lock.ts";
import type { WorkspacePaths } from "../workspace.ts";
import type { ExternalEditUndoStore } from "./undo-edit.ts";

export interface SessionDeleteImpactPreview {
	sessionId: string;
	affectedM2CardIds: string[];
	affectedM1QuoteCount: number;
	artifactsBytes: number;
	sessionJsonlExists: boolean;
}

export interface SafeDeleteSessionResult {
	ok: boolean;
	sessionId: string;
	code?: "LOCK_TIMEOUT" | "SESSION_NOT_FOUND";
	message: string;
	impact?: SessionDeleteImpactPreview;
	purgedBackupsCount?: number;
}

export interface BranchTurnSummaryItem {
	turnNumber: number;
	userEntryId: string;
	timestamp: string;
	userPromptPreview: string;
	filesModifiedAfterTurn: string[];
}

/** Synchronize any unindexed `evidence/sessions/*.jsonl` files into `state.sqlite` `sessions` table. */
export function syncDiskSessionsIntoStateDb(
	sessionsDir: string,
	stateDb: StateDatabase,
	defaultProjectKey: string | null,
	defaultProjectLabel?: string | null,
): void {
	if (!existsSync(sessionsDir)) return;
	const files = readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl"));
	for (const file of files) {
		const sessionId = basename(file, ".jsonl");
		if (stateDb.getSession(sessionId)) continue;
		const fullPath = join(sessionsDir, file);
		let createdAt = new Date().toISOString();
		let title: string | null = null;
		try {
			const content = readFileSync(fullPath, "utf8");
			const lines = content.split(/\r?\n/).filter(Boolean);
			if (lines[0]) {
				const header = JSON.parse(lines[0]) as { timestamp?: string };
				if (typeof header.timestamp === "string") createdAt = header.timestamp;
			}
			for (let i = 1; i < Math.min(lines.length, 15); i++) {
				const entry = JSON.parse(lines[i] ?? "{}") as {
					type?: string;
					name?: string;
					message?: { role?: string; content?: unknown };
				};
				if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
					title = entry.name.trim();
					break;
				}
				if (!title && entry.type === "message" && entry.message?.role === "user") {
					const rawText =
						typeof entry.message.content === "string"
							? entry.message.content
							: Array.isArray(entry.message.content)
								? entry.message.content
										.map((b: { type?: string; text?: string }) => (b.type === "text" ? (b.text ?? "") : ""))
										.join(" ")
								: "";
					title = rawText.replace(/\s+/g, " ").trim().slice(0, 48) || null;
				}
			}
		} catch {
			// Ignore malformed partial file
		}
		stateDb.upsertSession({
			sessionId,
			projectKey: defaultProjectKey,
			projectLabel: defaultProjectLabel ?? null,
			title,
			now: createdAt,
		});
	}
}

/**
 * Logical archive / unarchive in `state.sqlite` WITHOUT moving `evidence/sessions/<id>.jsonl`
 * (guaranteeing M2 `raw_pointers` zero-breakage!), and optionally enqueuing final undistilled slice on archive.
 */
export function setSessionLogicalArchive(options: {
	stateDb: StateDatabase;
	sessionsDir: string;
	sessionId: string;
	archive: boolean;
	onArchiveFlushDistill?: (sessionId: string, sessionFilePath: string) => void;
}): { ok: boolean; message: string } {
	const existing = options.stateDb.getSession(options.sessionId);
	const jsonlPath = join(options.sessionsDir, `${options.sessionId}.jsonl`);
	if (!existing && !existsSync(jsonlPath)) {
		return { ok: false, message: `SESSION_NOT_FOUND：未找到会话 "${options.sessionId}"。` };
	}
	if (!existing) {
		options.stateDb.upsertSession({
			sessionId: options.sessionId,
			projectKey: null,
		});
	}
	options.stateDb.setSessionArchived(options.sessionId, options.archive);

	if (options.archive && existsSync(jsonlPath)) {
		options.onArchiveFlushDistill?.(options.sessionId, jsonlPath);
	}

	return {
		ok: true,
		message: options.archive
			? `已逻辑归档会话 "${options.sessionId}"（JSONL 原始路径保留不变以保 M2 原文下钻，未蒸馏增量已入队收尾）。`
			: `已取消归档会话 "${options.sessionId}"。`,
	};
}

/** Compute impact summary before safe session deletion (affected M2 cards, M1 quote references, and artifacts bytes). */
export function previewSessionDeleteImpact(options: {
	workspace: WorkspacePaths;
	sessionId: string;
	countAffectedM2Cards?: (sessionId: string) => string[];
	countAffectedM1Quotes?: (sessionId: string) => number;
}): SessionDeleteImpactPreview {
	const jsonlPath = join(options.workspace.sessionsDir, `${options.sessionId}.jsonl`);
	const sessionArtDir = join(options.workspace.artifactsDir, sanitizeSegment(options.sessionId));

	return {
		sessionId: options.sessionId,
		affectedM2CardIds: options.countAffectedM2Cards ? options.countAffectedM2Cards(options.sessionId) : [],
		affectedM1QuoteCount: options.countAffectedM1Quotes ? options.countAffectedM1Quotes(options.sessionId) : 0,
		artifactsBytes: computeDirectoryBytes(sessionArtDir),
		sessionJsonlExists: existsSync(jsonlPath),
	};
}

/**
 * Execute lease-guarded safe cascade deletion of a session (Section 2.1):
 * - STRICTLY FORBIDS deleting the current active session OR any session leased by another live instance (`active_sessions` PID + `started_at`)!
 * - Deletes: `evidence/sessions/<id>.jsonl`, `evidence/artifacts/<id>/`, `state.sqlite` session/lease/run/job/watermark rows,
 *   and session-exclusive `state/backups/` snapshots.
 * - STRICTLY PRESERVES: `knowledge/` (M1/M2/notes), `evidence/parsed_cache/`, `evidence/traces/`, `evidence/feedback/`,
 *   `profile_candidates` (nullifies dangling quote session_id without decrementing count), and `profile_mutations` (keeps 20-undo chain)!
 */
export function safeDeleteSession(options: {
	workspace: WorkspacePaths;
	stateDb: StateDatabase;
	sessionId: string;
	currentActiveSessionId?: string;
	undoStore?: ExternalEditUndoStore;
	isAlive?: ProcessLivenessChecker;
	countAffectedM2Cards?: (sessionId: string) => string[];
	countAffectedM1Quotes?: (sessionId: string) => number;
	cleanM1DanglingSessionQuotes?: (sessionId: string) => void;
}): SafeDeleteSessionResult {
	if (options.currentActiveSessionId && options.sessionId === options.currentActiveSessionId) {
		return {
			ok: false,
			sessionId: options.sessionId,
			code: "LOCK_TIMEOUT",
			message: `安全拦截：严禁删除当前正在使用的活跃会话 "${options.sessionId}"，请先切换至其他会话。`,
		};
	}

	const liveLeases = options.stateDb.getLiveSessionLeases(options.sessionId, options.isAlive ?? isProcessAlive);
	if (liveLeases.length > 0) {
		const pids = liveLeases.map((l) => l.pid).join(", ");
		return {
			ok: false,
			sessionId: options.sessionId,
			code: "LOCK_TIMEOUT",
			message: `安全拦截：会话 "${options.sessionId}" 正被存活实例（PID=${pids}）占用，禁止跨实例物理删除。`,
		};
	}

	const impact = previewSessionDeleteImpact({
		workspace: options.workspace,
		sessionId: options.sessionId,
		countAffectedM2Cards: options.countAffectedM2Cards,
		countAffectedM1Quotes: options.countAffectedM1Quotes,
	});
	const row = options.stateDb.getSession(options.sessionId);
	if (!row && !impact.sessionJsonlExists) {
		return {
			ok: false,
			sessionId: options.sessionId,
			code: "SESSION_NOT_FOUND",
			message: `SESSION_NOT_FOUND：未找到会话 "${options.sessionId}"。`,
		};
	}

	const jsonlPath = join(options.workspace.sessionsDir, `${options.sessionId}.jsonl`);
	if (existsSync(jsonlPath)) {
		rmSync(jsonlPath, { force: true });
	}
	// Also check if pi named file with timestamp prefix `<timestamp>_<sessionId>.jsonl`
	if (existsSync(options.workspace.sessionsDir)) {
		for (const name of readdirSync(options.workspace.sessionsDir)) {
			if (name.endsWith(`_${options.sessionId}.jsonl`) || name === `${options.sessionId}.jsonl`) {
				rmSync(join(options.workspace.sessionsDir, name), { force: true });
			}
		}
	}

	const sessionArtDir = join(options.workspace.artifactsDir, sanitizeSegment(options.sessionId));
	if (existsSync(sessionArtDir)) {
		rmSync(sessionArtDir, { recursive: true, force: true });
	}

	options.stateDb.deleteSessionStateRecords(options.sessionId);
	options.cleanM1DanglingSessionQuotes?.(options.sessionId);
	const purgedBackupsCount = options.undoStore ? options.undoStore.purgeSessionBackups(options.sessionId) : 0;

	return {
		ok: true,
		sessionId: options.sessionId,
		impact,
		purgedBackupsCount,
		message: `已安全删除会话 "${options.sessionId}"（已清理 JSONL、artifacts ${formatSize(impact.artifactsBytes)} 及专属写前快照 ${purgedBackupsCount} 条；knowledge/ 记忆与 traces/ 账本已完整保留）。`,
	};
}

/**
 * `[1B]` Build Claude-Code-style active-branch turn history items:
 * Lists every user turn on `branchEntries` alongside the exact set of files modified *after* that turn
 * (decoupled from `/undo-edit` so the user clearly sees file drift impact before branching/rewinding conversation).
 */
export function buildActiveBranchTurnHistory(branchEntries: readonly SessionEntry[]): BranchTurnSummaryItem[] {
	const userTurnIndices: Array<{ idx: number; entryId: string; timestamp: string; preview: string }> = [];

	for (let i = 0; i < branchEntries.length; i++) {
		const entry = branchEntries[i];
		if (!entry || entry.type !== "message" || entry.message.role !== "user") continue;
		const content = entry.message.content;
		const text =
			typeof content === "string"
				? content
				: content
						.filter((b): b is { type: "text"; text: string } => b.type === "text")
						.map((b) => b.text)
						.join(" ");
		const preview = text.replace(/<agent_status>[\s\S]*?<\/agent_status>/g, "").replace(/\s+/g, " ").trim().slice(0, 72);
		userTurnIndices.push({
			idx: i,
			entryId: entry.id,
			timestamp: entry.timestamp,
			preview: preview || "(空文本输入)",
		});
	}

	// Collect modified files per entry index from assistant toolCalls (`write`, `edit`, `apply_note_changeset`)
	const modifiedAtEntry: Array<{ idx: number; path: string }> = [];
	for (let i = 0; i < branchEntries.length; i++) {
		const entry = branchEntries[i];
		if (!entry || entry.type !== "message" || entry.message.role !== "assistant") continue;
		for (const blk of entry.message.content) {
			if (blk.type !== "toolCall") continue;
			if (blk.name === "write" || blk.name === "edit") {
				const p = (blk.arguments as { path?: unknown })?.path;
				if (typeof p === "string" && p.trim()) {
					modifiedAtEntry.push({ idx: i, path: p.trim().replace(/\\/g, "/") });
				}
			} else if (blk.name === "apply_note_changeset") {
				const ops = (blk.arguments as { operations?: Array<{ path?: unknown; newPath?: unknown }> })?.operations;
				if (Array.isArray(ops)) {
					for (const op of ops) {
						if (typeof op?.path === "string") modifiedAtEntry.push({ idx: i, path: op.path.replace(/\\/g, "/") });
						if (typeof op?.newPath === "string") modifiedAtEntry.push({ idx: i, path: op.newPath.replace(/\\/g, "/") });
					}
				}
			}
		}
	}

	return userTurnIndices.map((turn, tIdx) => {
		const filesAfter = new Set<string>();
		for (const mod of modifiedAtEntry) {
			if (mod.idx > turn.idx) {
				filesAfter.add(mod.path);
			}
		}
		return {
			turnNumber: tIdx + 1,
			userEntryId: turn.entryId,
			timestamp: turn.timestamp,
			userPromptPreview: turn.preview,
			filesModifiedAfterTurn: [...filesAfter],
		};
	});
}

export interface AttachSessionsCommandOptions {
	stateDb: StateDatabase;
	undoStore?: ExternalEditUndoStore;
	getProjectKey: () => string | null;
	getProjectLabel?: () => string | null;
	onArchiveFlushDistill?: (sessionId: string, sessionFilePath: string) => void;
	countAffectedM2Cards?: (sessionId: string) => string[];
	countAffectedM1Quotes?: (sessionId: string) => number;
	cleanM1DanglingSessionQuotes?: (sessionId: string) => void;
}

/**
 * Register 1A `/sessions` (project-filtered list/search, logical archive, lease-guarded delete)
 * and `[1B]` `/turns` (Claude-Code-style active-branch turn selector with post-turn modified file manifest).
 * Never overwrites `pi` built-in `/session`, `/resume`, `/tree`, `/fork`, `/clone`.
 */
export function attachSessionCommand(
	pi: ExtensionAPI,
	runtime: { workspace: WorkspacePaths },
	options: AttachSessionsCommandOptions,
): void {
	const openTurnHistoryUi = async (ctx: {
		hasUI: boolean;
		ui: { select(title: string, opts: string[]): Promise<string | undefined>; notify(m: string, t?: "info" | "warning" | "error"): void };
		sessionManager: { getBranch(): SessionEntry[] };
	}) => {
		const turns = buildActiveBranchTurnHistory(ctx.sessionManager.getBranch());
		if (turns.length === 0) {
			notifyOrLog(ctx, "当前分支尚无历史对话轮次。", "info");
			return;
		}
		if (!ctx.hasUI) {
			const text = turns
				.map(
					(t) =>
						`#${t.turnNumber} [${t.userEntryId}] ${t.userPromptPreview}${t.filesModifiedAfterTurn.length > 0 ? ` | 该轮后修改文件(${t.filesModifiedAfterTurn.length}): ${t.filesModifiedAfterTurn.join(", ")}` : ""}`,
				)
				.join("\n");
			console.log(text);
			return;
		}

		const items = turns
			.slice()
			.reverse()
			.map((t) => {
				const filesHint =
					t.filesModifiedAfterTurn.length > 0
						? ` [后续已改 ${t.filesModifiedAfterTurn.length} 个文件: ${t.filesModifiedAfterTurn.slice(0, 3).join(", ")}${t.filesModifiedAfterTurn.length > 3 ? "..." : ""}]`
						: " [后续无文件改动]";
				return `#${t.turnNumber} (${t.timestamp.slice(11, 16)}) ${t.userPromptPreview}${filesHint}`;
			});

		const picked = await ctx.ui.select(
			"[1B 当前分支历史轮次 — 仅查看/辅助分支定位，文件回退请按需配合 /undo-edit]",
			[...items, "关闭"],
		);
		if (!picked || picked === "关闭") return;
		const reversedTurns = turns.slice().reverse();
		const selectedTurn = reversedTurns[items.indexOf(picked)];
		if (!selectedTurn) return;

		const detailLines = [
			`已选中第 #${selectedTurn.turnNumber} 轮（节点 ID: ${selectedTurn.userEntryId}）`,
			`用户输入: ${selectedTurn.userPromptPreview}`,
			selectedTurn.filesModifiedAfterTurn.length > 0
				? `该轮之后修改过的文件清单（与对话分支解耦，如需撤销外部文件可运行 /undo-edit）：\n  - ${selectedTurn.filesModifiedAfterTurn.join("\n  - ")}`
				: "该轮之后无文件写入记录。",
			`提示：可使用原生 /tree 或 /fork 从节点 ${selectedTurn.userEntryId} 开启新对话分支。`,
		];
		ctx.ui.notify(detailLines.join("\n"), "info");
	};

	pi.registerCommand("turns", {
		description: "[1B] 弹出当前活跃分支的历史轮次纯键盘选择列表（同步预览每轮之后修改过的文件清单）",
		handler: async (_args, ctx) => {
			await openTurnHistoryUi(ctx);
		},
	});

	pi.registerCommand("sessions", {
		description:
			"按当前项目过滤管理会话：/sessions [list [--archived|--all] | search <kw> | archive <id> | unarchive <id> | delete <id> | turns]",
		handler: async (args, ctx) => {
			const projectKey = options.getProjectKey();
			syncDiskSessionsIntoStateDb(
				runtime.workspace.sessionsDir,
				options.stateDb,
				projectKey,
				options.getProjectLabel?.(),
			);

			const rawTokens = args.trim().split(/\s+/).filter(Boolean);
			const showAllProjects = rawTokens.includes("--global");
			const archivedMode = rawTokens.includes("--all")
				? "all"
				: rawTokens.includes("--archived")
					? "archived_only"
					: "active_only";
			const tokens = rawTokens.filter((t) => t !== "--all" && t !== "--archived" && t !== "--global");
			const sub = (tokens[0] ?? "list").toLowerCase();

			if (sub === "turns" || sub === "history") {
				await openTurnHistoryUi(ctx);
				return;
			}

			if (sub === "list" || sub === "search") {
				const query = sub === "search" ? tokens.slice(1).join(" ").trim() : "";
				const rows = options.stateDb.listSessions({
					...(showAllProjects ? {} : { projectKey }),
					query: query || undefined,
					archivedMode,
				});

				if (rows.length === 0) {
					notifyOrLog(
						ctx,
						`当前过滤条件下无匹配会话（project_key=${projectKey ?? "null"}, mode=${archivedMode}${query ? `, query="${query}"` : ""}；提示：全工作区原始选择器可用 /resume 或传 --all / --global）。`,
						"info",
					);
					return;
				}

				if (ctx.hasUI && sub === "list" && !rawTokens.includes("--print")) {
					const labels = rows.map((r) => formatSessionRowLine(r));
					const chosen = await ctx.ui.select(
						`当前项目会话列表（project=${projectKey ?? "通用/无项目"}, 共 ${rows.length} 条，选中可切换恢复）：`,
						[...labels, "取消"],
					);
					if (!chosen || chosen === "取消") return;
					const picked = rows[labels.indexOf(chosen)];
					if (picked) {
						const targetFile = findSessionJsonlFile(runtime.workspace.sessionsDir, picked.sessionId);
						if (targetFile) {
							await ctx.switchSession(targetFile);
						} else {
							ctx.ui.notify(`未找到会话文件：${picked.sessionId}.jsonl`, "warning");
						}
					}
					return;
				}

				const header = `会话列表（project=${projectKey ?? "null"}, mode=${archivedMode}, 共 ${rows.length} 条）：`;
				notifyOrLog(ctx, [header, ...rows.map((r) => `  - ${formatSessionRowLine(r)}`)].join("\n"), "info");
				return;
			}

			if (sub === "archive" || sub === "unarchive") {
				const targetId = tokens[1]?.trim();
				if (!targetId) {
					notifyOrLog(ctx, `用法：/sessions ${sub} <session_id>`, "warning");
					return;
				}
				const res = setSessionLogicalArchive({
					stateDb: options.stateDb,
					sessionsDir: runtime.workspace.sessionsDir,
					sessionId: targetId,
					archive: sub === "archive",
					onArchiveFlushDistill: options.onArchiveFlushDistill,
				});
				notifyOrLog(ctx, res.message, res.ok ? "info" : "warning");
				return;
			}

			if (sub === "delete") {
				const targetId = tokens[1]?.trim();
				if (!targetId) {
					notifyOrLog(ctx, "用法：/sessions delete <session_id>", "warning");
					return;
				}
				const activeId = ctx.sessionManager.getSessionId();
				const preview = previewSessionDeleteImpact({
					workspace: runtime.workspace,
					sessionId: targetId,
					countAffectedM2Cards: options.countAffectedM2Cards,
					countAffectedM1Quotes: options.countAffectedM1Quotes,
				});

				if (ctx.hasUI && !rawTokens.includes("--yes")) {
					const summary = [
						`确认删除会话 "${targetId}"？`,
						`- 关联 M2 情景卡片: ${preview.affectedM2CardIds.length} 张（卡片摘要将完整保留，原文下钻标为 session_deleted）`,
						`- 关联 M1 画像原话引用: ${preview.affectedM1QuoteCount} 处（画像条目与候选计数保留）`,
						`- 待清理 artifacts 空间: ${formatSize(preview.artifactsBytes)}（traces 账本与 parsed_cache 保留）`,
					].join("\n");
					const confirm = await ctx.ui.select(summary, ["取消", `确认永久删除会话 ${targetId}`]);
					if (confirm !== `确认永久删除会话 ${targetId}`) {
						return;
					}
				}

				const res = safeDeleteSession({
					workspace: runtime.workspace,
					stateDb: options.stateDb,
					sessionId: targetId,
					currentActiveSessionId: activeId,
					undoStore: options.undoStore,
					countAffectedM2Cards: options.countAffectedM2Cards,
					countAffectedM1Quotes: options.countAffectedM1Quotes,
					cleanM1DanglingSessionQuotes: options.cleanM1DanglingSessionQuotes,
				});
				notifyOrLog(ctx, res.message, res.ok ? "info" : "error");
				return;
			}

			notifyOrLog(
				ctx,
				"用法：/sessions [list [--archived|--all|--global] | search <关键词> | archive <id> | unarchive <id> | delete <id> | turns]",
				"warning",
			);
		},
	});
}

function findSessionJsonlFile(sessionsDir: string, sessionId: string): string | undefined {
	const direct = join(sessionsDir, `${sessionId}.jsonl`);
	if (existsSync(direct)) return direct;
	if (!existsSync(sessionsDir)) return undefined;
	for (const f of readdirSync(sessionsDir)) {
		if (f.endsWith(`_${sessionId}.jsonl`) || f === `${sessionId}.jsonl`) {
			return join(sessionsDir, f);
		}
	}
	return undefined;
}

function formatSessionRowLine(r: SessionRow): string {
	const arch = r.archivedAt ? " [已归档]" : "";
	const title = r.title ? ` — ${r.title}` : "";
	return `[${r.sessionId}]${arch} (${r.updatedAt.slice(0, 16)})${title}`;
}

function computeDirectoryBytes(dirPath: string): number {
	if (!existsSync(dirPath)) return 0;
	let total = 0;
	for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
		const full = join(dirPath, entry.name);
		if (entry.isDirectory()) {
			total += computeDirectoryBytes(full);
		} else if (entry.isFile()) {
			try {
				total += statSync(full).size;
			} catch {
				// Ignore
			}
		}
	}
	return total;
}

function sanitizeSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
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
