// Unified TaskRun state machine and strict completion semantics (PA-RUN-01, MOD-007, PLN-006).

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TodoItem } from "../context/todo.ts";

export type TaskRunStatus =
	| "queued"
	| "planning"
	| "running"
	| "waiting_for_approval"
	| "waiting_for_input"
	| "completed"
	| "partially_completed"
	| "failed"
	| "cancelled"
	| "budget_exceeded";

export interface TaskRunBudgetUsage {
	turns: number;
	toolCalls: number;
	durationMs: number;
	estimatedCostUsd: number;
}

export type AcceptanceCriterionSource = "user" | "inferred";
export type AcceptanceCriterionVerifyKind = "code" | "human" | "judge";
export type AcceptanceCriterionStatus = "pending" | "satisfied" | "failed";

export interface AcceptanceCriterion {
	id: string;
	description: string;
	source: AcceptanceCriterionSource;
	verify: AcceptanceCriterionVerifyKind;
	status: AcceptanceCriterionStatus;
	/** Deterministic check evidence (required when verify === "code" before completed). */
	verificationEvidence?: string;
	updatedAt: string;
}

export interface TaskRunRecord {
	runId: string;
	sessionId: string;
	goal: string;
	acceptanceCriteria: AcceptanceCriterion[];
	tainted: boolean;
	taintedSources: string[];
	status: TaskRunStatus;
	startedAt: string;
	endedAt?: string;
	terminationReason?: string;
	planVersion: number;
	budgetUsage: TaskRunBudgetUsage;
	updatedAt: string;
}

export interface TaskRunTransitionOptions {
	reason?: string;
	unfinishedCriticalSteps?: number;
	deliverySatisfied?: boolean;
	bumpPlanVersion?: boolean;
	now?: Date;
}

export class TaskRunTransitionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TaskRunTransitionError";
	}
}

export const TERMINAL_TASK_RUN_STATUSES: ReadonlySet<TaskRunStatus> = new Set([
	"completed",
	"partially_completed",
	"failed",
	"cancelled",
	"budget_exceeded",
]);

const ALLOWED_TRANSITIONS: Readonly<Record<TaskRunStatus, ReadonlySet<TaskRunStatus>>> = {
	queued: new Set(["planning", "running", "cancelled", "failed"]),
	planning: new Set([
		"running",
		"waiting_for_approval",
		"waiting_for_input",
		"partially_completed",
		"failed",
		"cancelled",
		"budget_exceeded",
	]),
	running: new Set([
		"planning",
		"waiting_for_approval",
		"waiting_for_input",
		"completed",
		"partially_completed",
		"failed",
		"cancelled",
		"budget_exceeded",
	]),
	waiting_for_approval: new Set(["running", "partially_completed", "failed", "cancelled", "budget_exceeded"]),
	waiting_for_input: new Set(["running", "planning", "partially_completed", "failed", "cancelled", "budget_exceeded"]),
	completed: new Set(),
	partially_completed: new Set(),
	failed: new Set(),
	cancelled: new Set(),
	budget_exceeded: new Set(),
};

/** Check whether transitioning from current status to nextStatus is permitted by the state machine. */
export function isValidTaskRunTransition(from: TaskRunStatus, to: TaskRunStatus): boolean {
	return ALLOWED_TRANSITIONS[from].has(to);
}

/** Check whether a TaskRun status is terminal. */
export function isTerminalTaskRunStatus(status: TaskRunStatus): boolean {
	return TERMINAL_TASK_RUN_STATUSES.has(status);
}

/** Generate a deterministic-prefix unique runId for auditing and recovery. */
export function generateRunId(seq: number, now = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	const rand = Math.random().toString(36).slice(2, 6);
	return `run-${stamp}-${String(seq).padStart(3, "0")}-${rand}`;
}

/** Runtime manager enforcing TaskRun lifecycle transitions, runId generation, and honest completion semantics. */
export class TaskRunManager {
	private readonly runs = new Map<string, TaskRunRecord>();
	private readonly listeners = new Set<(run: TaskRunRecord) => void>();
	private activeRunId: string | undefined;
	private seq = 0;

	/** Subscribe to TaskRun state changes (e.g. for cross-process checkpoint persistence). */
	onChange(listener: (run: TaskRunRecord) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** Create a new TaskRun in queued state and set it as active. */
	createRun(sessionId: string, goal: string, now = new Date()): TaskRunRecord {
		this.seq += 1;
		const runId = generateRunId(this.seq, now);
		const iso = now.toISOString();
		const record: TaskRunRecord = {
			runId,
			sessionId,
			goal: goal.trim() || "(未命名任务)",
			acceptanceCriteria: [],
			tainted: false,
			taintedSources: [],
			status: "queued",
			startedAt: iso,
			updatedAt: iso,
			planVersion: 1,
			budgetUsage: {
				turns: 0,
				toolCalls: 0,
				durationMs: 0,
				estimatedCostUsd: 0,
			},
		};
		this.runs.set(runId, record);
		this.activeRunId = runId;
		this.emit(record);
		return record;
	}

	/** Restore a persisted TaskRun record (used by cross-process recovery). */
	restoreRun(record: TaskRunRecord, setActive = false): TaskRunRecord {
		const cloned: TaskRunRecord = {
			...record,
			acceptanceCriteria: (record.acceptanceCriteria ?? []).map((c) => ({ ...c })),
			tainted: Boolean(record.tainted),
			taintedSources: [...(record.taintedSources ?? [])],
			budgetUsage: { ...record.budgetUsage },
		};
		this.runs.set(cloned.runId, cloned);
		if (setActive) {
			this.activeRunId = cloned.runId;
		}
		this.emit(cloned);
		return cloned;
	}

	/** Replace or set structured acceptance criteria on a TaskRun (PA-RUN-03). */
	setAcceptanceCriteria(runId: string, criteria: readonly AcceptanceCriterion[]): TaskRunRecord {
		const run = this.runs.get(runId);
		if (!run) {
			throw new TaskRunTransitionError(`找不到任务运行记录 runId="${runId}"。`);
		}
		run.acceptanceCriteria = criteria.map((c) => ({ ...c }));
		run.updatedAt = new Date().toISOString();
		this.emit(run);
		return run;
	}

	/** Mark the TaskRun as tainted after ingesting untrusted external content (PA-SEC-06). */
	markTainted(runId: string, source: string): TaskRunRecord {
		const run = this.runs.get(runId);
		if (!run) {
			throw new TaskRunTransitionError(`找不到任务运行记录 runId="${runId}"。`);
		}
		run.tainted = true;
		if (source && !run.taintedSources.includes(source)) {
			run.taintedSources.push(source);
		}
		run.updatedAt = new Date().toISOString();
		this.emit(run);
		return run;
	}

	/** Get the currently active TaskRun, if any. */
	getActiveRun(): TaskRunRecord | undefined {
		return this.activeRunId ? this.runs.get(this.activeRunId) : undefined;
	}

	/** Set the active runId explicitly (e.g. when resuming a checkpoint). */
	setActiveRun(runId: string | undefined): void {
		this.activeRunId = runId;
	}

	/** Retrieve a TaskRun by runId. */
	getRun(runId: string): TaskRunRecord | undefined {
		return this.runs.get(runId);
	}

	/** List all runs known in this manager in chronological order. */
	listRuns(): TaskRunRecord[] {
		return [...this.runs.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
	}

	/** Transition a TaskRun to nextStatus while enforcing strict transition and completion gates. */
	transition(runId: string, nextStatus: TaskRunStatus, options: TaskRunTransitionOptions = {}): TaskRunRecord {
		const run = this.runs.get(runId);
		if (!run) {
			throw new TaskRunTransitionError(`找不到任务运行记录 runId="${runId}"。`);
		}

		if (!isValidTaskRunTransition(run.status, nextStatus)) {
			throw new TaskRunTransitionError(
				`非法的 TaskRun 状态转换：${run.status} -> ${nextStatus}（runId=${runId}）。禁止通过非预期跳转掩盖错误。`,
			);
		}

		if (nextStatus === "completed") {
			const unfinished = options.unfinishedCriticalSteps ?? 0;
			if (unfinished > 0 || options.deliverySatisfied === false) {
				throw new TaskRunTransitionError(
					`严禁将未完成关键步骤（剩余 ${unfinished} 项）或未满足交付条件的任务标记为 completed（runId=${runId}），请如实收敛为 partially_completed 或 failed。`,
				);
			}
			// PA-RUN-03: verify every structured acceptance criterion before allowing completed.
			const unmet: string[] = [];
			for (const c of run.acceptanceCriteria) {
				if (c.status !== "satisfied") {
					unmet.push(`[${c.id}] ${c.description} (status=${c.status})`);
				} else if (c.verify === "code" && (!c.verificationEvidence || c.verificationEvidence.trim().length === 0)) {
					unmet.push(`[${c.id}] ${c.description} (verify=code 缺少确定性校验结果)`);
				}
			}
			if (unmet.length > 0) {
				throw new TaskRunTransitionError(
					`验收条件核对未通过（PA-RUN-03，runId=${runId}），拒绝标记为 completed，请收敛为 partially_completed。未满足项：${unmet.join("；")}`,
				);
			}
		}

		const now = options.now ?? new Date();
		const iso = now.toISOString();
		run.status = nextStatus;
		run.updatedAt = iso;
		if (options.bumpPlanVersion || nextStatus === "planning") {
			run.planVersion += 1;
		}
		if (options.reason !== undefined) {
			run.terminationReason = options.reason;
		}
		if (isTerminalTaskRunStatus(nextStatus)) {
			run.endedAt = iso;
			run.budgetUsage.durationMs = Math.max(
				run.budgetUsage.durationMs,
				Math.max(0, now.getTime() - new Date(run.startedAt).getTime()),
			);
		}

		this.emit(run);
		return run;
	}

	/** Increment budget consumption counters on an active TaskRun. */
	recordBudgetDelta(runId: string, delta: Partial<TaskRunBudgetUsage>, now = new Date()): TaskRunRecord {
		const run = this.runs.get(runId);
		if (!run) {
			throw new TaskRunTransitionError(`找不到任务运行记录 runId="${runId}"。`);
		}
		run.budgetUsage.turns += delta.turns ?? 0;
		run.budgetUsage.toolCalls += delta.toolCalls ?? 0;
		run.budgetUsage.estimatedCostUsd =
			Math.round((run.budgetUsage.estimatedCostUsd + (delta.estimatedCostUsd ?? 0)) * 1_000_000) / 1_000_000;
		if (delta.durationMs !== undefined) {
			run.budgetUsage.durationMs = Math.max(run.budgetUsage.durationMs, delta.durationMs);
		} else {
			run.budgetUsage.durationMs = Math.max(
				run.budgetUsage.durationMs,
				Math.max(0, now.getTime() - new Date(run.startedAt).getTime()),
			);
		}
		run.updatedAt = now.toISOString();
		this.emit(run);
		return run;
	}

	private emit(run: TaskRunRecord): void {
		for (const listener of this.listeners) {
			listener(run);
		}
	}
}

export interface AttachTaskRunOptions {
	getTodos?: () => readonly TodoItem[];
}

/** Attach TaskRun lifecycle tracking onto pi's session and agent turn hooks. */
export function attachTaskRunModule(pi: ExtensionAPI, options: AttachTaskRunOptions = {}): TaskRunManager {
	const manager = new TaskRunManager();

	pi.on("session_start", () => {
		manager.setActiveRun(undefined);
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType !== "user") return;
		const existing = manager.getActiveRun();
		if (existing && !isTerminalTaskRunStatus(existing.status)) {
			if (existing.status === "waiting_for_input" || existing.status === "waiting_for_approval") {
				manager.transition(existing.runId, "running", { reason: "收到用户补充输入，继续执行" });
			}
			return;
		}
		const run = manager.createRun(ctx.sessionManager.getSessionId(), event.prompt);
		manager.transition(run.runId, "planning");
		manager.transition(run.runId, "running");
	});

	pi.on("tool_result", () => {
		const active = manager.getActiveRun();
		if (active && !isTerminalTaskRunStatus(active.status)) {
			manager.recordBudgetDelta(active.runId, { toolCalls: 1 });
		}
	});

	pi.on("agent_end", (event) => {
		const active = manager.getActiveRun();
		if (!active || isTerminalTaskRunStatus(active.status)) return;

		const lastMsg = event.messages[event.messages.length - 1];
		if (lastMsg && lastMsg.role === "assistant") {
			const assistant = lastMsg as AssistantMessage;
			if (assistant.stopReason === "error") {
				const todos = options.getTodos?.() ?? [];
				const hasCompletedSome = todos.some((t) => t.status === "completed");
				manager.transition(active.runId, hasCompletedSome ? "partially_completed" : "failed", {
					reason: assistant.errorMessage ?? "主模型调用异常终止",
				});
				return;
			}
			if (assistant.stopReason === "aborted") {
				manager.transition(active.runId, "cancelled", {
					reason: "任务被用户或看门狗中止",
				});
				return;
			}
		}

		const todos = options.getTodos?.() ?? [];
		const unfinished = todos.filter((t) => t.status === "pending" || t.status === "in_progress").length;
		const unmetCriteria = active.acceptanceCriteria.filter(
			(c) => c.status !== "satisfied" || (c.verify === "code" && !c.verificationEvidence?.trim()),
		);
		if (unfinished > 0 || unmetCriteria.length > 0) {
			const parts: string[] = [];
			if (unfinished > 0) parts.push(`仍有 ${unfinished} 项未完成 TODO 步骤`);
			if (unmetCriteria.length > 0) {
				parts.push(`仍有 ${unmetCriteria.length} 条未满足验收条件 (${unmetCriteria.map((c) => c.id).join(", ")})`);
			}
			manager.transition(active.runId, "partially_completed", {
				reason: `${parts.join("；")}，未满足完整交付条件`,
			});
			return;
		}

		manager.transition(active.runId, "completed", {
			unfinishedCriticalSteps: 0,
			deliverySatisfied: true,
			reason: "任务已完成交付",
		});
	});

	return manager;
}
