// Merged `todo` + verification criteria tool (`verify_cmd` sync execution & post-write regression,
// `verify: "human"` cross-turn guard, `superseded` closure, branch replay, and TUI widget) (PA-RUN-03).

import { spawnSync } from "node:child_process";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getShellConfig,
	type SessionEntry,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AssistantConfig } from "../config.ts";
import { generateUlid } from "../runtime/ulid.ts";
import { stripCredentialsFromEnv } from "../secrets/credential-store.ts";
import type { WorkspacePaths } from "../workspace.ts";

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";
export type TodoVerifyKind = "code" | "human";

export interface TodoItem {
	id: string;
	taskId: string;
	title: string;
	status: TodoStatus;
	criteria?: string;
	verify?: TodoVerifyKind;
	verify_cmd?: string;
	verified?: boolean;
	verified_by?: "verify_cmd" | "model_inferred_from_user";
	cancel_reason?: string;
	cancelled_by?: "model" | "system";
	completedAtUserTurn?: number;
	verifiedAtWriteSeq?: number;
	updatedAt: string;
}

export interface TodoRewriteInputItem {
	id?: string;
	taskId?: string;
	title: string;
	status?: TodoStatus;
	criteria?: string;
	verify?: TodoVerifyKind;
	verify_cmd?: string;
	verified?: boolean;
	cancel_reason?: string;
}

export interface VerifyCmdExecutionResult {
	exitCode: number;
	output: string;
	timedOut?: boolean;
	headlessDenied?: boolean;
	aborted?: boolean;
	rejectedByUser?: boolean;
	securityBlocked?: boolean;
}

export type VerifyCmdExecutor = (
	command: string,
	options: {
		cwd: string;
		timeoutMs: number;
		hasUI: boolean;
		dockerSandboxEnabled: boolean;
		todoId?: string;
		signal?: AbortSignal;
	},
) => Promise<VerifyCmdExecutionResult> | VerifyCmdExecutionResult;

export const TODO_WIDGET_KEY = "assistant-todos";
export const TODO_STATE_CUSTOM_TYPE = "todo_state";

const TodoItemInputSchema = Type.Object({
	id: Type.Optional(Type.String({ description: "步骤 ID，省略时自动分配 t1/t2/..." })),
	title: Type.String({ description: "简短明确的步骤标题" }),
	status: Type.Optional(
		Type.Union([
			Type.Literal("pending"),
			Type.Literal("in_progress"),
			Type.Literal("completed"),
			Type.Literal("cancelled"),
		]),
	),
	criteria: Type.Optional(Type.String({ description: "可选交付验收标准描述" })),
	verify: Type.Optional(
		Type.Union([Type.Literal("code"), Type.Literal("human")], {
			description:
				"code=通过 verify_cmd 确定性命令核验（模型不可自置 true）；human=需用户在下一轮新消息确认后方可置 true",
		}),
	),
	verify_cmd: Type.Optional(
		Type.String({ description: "verify='code' 时在标为 completed 时由 Harness 当场同步执行的验证命令" }),
	),
	verified: Type.Optional(Type.Boolean({ description: "仅 verify='human' 且收到用户新一轮确认回复后允许置为 true" })),
	cancel_reason: Type.Optional(Type.String({ description: "status='cancelled' 时必填的取消原因" })),
});

const TodoToolParams = Type.Object({
	action: Type.Union([Type.Literal("rewrite"), Type.Literal("update_status")], {
		description: "rewrite 重建或开启新 taskId 清单；update_status 更新单条状态或提交 human 验证确认",
	}),
	taskId: Type.Optional(
		Type.String({ description: "任务链唯一 ID；开启全新任务时传入新 taskId 会自动将旧未完成项置为 superseded" }),
	),
	items: Type.Optional(Type.Array(TodoItemInputSchema, { description: "action=rewrite 时的完整步骤列表" })),
	id: Type.Optional(Type.String({ description: "action=update_status 时的目标步骤 ID" })),
	status: Type.Optional(
		Type.Union([
			Type.Literal("pending"),
			Type.Literal("in_progress"),
			Type.Literal("completed"),
			Type.Literal("cancelled"),
		]),
	),
	verified: Type.Optional(Type.Boolean({ description: "仅 verify='human' 且在用户新回复轮次允许置为 true" })),
	cancel_reason: Type.Optional(Type.String({ description: "取消该步骤的原因（模型取消时必填）" })),
});

/** Default `verify_cmd` executor using Git Bash (`getShellConfig`), credential-stripped env, timeout, and C1 tail truncation. */
export const defaultHostVerifyCmdExecutor: VerifyCmdExecutor = (command, options) => {
	// Headless mode without Docker sandbox fails closed!
	if (!options.hasUI && !options.dockerSandboxEnabled) {
		return {
			exitCode: 126,
			output: "Headless 无人值守模式且未启用 Docker 沙箱，verify_cmd 按 Fail-Closed 拒绝在宿主机直接执行。",
			headlessDenied: true,
		};
	}

	let shellBin = "sh";
	let shellArgs: string[] = ["-c", command];
	try {
		const cfg = getShellConfig();
		shellBin = cfg.shell;
		shellArgs = [...cfg.args, command];
	} catch {
		if (process.platform === "win32") {
			return {
				exitCode: 127,
				output: "未检测到可用的 Git Bash 环境，无法执行宿主机 verify_cmd（Fail-Closed）。",
			};
		}
	}

	const res = spawnSync(shellBin, shellArgs, {
		cwd: options.cwd,
		env: stripCredentialsFromEnv(process.env),
		encoding: "utf8",
		timeout: options.timeoutMs,
		maxBuffer: 4 * 1024 * 1024,
	});

	const timedOut = Boolean(res.error && (res.error as NodeJS.ErrnoException).code === "ETIMEDOUT");
	const combined = [res.stdout ?? "", res.stderr ?? "", res.error && !timedOut ? res.error.message : ""]
		.filter((s) => s.trim().length > 0)
		.join("\n");
	const truncated = truncateTail(combined, { maxBytes: 8192, maxLines: 200 });

	return {
		exitCode: timedOut ? 124 : (res.status ?? 1),
		output: timedOut ? `[verify_cmd 执行超时 >${options.timeoutMs}ms]\n${truncated.content}` : truncated.content,
		timedOut,
	};
};

/**
 * Branch-isolated TODO & verification store (Section 1.4 & 2.3):
 * - Persists to session JSONL (`todo_state`) and replays along `getBranch()`
 * - Enforces `superseded` closure (`cancelled_by: "system"`), `verify_cmd` sync execution & write-triggered regression,
 *   and `verify: "human"` cross-turn guard.
 */
export class TodoStore {
	private items: TodoItem[] = [];
	private activeTaskId: string | null = null;
	private userTurnCounter = 1;
	private workspaceWriteSeq = 0;

	getActiveTaskId(): string | null {
		return this.activeTaskId;
	}

	getUserTurnCounter(): number {
		return this.userTurnCounter;
	}

	advanceUserTurn(): number {
		this.userTurnCounter += 1;
		return this.userTurnCounter;
	}

	getWorkspaceWriteSeq(): number {
		return this.workspaceWriteSeq;
	}

	/** Increment write sequence whenever any workspace/cwd write occurs so `verify_cmd` knows whether regression re-run is needed. */
	notifyWorkspaceWrite(): number {
		this.workspaceWriteSeq += 1;
		return this.workspaceWriteSeq;
	}

	getItems(): TodoItem[] {
		return this.items.map((item) => ({ ...item }));
	}

	reset(): void {
		this.items = [];
		this.activeTaskId = null;
	}

	/** Replay `todo_state` (and legacy `assistant-todo-state`) entries along active branch. */
	replayFromBranch(branchEntries: readonly SessionEntry[]): TodoItem[] {
		let latestItems: TodoItem[] = [];
		let latestTaskId: string | null = null;
		let turnSeq = 0;

		for (const entry of branchEntries) {
			if (entry.type === "message" && entry.message.role === "user") {
				turnSeq += 1;
			} else if (
				entry.type === "custom" &&
				(entry.customType === TODO_STATE_CUSTOM_TYPE || entry.customType === "assistant-todo-state")
			) {
				const data = entry.data as { taskId?: unknown; items?: unknown } | undefined;
				if (Array.isArray(data?.items)) {
					latestItems = data.items
						.filter(
							(x): x is TodoItem =>
								typeof x === "object" &&
								x !== null &&
								typeof (x as TodoItem).id === "string" &&
								typeof (x as TodoItem).title === "string" &&
								typeof (x as TodoItem).status === "string",
						)
						.map((x) => ({
							...x,
							taskId:
								typeof x.taskId === "string" && x.taskId
									? x.taskId
									: typeof data.taskId === "string"
										? data.taskId
										: "task-default",
						}));
					latestTaskId =
						typeof data.taskId === "string" && data.taskId
							? data.taskId
							: (latestItems[latestItems.length - 1]?.taskId ?? null);
				}
			}
		}

		this.items = latestItems;
		this.activeTaskId = latestTaskId;
		this.userTurnCounter = Math.max(1, turnSeq);
		return this.getItems();
	}

	/**
	 * Deterministically close all unfinished (`pending` / `in_progress`) items belonging to `oldTaskId`
	 * as `status: "cancelled"`, `cancel_reason: "superseded"`, `cancelled_by: "system"`.
	 */
	supersedeTask(oldTaskId: string, now = new Date()): number {
		const ts = now.toISOString();
		let count = 0;
		for (const item of this.items) {
			if (item.taskId === oldTaskId && (item.status === "pending" || item.status === "in_progress")) {
				item.status = "cancelled";
				item.cancel_reason = "superseded";
				item.cancelled_by = "system";
				item.updatedAt = ts;
				count += 1;
			}
		}
		if (this.activeTaskId === oldTaskId) {
			this.activeTaskId = null;
		}
		return count;
	}

	/**
	 * Rewrite task list (and supersede previous open `taskId` if a new `taskId` is started),
	 * running synchronous `verify_cmd` for any `verify: "code"` item marked `completed`.
	 */
	async rewriteWithVerification(
		inputItems: readonly TodoRewriteInputItem[],
		options: {
			taskId?: string;
			now?: Date;
			cwd?: string;
			timeoutMs?: number;
			hasUI?: boolean;
			dockerSandboxEnabled?: boolean;
			executor?: VerifyCmdExecutor;
		} = {},
	): Promise<{
		taskId: string;
		items: TodoItem[];
		supersededCount: number;
		verifyFailures: Array<{ id: string; exitCode: number; output: string }>;
		humanVerifyErrors: string[];
	}> {
		const now = options.now ?? new Date();
		const ts = now.toISOString();
		const nextTaskId = options.taskId?.trim() || this.activeTaskId || generateUlid("task", now.getTime());

		let supersededCount = 0;
		const retainedSuperseded: TodoItem[] = [];
		if (this.activeTaskId && this.activeTaskId !== nextTaskId) {
			supersededCount = this.supersedeTask(this.activeTaskId, now);
			for (const oldItem of this.items) {
				if (oldItem.taskId !== nextTaskId) {
					retainedSuperseded.push({ ...oldItem });
				}
			}
		}

		const usedIds = new Set<string>();
		const nextList: TodoItem[] = [];
		const verifyFailures: Array<{ id: string; exitCode: number; output: string }> = [];
		const humanVerifyErrors: string[] = [];
		const execFn = options.executor ?? defaultHostVerifyCmdExecutor;

		for (let i = 0; i < inputItems.length; i++) {
			const raw = inputItems[i];
			if (!raw) continue;
			const title = raw.title.trim();
			if (!title) continue;

			let id = raw.id?.trim() || `t${i + 1}`;
			while (usedIds.has(id)) {
				id = `${id}_${i + 1}`;
			}
			usedIds.add(id);

			const prevExisting = this.items.find((x) => x.taskId === nextTaskId && x.id === id);
			let status: TodoStatus = raw.status ?? prevExisting?.status ?? "pending";
			const verify = raw.verify ?? prevExisting?.verify;
			const nextVerifyCmd = raw.verify_cmd?.trim();
			const verifyCmdChanged =
				nextVerifyCmd !== undefined &&
				prevExisting?.verify_cmd !== undefined &&
				nextVerifyCmd !== prevExisting.verify_cmd;
			const verifyCmd = nextVerifyCmd || prevExisting?.verify_cmd;
			// Editing an existing item's `verify_cmd` clears prior `verified: true` to force re-verification (Section 1.4).
			let verified: boolean | undefined = verifyCmdChanged ? false : prevExisting?.verified;
			let verifiedBy = verifyCmdChanged ? undefined : prevExisting?.verified_by;
			let completedAtUserTurn = prevExisting?.completedAtUserTurn;
			let verifiedAtWriteSeq = verifyCmdChanged ? undefined : prevExisting?.verifiedAtWriteSeq;
			let cancelReason = raw.cancel_reason?.trim() || prevExisting?.cancel_reason;
			let cancelledBy = prevExisting?.cancelled_by;

			if (status === "cancelled") {
				cancelledBy = "model";
				cancelReason = cancelReason || "model_cancelled";
			}

			if (verify === "code") {
				// Model CANNOT self-assert `verified: true` on `verify: "code"`!
				if (status === "completed") {
					if (!verifyCmd) {
						status = "in_progress";
						verified = false;
						verifyFailures.push({
							id,
							exitCode: 2,
							output: `步骤 [${id}] 声明了 verify="code" 但缺少 verify_cmd，已退回 in_progress。`,
						});
					} else {
						const execRes = await execFn(verifyCmd, {
							cwd: options.cwd ?? process.cwd(),
							timeoutMs: options.timeoutMs ?? 60_000,
							hasUI: options.hasUI ?? true,
							dockerSandboxEnabled: options.dockerSandboxEnabled ?? false,
							todoId: id,
						});
						if (execRes.exitCode === 0) {
							verified = true;
							verifiedBy = "verify_cmd";
							verifiedAtWriteSeq = this.workspaceWriteSeq;
							completedAtUserTurn = this.userTurnCounter;
						} else {
							status = "in_progress";
							verified = false;
							verifiedBy = undefined;
							verifyFailures.push({
								id,
								exitCode: execRes.exitCode,
								output: execRes.output,
							});
						}
					}
				} else {
					verified = false;
					verifiedBy = undefined;
				}
			} else if (verify === "human") {
				if (status === "completed") {
					const firstCompletedTurn = completedAtUserTurn ?? this.userTurnCounter;
					completedAtUserTurn = firstCompletedTurn;
					if (raw.verified === true) {
						if (this.userTurnCounter > firstCompletedTurn) {
							verified = true;
							verifiedBy = "model_inferred_from_user";
						} else {
							verified = false;
							verifiedBy = undefined;
							humanVerifyErrors.push(
								`步骤 [${id}] 为 verify="human"，同轮尚未收到用户新回复前禁止自置 verified=true（须待用户下一轮消息确认后再更新）。`,
							);
						}
					} else if (verified !== true) {
						verified = false;
					}
				} else {
					verified = false;
					verifiedBy = undefined;
				}
			}

			nextList.push({
				id,
				taskId: nextTaskId,
				title,
				status,
				...(raw.criteria || prevExisting?.criteria ? { criteria: raw.criteria ?? prevExisting?.criteria } : {}),
				...(verify ? { verify } : {}),
				...(verifyCmd ? { verify_cmd: verifyCmd } : {}),
				...(verified !== undefined ? { verified } : {}),
				...(verifiedBy ? { verified_by: verifiedBy } : {}),
				...(cancelReason ? { cancel_reason: cancelReason } : {}),
				...(cancelledBy ? { cancelled_by: cancelledBy } : {}),
				...(completedAtUserTurn !== undefined ? { completedAtUserTurn } : {}),
				...(verifiedAtWriteSeq !== undefined ? { verifiedAtWriteSeq } : {}),
				updatedAt: ts,
			});
		}

		this.activeTaskId = nextTaskId;
		this.items = [...retainedSuperseded, ...nextList];
		return {
			taskId: nextTaskId,
			items: this.getItems(),
			supersededCount,
			verifyFailures,
			humanVerifyErrors,
		};
	}

	/** Synchronous simple rewrite helper for callers/tests without async `verify_cmd`. */
	rewrite(inputItems: readonly TodoRewriteInputItem[], now = new Date(), taskId?: string): TodoItem[] {
		const ts = now.toISOString();
		const nextTaskId = taskId?.trim() || this.activeTaskId || generateUlid("task", now.getTime());
		if (this.activeTaskId && this.activeTaskId !== nextTaskId) {
			this.supersedeTask(this.activeTaskId, now);
		}
		const retained = this.items.filter((x) => x.taskId !== nextTaskId);
		const next: TodoItem[] = [];
		const usedIds = new Set<string>();
		for (let i = 0; i < inputItems.length; i++) {
			const raw = inputItems[i];
			if (!raw || !raw.title.trim()) continue;
			let id = raw.id?.trim() || `t${i + 1}`;
			while (usedIds.has(id)) id = `${id}_${i + 1}`;
			usedIds.add(id);
			const status = raw.status ?? "pending";
			next.push({
				id,
				taskId: nextTaskId,
				title: raw.title.trim(),
				status,
				...(raw.criteria ? { criteria: raw.criteria } : {}),
				...(raw.verify ? { verify: raw.verify, verified: false } : {}),
				...(raw.verify_cmd ? { verify_cmd: raw.verify_cmd } : {}),
				...(status === "cancelled"
					? { cancelled_by: "model", cancel_reason: raw.cancel_reason || "model_cancelled" }
					: {}),
				updatedAt: ts,
			});
		}
		this.activeTaskId = nextTaskId;
		this.items = [...retained, ...next];
		return this.getItems();
	}

	/**
	 * Update status (and/or `verified` for `verify: "human"`) on a single item,
	 * running synchronous `verify_cmd` when `verify === "code"` transitions to `completed`.
	 */
	async updateStatusWithVerification(
		id: string,
		status: TodoStatus,
		options: {
			verified?: boolean;
			cancelReason?: string;
			now?: Date;
			cwd?: string;
			timeoutMs?: number;
			hasUI?: boolean;
			dockerSandboxEnabled?: boolean;
			executor?: VerifyCmdExecutor;
		} = {},
	): Promise<{
		item?: TodoItem;
		verifyFailure?: { id: string; exitCode: number; output: string };
		error?: string;
	}> {
		const target = this.findTargetItem(id);
		if (!target) {
			return { error: `未找到 ID 为 "${id}" 的 TODO 步骤。` };
		}

		const now = options.now ?? new Date();
		const ts = now.toISOString();
		const execFn = options.executor ?? defaultHostVerifyCmdExecutor;

		if (status === "cancelled") {
			if (!options.cancelReason?.trim()) {
				return { error: `模型将步骤 [${id}] 置为 cancelled 时必须提供 cancel_reason。` };
			}
			target.status = "cancelled";
			target.cancel_reason = options.cancelReason.trim();
			target.cancelled_by = "model";
			target.updatedAt = ts;
			return { item: { ...target } };
		}

		if (target.verify === "code" && status === "completed") {
			if (!target.verify_cmd) {
				target.status = "in_progress";
				target.verified = false;
				target.updatedAt = ts;
				return {
					item: { ...target },
					verifyFailure: {
						id: target.id,
						exitCode: 2,
						output: `步骤 [${target.id}] 为 verify="code" 但未配置 verify_cmd，已退回 in_progress。`,
					},
				};
			}
			const res = await execFn(target.verify_cmd, {
				cwd: options.cwd ?? process.cwd(),
				timeoutMs: options.timeoutMs ?? 60_000,
				hasUI: options.hasUI ?? true,
				dockerSandboxEnabled: options.dockerSandboxEnabled ?? false,
				todoId: target.id,
			});
			if (res.exitCode === 0) {
				target.status = "completed";
				target.verified = true;
				target.verified_by = "verify_cmd";
				target.verifiedAtWriteSeq = this.workspaceWriteSeq;
				target.completedAtUserTurn = this.userTurnCounter;
				target.updatedAt = ts;
				return { item: { ...target } };
			}
			target.status = "in_progress";
			target.verified = false;
			target.verified_by = undefined;
			target.updatedAt = ts;
			return {
				item: { ...target },
				verifyFailure: {
					id: target.id,
					exitCode: res.exitCode,
					output: res.output,
				},
			};
		}

		if (target.verify === "human" && status === "completed") {
			const firstTurn = target.completedAtUserTurn ?? this.userTurnCounter;
			target.status = "completed";
			target.completedAtUserTurn = firstTurn;
			if (options.verified === true) {
				if (this.userTurnCounter <= firstTurn) {
					target.verified = false;
					target.updatedAt = ts;
					return {
						item: { ...target },
						error: `步骤 [${target.id}] 为 verify="human"：同轮尚未收到用户新回复前禁止自置 verified=true。`,
					};
				}
				target.verified = true;
				target.verified_by = "model_inferred_from_user";
			} else if (target.verified !== true) {
				target.verified = false;
			}
			target.updatedAt = ts;
			return { item: { ...target } };
		}

		target.status = status;
		if (status !== "completed") {
			target.verified = target.verify ? false : undefined;
			target.verified_by = undefined;
		}
		target.updatedAt = ts;
		return { item: { ...target } };
	}

	/** Synchronous simple update helper for non-verified items. */
	updateStatus(id: string, status: TodoStatus, now = new Date()): TodoItem | undefined {
		const target = this.findTargetItem(id);
		if (!target) return undefined;
		target.status = status;
		if (status === "cancelled" && !target.cancelled_by) {
			target.cancelled_by = "model";
			target.cancel_reason = target.cancel_reason ?? "model_cancelled";
		}
		target.updatedAt = now.toISOString();
		return { ...target };
	}

	/**
	 * Post-write regression guard before task closure (Section 1.4):
	 * Re-runs `verify_cmd` ONLY for completed `verify: "code"` items in the active `taskId` where a workspace write
	 * occurred AFTER `verifiedAtWriteSeq`! If no writes occurred since verification, skips re-execution.
	 */
	async rerunAffectedVerifyCmdsIfWritten(options: {
		cwd: string;
		timeoutMs?: number;
		hasUI?: boolean;
		dockerSandboxEnabled?: boolean;
		executor?: VerifyCmdExecutor;
		signal?: AbortSignal;
	}): Promise<Array<{ id: string; exitCode: number; output: string; aborted?: boolean; headlessDenied?: boolean }>> {
		if (!this.activeTaskId) return [];
		const execFn = options.executor ?? defaultHostVerifyCmdExecutor;
		const regressions: Array<{
			id: string;
			exitCode: number;
			output: string;
			aborted?: boolean;
			headlessDenied?: boolean;
		}> = [];

		for (const item of this.items) {
			if (
				item.taskId === this.activeTaskId &&
				item.status === "completed" &&
				item.verify === "code" &&
				item.verified === true &&
				item.verify_cmd &&
				(item.verifiedAtWriteSeq ?? -1) < this.workspaceWriteSeq
			) {
				const res = await execFn(item.verify_cmd, {
					cwd: options.cwd,
					timeoutMs: options.timeoutMs ?? 60_000,
					hasUI: options.hasUI ?? true,
					dockerSandboxEnabled: options.dockerSandboxEnabled ?? false,
					todoId: item.id,
					signal: options.signal,
				});
				if (res.exitCode === 0) {
					item.verifiedAtWriteSeq = this.workspaceWriteSeq;
				} else {
					item.status = "in_progress";
					item.verified = false;
					item.verified_by = undefined;
					item.updatedAt = new Date().toISOString();
					regressions.push({
						id: item.id,
						exitCode: res.exitCode,
						output: res.output,
						aborted: res.aborted,
						headlessDenied: res.headlessDenied,
					});
					if (res.aborted) break;
				}
			}
		}

		return regressions;
	}

	formatWidgetLines(): string[] | undefined {
		const visible = this.activeTaskId
			? this.items.filter((t) => t.taskId === this.activeTaskId)
			: this.items.filter((t) => !(t.status === "cancelled" && t.cancelled_by === "system"));
		if (visible.length === 0) return undefined;
		const completed = visible.filter((item) => item.status === "completed").length;
		const header = `TODO (${completed}/${visible.length})`;
		const rows = visible.map((item) => {
			const verifyTag = item.verify
				? item.verified
					? ` [verified:${item.verify}]`
					: ` [unverified:${item.verify}]`
				: "";
			return `  ${statusIcon(item.status)} [${item.id}] ${item.title}${verifyTag}`;
		});
		return [header, ...rows];
	}

	formatForContext(): string {
		const visible = this.activeTaskId
			? this.items.filter((t) => t.taskId === this.activeTaskId)
			: this.items.filter((t) => !(t.status === "cancelled" && t.cancelled_by === "system"));
		if (visible.length === 0) return "(暂无 TODO 任务)";
		return visible
			.map((item) => {
				const verifyNote = item.verify
					? item.verified
						? `, verified=${item.verify}`
						: `, pending_verify=${item.verify}`
					: "";
				return `- [${item.status}${verifyNote}] ${item.id}: ${item.title}`;
			})
			.join("\n");
	}

	private findTargetItem(id: string): TodoItem | undefined {
		if (this.activeTaskId) {
			const inActive = this.items.find((item) => item.taskId === this.activeTaskId && item.id === id);
			if (inActive) return inActive;
		}
		for (let i = this.items.length - 1; i >= 0; i--) {
			const item = this.items[i];
			if (item && item.id === id) return item;
		}
		return undefined;
	}
}

export interface AttachTodoOptions {
	verifyExecutor?: VerifyCmdExecutor;
	onTaskBound?: (taskId: string) => void;
}

/** Register the merged `todo` tool and keep TUI `assistant-todos` widget synchronized across branch switches. */
export function attachTodoModule(
	pi: ExtensionAPI,
	runtime: { config: AssistantConfig; workspace: WorkspacePaths },
	options: AttachTodoOptions = {},
): TodoStore {
	const store = new TodoStore();

	const syncWidget = (ctx: Pick<ExtensionContext, "hasUI" | "ui">) => {
		if (!ctx.hasUI) return;
		ctx.ui.setWidget(TODO_WIDGET_KEY, store.formatWidgetLines(), { placement: "aboveEditor" });
	};

	pi.on("session_start", (_event, ctx) => {
		store.replayFromBranch(ctx.sessionManager.getBranch());
		syncWidget(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		store.replayFromBranch(ctx.sessionManager.getBranch());
		syncWidget(ctx);
	});

	pi.on("before_agent_start", (event) => {
		if (event.messageType === "user") {
			store.advanceUserTurn();
		}
	});

	pi.on("tool_result", (event) => {
		if (
			!event.isError &&
			(event.toolName === "write" ||
				event.toolName === "edit" ||
				event.toolName === "fs_manage" ||
				event.toolName === "apply_note_changeset")
		) {
			store.notifyWorkspaceWrite();
		}
	});

	pi.registerTool({
		name: "todo",
		label: "TODO",
		description:
			"维护多步任务进度与交付验收条件（合并 criteria / verify='code'|'human' / verify_cmd）：标为 completed 时 Harness 会当场同步运行 verify_cmd 验证。",
		promptSnippet: "维护多步任务的 TODO 进度与 verify_cmd 确定性验收条件",
		executionMode: "sequential",
		parameters: TodoToolParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const timeoutMs = runtime.config.runtime.verifyCmdTimeoutSec * 1000;

			if (params.action === "rewrite") {
				const res = await store.rewriteWithVerification(params.items ?? [], {
					taskId: params.taskId,
					cwd: ctx.cwd,
					timeoutMs,
					hasUI: ctx.hasUI,
					dockerSandboxEnabled: runtime.config.flags.dockerSandbox,
					executor: options.verifyExecutor,
				});
				options.onTaskBound?.(res.taskId);
				pi.appendEntry(TODO_STATE_CUSTOM_TYPE, {
					taskId: res.taskId,
					items: store.getItems(),
				});
				syncWidget(ctx);

				const messages: string[] = [
					`已更新 TODO 清单（taskId=${res.taskId}${res.supersededCount > 0 ? `，自动收口旧任务未完成项 ${res.supersededCount} 条为 superseded` : ""}）：`,
					store.formatForContext(),
				];
				for (const fail of res.verifyFailures) {
					messages.push(
						`\n[verify_cmd 验证未通过 -> 已退回 in_progress] 步骤 [${fail.id}] (exit=${fail.exitCode}):\n${fail.output}`,
					);
				}
				for (const hErr of res.humanVerifyErrors) {
					messages.push(`\n[human 验证拦截] ${hErr}`);
				}
				return {
					content: [{ type: "text", text: messages.join("\n") }],
					details: {
						action: "rewrite",
						taskId: res.taskId,
						items: store.getItems(),
						verifyFailures: res.verifyFailures,
					},
				};
			}

			const targetId = params.id?.trim();
			const targetStatus = params.status;
			if (!targetId || !targetStatus) {
				return {
					content: [{ type: "text", text: "错误：action=update_status 时必须同时提供 id 与 status。" }],
					details: { action: "update_status", error: "missing_params" },
				};
			}

			const res = await store.updateStatusWithVerification(targetId, targetStatus, {
				verified: params.verified,
				cancelReason: params.cancel_reason,
				cwd: ctx.cwd,
				timeoutMs,
				hasUI: ctx.hasUI,
				dockerSandboxEnabled: runtime.config.flags.dockerSandbox,
				executor: options.verifyExecutor,
			});

			if (res.error && !res.item) {
				return {
					content: [{ type: "text", text: `错误：${res.error}` }],
					details: { action: "update_status", error: res.error },
				};
			}

			const currentTaskId = store.getActiveTaskId();
			if (currentTaskId) {
				options.onTaskBound?.(currentTaskId);
			}
			pi.appendEntry(TODO_STATE_CUSTOM_TYPE, {
				taskId: currentTaskId,
				items: store.getItems(),
			});
			syncWidget(ctx);

			const lines: string[] = [
				`步骤 [${res.item?.id}] 当前状态：${res.item?.status}${res.item?.verified ? " (verified)" : ""}。`,
				store.formatForContext(),
			];
			if (res.verifyFailure) {
				lines.push(
					`\n[verify_cmd 验证失败 -> 已退回 ${res.item?.status}] (exit=${res.verifyFailure.exitCode}):\n${res.verifyFailure.output}`,
				);
			}
			if (res.error) {
				lines.push(`\n[验证约束提醒] ${res.error}`);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					action: "update_status",
					item: res.item,
					items: store.getItems(),
					verifyFailure: res.verifyFailure,
				},
			};
		},
	});

	return store;
}

function statusIcon(status: TodoStatus): string {
	switch (status) {
		case "completed":
			return "[x]";
		case "in_progress":
			return "[>]";
		case "cancelled":
			return "[-]";
		case "pending":
			return "[ ]";
	}
}
