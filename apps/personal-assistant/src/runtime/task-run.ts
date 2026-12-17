// Streamlined TaskRun state machine, 1A single-run budget guardrails, approval duration pause,
// parentRunId taskId inheritance, superseded closure, and PID+startedAt orphan convergence (Section 1.4).

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TodoItem } from "../context/todo.ts";
import { AssistantError } from "../errors.ts";
import type { StateDatabase, TaskRunRow } from "./state-db.ts";
import { generateUlid } from "./ulid.ts";
import { getCurrentProcessStartedAt, isProcessAlive, type ProcessLivenessChecker } from "./writer-lock.ts";

export type TaskRunStatus =
	| "running"
	| "waiting_for_approval"
	| "completed"
	| "partially_completed"
	| "failed"
	| "cancelled"
	| "budget_exceeded";

export type CompletedEndReason = "all_done" | "no_todo" | "asked_user";
export type PartiallyCompletedEndReason =
	| "incomplete_todo"
	| "cancelled_todo"
	| "verify_failed"
	| "awaiting_human_verify"
	| "awaiting_user_reply"
	| "headless_approval_denied";
export type FailedEndReason = "model_error" | "tool_error" | "security_blocked" | "process_crashed";
export type CancelledEndReason = "user_aborted";
export type BudgetExceededEndReason = "cost_or_token_limit" | "max_iterations" | "max_duration";

export type TaskRunEndReason =
	| CompletedEndReason
	| PartiallyCompletedEndReason
	| FailedEndReason
	| CancelledEndReason
	| BudgetExceededEndReason;

export interface TaskRunBudgetLimits {
	maxIterations: number;
	maxDurationMs: number;
	maxTokensPerRun: number;
	maxCostCnyPerRun: number;
}

export interface TaskRunBudgetUsage {
	iterations: number;
	turns: number;
	toolCalls: number;
	activeDurationMs: number;
	durationMs: number;
	tokensUsed: number;
	costCny: number;
	estimatedCostUsd: number;
}

export interface TaskRunRecord {
	runId: string;
	sessionId: string;
	parentRunId: string | null;
	activeTaskId: string | null;
	goal: string;
	status: TaskRunStatus;
	endReason?: TaskRunEndReason;
	/** Alias for M4-M9 modules expecting terminationReason */
	terminationReason?: string;
	ownerPid: number;
	ownerStartedAt: string;
	tainted: boolean;
	taintedSources: string[];
	requestHumanInputCalled: boolean;
	startedAt: string;
	endedAt?: string;
	updatedAt: string;
	budgetUsage: TaskRunBudgetUsage;
	checkpointJson?: string | null;
}

export interface TaskRunTransitionOptions {
	endReason?: TaskRunEndReason;
	reason?: string;
	todos?: readonly TodoItem[];
	now?: Date;
}

export class TaskRunTransitionError extends AssistantError {
	constructor(message: string) {
		super("INTERNAL_ERROR", message);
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
	running: new Set([
		"waiting_for_approval",
		"completed",
		"partially_completed",
		"failed",
		"cancelled",
		"budget_exceeded",
	]),
	// waiting_for_approval -> running (approved/rejected single action) OR -> cancelled (user aborted entire task)
	// Also allows headless fail-closed -> partially_completed or process crash -> failed
	waiting_for_approval: new Set(["running", "cancelled", "partially_completed", "failed"]),
	completed: new Set(),
	partially_completed: new Set(),
	failed: new Set(),
	cancelled: new Set(),
	budget_exceeded: new Set(),
};

const VALID_END_REASONS_BY_STATUS: Readonly<Record<Exclude<TaskRunStatus, "running" | "waiting_for_approval">, ReadonlySet<TaskRunEndReason>>> = {
	completed: new Set<TaskRunEndReason>(["all_done", "no_todo", "asked_user"]),
	partially_completed: new Set<TaskRunEndReason>([
		"incomplete_todo",
		"cancelled_todo",
		"verify_failed",
		"awaiting_human_verify",
		"awaiting_user_reply",
		"headless_approval_denied",
	]),
	failed: new Set<TaskRunEndReason>(["model_error", "tool_error", "security_blocked", "process_crashed"]),
	cancelled: new Set<TaskRunEndReason>(["user_aborted"]),
	budget_exceeded: new Set<TaskRunEndReason>(["cost_or_token_limit", "max_iterations", "max_duration"]),
};

export const DEFAULT_RUN_BUDGET_LIMITS: TaskRunBudgetLimits = {
	maxIterations: 25,
	maxDurationMs: 15 * 60_000,
	maxTokensPerRun: 200_000,
	maxCostCnyPerRun: 2.0,
};

/** Check whether transitioning from `from` to `to` is permitted by the streamlined state machine. */
export function isValidTaskRunTransition(from: TaskRunStatus, to: TaskRunStatus): boolean {
	return ALLOWED_TRANSITIONS[from].has(to);
}

/** Check whether a TaskRunStatus is terminal. */
export function isTerminalTaskRunStatus(status: TaskRunStatus): boolean {
	return TERMINAL_TASK_RUN_STATUSES.has(status);
}

/** Generate a monotonic ULID-prefixed runId (`run-01J...`). */
export function generateRunId(now = new Date()): string {
	return generateUlid("run", now.getTime());
}

/** Check whether a todo item is still open (pending/in_progress) or requires verification not yet passed. */
export function isTodoOpenOrUnverified(item: TodoItem): boolean {
	if (item.status === "pending" || item.status === "in_progress") {
		return true;
	}
	if (item.status === "completed" && (item.verify === "code" || item.verify === "human") && item.verified !== true) {
		return true;
	}
	return false;
}

/**
 * Determine terminal status and standard `endReason` strictly from bound `todo` items and `requestHumanInputCalled` (Section 1.4):
 * - No critical/non-critical distinction: every item in the bound taskId participates.
 * - `asked_user` / `awaiting_user_reply` ONLY when `requestHumanInputCalled === true`.
 * - System `superseded` cancellations on older taskIds do not penalize the new taskId.
 */
export function evaluateRunCompletionOutcome(options: {
	todos: readonly TodoItem[];
	activeTaskId: string | null;
	requestHumanInputCalled: boolean;
}): { status: "completed" | "partially_completed"; endReason: CompletedEndReason | PartiallyCompletedEndReason } {
	const scopedTodos = options.activeTaskId
		? options.todos.filter((t) => (t.taskId ?? null) === options.activeTaskId)
		: options.todos.filter((t) => !(t.status === "cancelled" && t.cancelled_by === "system"));

	if (scopedTodos.length === 0) {
		return {
			status: "completed",
			endReason: options.requestHumanInputCalled ? "asked_user" : "no_todo",
		};
	}

	const hasOpen = scopedTodos.some((t) => t.status === "pending" || t.status === "in_progress");
	const hasUnverifiedHuman = scopedTodos.some(
		(t) => t.status === "completed" && t.verify === "human" && t.verified !== true,
	);
	const hasUnverifiedCode = scopedTodos.some(
		(t) => t.status === "completed" && t.verify === "code" && t.verified !== true,
	);
	const hasModelCancelled = scopedTodos.some(
		(t) => t.status === "cancelled" && t.cancelled_by !== "system",
	);

	if (options.requestHumanInputCalled && (hasOpen || hasUnverifiedHuman || hasUnverifiedCode)) {
		return { status: "partially_completed", endReason: "awaiting_user_reply" };
	}
	if (hasOpen) {
		return { status: "partially_completed", endReason: "incomplete_todo" };
	}
	if (hasUnverifiedCode) {
		return { status: "partially_completed", endReason: "verify_failed" };
	}
	if (hasUnverifiedHuman) {
		return { status: "partially_completed", endReason: "awaiting_human_verify" };
	}
	if (hasModelCancelled) {
		return { status: "partially_completed", endReason: "cancelled_todo" };
	}

	return {
		status: "completed",
		endReason: options.requestHumanInputCalled ? "asked_user" : "all_done",
	};
}

export interface TaskRunManagerOptions {
	stateDb?: StateDatabase;
	ownerPid?: number;
	ownerStartedAt?: string;
	getBudgetLimits?: () => TaskRunBudgetLimits;
}

/**
 * Runtime manager enforcing the streamlined TaskRun state machine:
 * - Pauses active duration timing while in `waiting_for_approval`
 * - Enforces 1A single-run budget guardrails (`max_iterations`, `max_duration`, `cost_or_token_limit`)
 * - Automatically inherits unfinished `activeTaskId` across `parentRunId` chains
 * - Converges dead-process orphan runs on startup via PID + `startedAt`
 */
export class TaskRunManager {
	private readonly runs = new Map<string, TaskRunRecord>();
	private readonly activeSegmentStartMs = new Map<string, number | null>();
	private readonly listeners = new Set<(run: TaskRunRecord) => void>();
	private readonly lastRunBySession = new Map<string, string>();
	private readonly stateDb?: StateDatabase;
	private readonly ownerPid: number;
	private readonly ownerStartedAt: string;
	private readonly getBudgetLimits: () => TaskRunBudgetLimits;
	private activeRunId: string | undefined;

	constructor(options: TaskRunManagerOptions = {}) {
		this.stateDb = options.stateDb;
		this.ownerPid = options.ownerPid ?? process.pid;
		this.ownerStartedAt = options.ownerStartedAt ?? getCurrentProcessStartedAt();
		this.getBudgetLimits = options.getBudgetLimits ?? (() => DEFAULT_RUN_BUDGET_LIMITS);
	}

	onChange(listener: (run: TaskRunRecord) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/**
	 * Create a new `TaskRun` directly in `running` state:
	 * Automatically links `parentRunId` to the previous run in the same session, and inherits `activeTaskId`
	 * whenever that previous task chain still has unfinished or unverified `todo` items (regardless of prior terminal state).
	 */
	createRun(
		sessionId: string,
		goal: string,
		options: {
			now?: Date;
			parentRunId?: string | null;
			todos?: readonly TodoItem[];
			explicitTaskId?: string | null;
		} = {},
	): TaskRunRecord {
		const now = options.now ?? new Date();
		const nowMs = now.getTime();
		const iso = now.toISOString();
		const runId = generateRunId(now);

		const prevRunId =
			options.parentRunId !== undefined ? options.parentRunId : (this.lastRunBySession.get(sessionId) ?? null);
		let inheritedTaskId: string | null = options.explicitTaskId ?? null;

		if (!inheritedTaskId && prevRunId) {
			const prevRun = this.runs.get(prevRunId) ?? this.loadRunFromDb(prevRunId);
			if (prevRun?.activeTaskId && options.todos) {
				const stillOpen = options.todos.some(
					(t) => (t.taskId ?? null) === prevRun.activeTaskId && isTodoOpenOrUnverified(t),
				);
				if (stillOpen) {
					inheritedTaskId = prevRun.activeTaskId;
				}
			}
		}

		const record: TaskRunRecord = {
			runId,
			sessionId,
			parentRunId: prevRunId,
			activeTaskId: inheritedTaskId,
			goal: goal.trim() || "(未命名任务)",
			status: "running",
			ownerPid: this.ownerPid,
			ownerStartedAt: this.ownerStartedAt,
			tainted: false,
			taintedSources: [],
			requestHumanInputCalled: false,
			startedAt: iso,
			updatedAt: iso,
			budgetUsage: {
				iterations: 0,
				turns: 0,
				toolCalls: 0,
				activeDurationMs: 0,
				durationMs: 0,
				tokensUsed: 0,
				costCny: 0,
				estimatedCostUsd: 0,
			},
			checkpointJson: null,
		};

		this.runs.set(runId, record);
		this.activeSegmentStartMs.set(runId, nowMs);
		this.lastRunBySession.set(sessionId, runId);
		this.activeRunId = runId;
		this.persistAndEmit(record);
		return record;
	}

	/** Restore a persisted TaskRun record into memory. */
	restoreRun(record: TaskRunRecord, setActive = false): TaskRunRecord {
		const cloned: TaskRunRecord = {
			...record,
			taintedSources: [...(record.taintedSources ?? [])],
			budgetUsage: { ...record.budgetUsage },
		};
		this.runs.set(cloned.runId, cloned);
		this.lastRunBySession.set(cloned.sessionId, cloned.runId);
		if (cloned.status === "running") {
			this.activeSegmentStartMs.set(cloned.runId, Date.now());
		} else {
			this.activeSegmentStartMs.set(cloned.runId, null);
		}
		if (setActive) {
			this.activeRunId = cloned.runId;
		}
		this.persistAndEmit(cloned);
		return cloned;
	}

	/**
	 * Bind a `taskId` to the run. If the run previously inherited a DIFFERENT open `activeTaskId`,
	 * returns `{ supersededTaskId }` so the TodoStore deterministically closes old open items as `superseded` (`cancelled_by: "system"`).
	 */
	bindTaskId(runId: string, newTaskId: string): { supersededTaskId: string | null } {
		const run = this.requireRun(runId);
		const prevTaskId = run.activeTaskId;
		run.activeTaskId = newTaskId;
		run.updatedAt = new Date().toISOString();
		this.persistAndEmit(run);
		if (prevTaskId && prevTaskId !== newTaskId) {
			return { supersededTaskId: prevTaskId };
		}
		return { supersededTaskId: null };
	}

	/** Clear `activeTaskId` inheritance when user explicitly cancels the old task chain. */
	clearInheritedTask(runId: string): string | null {
		const run = this.requireRun(runId);
		const old = run.activeTaskId;
		run.activeTaskId = null;
		run.updatedAt = new Date().toISOString();
		this.persistAndEmit(run);
		return old;
	}

	/** Record that `request_human_input` tool was deterministically invoked during this run. */
	markHumanInputRequested(runId: string): TaskRunRecord {
		const run = this.requireRun(runId);
		run.requestHumanInputCalled = true;
		run.updatedAt = new Date().toISOString();
		this.persistAndEmit(run);
		return run;
	}

	/** Mark the TaskRun as tainted after reading untrusted external content or spilled >12KB paste artifact. */
	markTainted(runId: string, source: string): TaskRunRecord {
		const run = this.requireRun(runId);
		run.tainted = true;
		if (source && !run.taintedSources.includes(source)) {
			run.taintedSources.push(source);
		}
		run.updatedAt = new Date().toISOString();
		this.persistAndEmit(run);
		return run;
	}

	/**
	 * Enter approval gate (`running -> waiting_for_approval`) and PAUSE `max_duration` active timer!
	 * In headless mode (`hasUI === false`), immediately fails closed to `partially_completed` (`headless_approval_denied`).
	 */
	enterApprovalWait(runId: string, options: { hasUI?: boolean; now?: Date; checkpointJson?: string } = {}): TaskRunRecord {
		const now = options.now ?? new Date();
		if (options.hasUI === false) {
			return this.transition(runId, "partially_completed", {
				endReason: "headless_approval_denied",
				reason: "Headless 无人值守模式遇到需人工审批操作，已按 Fail-Closed 终止运行。",
				now,
			});
		}
		const run = this.requireRun(runId);
		if (options.checkpointJson !== undefined) {
			run.checkpointJson = options.checkpointJson;
		}
		return this.transition(runId, "waiting_for_approval", { now });
	}

	/** Resume execution after single-action approval decision (`waiting_for_approval -> running`), restarting active timer. */
	resumeFromApprovalWait(runId: string, now = new Date()): TaskRunRecord {
		return this.transition(runId, "running", { now });
	}

	getActiveRun(): TaskRunRecord | undefined {
		return this.activeRunId ? this.runs.get(this.activeRunId) : undefined;
	}

	setActiveRun(runId: string | undefined): void {
		this.activeRunId = runId;
	}

	getRun(runId: string): TaskRunRecord | undefined {
		return this.runs.get(runId) ?? this.loadRunFromDb(runId);
	}

	listRuns(): TaskRunRecord[] {
		return [...this.runs.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
	}

	/** Compute current active execution duration (excluding any time spent in `waiting_for_approval`). */
	getActiveDurationMs(runId: string, now = new Date()): number {
		const run = this.requireRun(runId);
		const segStart = this.activeSegmentStartMs.get(runId);
		if (run.status === "running" && segStart !== null && segStart !== undefined) {
			return run.budgetUsage.activeDurationMs + Math.max(0, now.getTime() - segStart);
		}
		return run.budgetUsage.activeDurationMs;
	}

	/**
	 * Transition a TaskRun to `nextStatus` while enforcing:
	 * 1. Valid streamlined transition graph
	 * 2. Active duration timer pause/resume around `waiting_for_approval`
	 * 3. Strict `todo` verification gates before `completed`
	 * 4. Standard `TaskRunEndReason` dictionary invariants
	 */
	transition(runId: string, nextStatus: TaskRunStatus, options: TaskRunTransitionOptions = {}): TaskRunRecord {
		const run = this.requireRun(runId);
		const now = options.now ?? new Date();
		const nowMs = now.getTime();

		if (!isValidTaskRunTransition(run.status, nextStatus)) {
			throw new TaskRunTransitionError(
				`非法的 TaskRun 状态转换：${run.status} -> ${nextStatus}（runId=${runId}）。`,
			);
		}

		// Flush elapsed active duration if leaving `running`
		if (run.status === "running" && nextStatus !== "running") {
			this.flushActiveSegment(run, nowMs);
		}

		let resolvedEndReason = options.endReason;

		if (nextStatus === "completed") {
			if (options.todos) {
				const outcome = evaluateRunCompletionOutcome({
					todos: options.todos,
					activeTaskId: run.activeTaskId,
					requestHumanInputCalled: run.requestHumanInputCalled,
				});
				if (outcome.status !== "completed") {
					throw new TaskRunTransitionError(
						`严禁在存在未完成/未验证/已取消 todo 时标记为 completed（runId=${runId}，应为 partially_completed / ${outcome.endReason}）。`,
					);
				}
				resolvedEndReason = resolvedEndReason ?? outcome.endReason;
			} else {
				resolvedEndReason = resolvedEndReason ?? (run.requestHumanInputCalled ? "asked_user" : "no_todo");
			}
		} else if (nextStatus === "partially_completed") {
			resolvedEndReason = resolvedEndReason ?? "incomplete_todo";
		} else if (nextStatus === "failed") {
			resolvedEndReason = resolvedEndReason ?? "model_error";
		} else if (nextStatus === "cancelled") {
			resolvedEndReason = resolvedEndReason ?? "user_aborted";
		} else if (nextStatus === "budget_exceeded") {
			resolvedEndReason = resolvedEndReason ?? "cost_or_token_limit";
		}

		if (isTerminalTaskRunStatus(nextStatus)) {
			const allowedSet = VALID_END_REASONS_BY_STATUS[nextStatus as Exclude<TaskRunStatus, "running" | "waiting_for_approval">];
			if (!resolvedEndReason || !allowedSet.has(resolvedEndReason)) {
				throw new TaskRunTransitionError(
					`终态 ${nextStatus} 的 endReason="${String(resolvedEndReason)}" 不符合标准字典（允许值：${[...allowedSet].join(" | ")}）。`,
				);
			}
		}

		if (nextStatus === "running") {
			this.activeSegmentStartMs.set(runId, nowMs);
		} else {
			this.activeSegmentStartMs.set(runId, null);
		}

		const iso = now.toISOString();
		run.status = nextStatus;
		run.updatedAt = iso;
		if (resolvedEndReason !== undefined) {
			run.endReason = resolvedEndReason;
			run.terminationReason = options.reason ?? resolvedEndReason;
		} else if (options.reason !== undefined) {
			run.terminationReason = options.reason;
		}
		if (isTerminalTaskRunStatus(nextStatus)) {
			run.endedAt = iso;
		}

		this.persistAndEmit(run);
		return run;
	}

	/**
	 * Record foreground LLM/tool budget usage delta and enforce 1A Single-Run Budget Guardrail:
	 * - `maxIterations` (default 25 LLM inference rounds, excluding transient retries)
	 * - `maxDurationMs` (default 15m active duration, excluding `waiting_for_approval`)
	 * - `cost_or_token_limit` (`tokensUsed >= maxTokensPerRun` OR `costCny >= maxCostCnyPerRun`)
	 * Automatically transitions to `budget_exceeded` if any limit is reached!
	 */
	recordBudgetDelta(
		runId: string,
		delta: {
			iterations?: number;
			turns?: number;
			toolCalls?: number;
			tokensUsed?: number;
			costCny?: number;
			estimatedCostUsd?: number;
			durationMs?: number;
		},
		now = new Date(),
	): TaskRunRecord {
		const run = this.requireRun(runId);
		const nowMs = now.getTime();
		if (run.status === "running") {
			this.flushActiveSegment(run, nowMs);
			this.activeSegmentStartMs.set(runId, nowMs);
		}

		const iterDelta = delta.iterations ?? delta.turns ?? 0;
		run.budgetUsage.iterations += iterDelta;
		run.budgetUsage.turns = run.budgetUsage.iterations;
		run.budgetUsage.toolCalls += delta.toolCalls ?? 0;
		run.budgetUsage.tokensUsed += delta.tokensUsed ?? 0;
		const cnyDelta = delta.costCny ?? delta.estimatedCostUsd ?? 0;
		run.budgetUsage.costCny = Math.round((run.budgetUsage.costCny + cnyDelta) * 1_000_000) / 1_000_000;
		run.budgetUsage.estimatedCostUsd = run.budgetUsage.costCny;

		if (delta.durationMs !== undefined) {
			run.budgetUsage.activeDurationMs = Math.max(run.budgetUsage.activeDurationMs, delta.durationMs);
			run.budgetUsage.durationMs = run.budgetUsage.activeDurationMs;
		}
		run.updatedAt = now.toISOString();

		if (run.status === "running") {
			const breach = this.checkBudgetBreach(run, now);
			if (breach) {
				return this.transition(runId, "budget_exceeded", {
					endReason: breach,
					reason: `触发单次运行预算护栏：${breach}`,
					now,
				});
			}
		}

		this.persistAndEmit(run);
		return run;
	}

	/** Check whether an active run has exceeded any of the 1A single-run budget limits. */
	checkBudgetBreach(run: TaskRunRecord, now = new Date()): BudgetExceededEndReason | null {
		const limits = this.getBudgetLimits();
		const activeMs = this.getActiveDurationMs(run.runId, now);
		if (limits.maxDurationMs > 0 && activeMs >= limits.maxDurationMs) {
			return "max_duration";
		}
		if (limits.maxIterations > 0 && run.budgetUsage.iterations >= limits.maxIterations) {
			return "max_iterations";
		}
		if (
			(limits.maxTokensPerRun > 0 && run.budgetUsage.tokensUsed >= limits.maxTokensPerRun) ||
			(limits.maxCostCnyPerRun > 0 && run.budgetUsage.costCny >= limits.maxCostCnyPerRun)
		) {
			return "cost_or_token_limit";
		}
		return null;
	}

	/**
	 * Startup orphan convergence (Section 1.4):
	 * Scans `state.sqlite` `task_runs` for `running` / `waiting_for_approval` records whose `(owner_pid, owner_started_at)`
	 * is no longer alive, converging them to `failed` (`endReason: "process_crashed"`) while preserving `checkpoint_json`.
	 */
	reconcileOrphanRuns(isAlive: ProcessLivenessChecker = isProcessAlive, now = new Date()): TaskRunRow[] {
		if (!this.stateDb) return [];
		const openRows = this.stateDb.listNonTerminalTaskRuns();
		const converged: TaskRunRow[] = [];
		const endedIso = now.toISOString();

		for (const row of openRows) {
			if (!isAlive(row.ownerPid, row.ownerStartedAt)) {
				const updated: TaskRunRow = {
					...row,
					status: "failed",
					endReason: "process_crashed",
					endedAt: endedIso,
				};
				this.stateDb.upsertTaskRun(updated);
				converged.push(updated);
			}
		}
		return converged;
	}

	private flushActiveSegment(run: TaskRunRecord, nowMs: number): void {
		const segStart = this.activeSegmentStartMs.get(run.runId);
		if (segStart !== null && segStart !== undefined) {
			const elapsed = Math.max(0, nowMs - segStart);
			run.budgetUsage.activeDurationMs += elapsed;
			run.budgetUsage.durationMs = run.budgetUsage.activeDurationMs;
		}
	}

	private requireRun(runId: string): TaskRunRecord {
		const run = this.runs.get(runId) ?? this.loadRunFromDb(runId);
		if (!run) {
			throw new TaskRunTransitionError(`找不到任务运行记录 runId="${runId}"。`);
		}
		return run;
	}

	private loadRunFromDb(runId: string): TaskRunRecord | undefined {
		if (!this.stateDb) return undefined;
		const row = this.stateDb.getTaskRun(runId);
		if (!row) return undefined;
		const rec: TaskRunRecord = {
			runId: row.runId,
			sessionId: row.sessionId,
			parentRunId: row.parentRunId,
			activeTaskId: row.activeTaskId,
			goal: "(持久化运行记录)",
			status: row.status as TaskRunStatus,
			endReason: (row.endReason as TaskRunEndReason | null) ?? undefined,
			terminationReason: row.endReason ?? undefined,
			ownerPid: row.ownerPid,
			ownerStartedAt: row.ownerStartedAt,
			tainted: row.tainted,
			taintedSources: [],
			requestHumanInputCalled: false,
			startedAt: row.createdAt,
			endedAt: row.endedAt ?? undefined,
			updatedAt: row.endedAt ?? row.createdAt,
			budgetUsage: {
				iterations: row.iterations,
				turns: row.iterations,
				toolCalls: 0,
				activeDurationMs: row.activeDurationMs,
				durationMs: row.activeDurationMs,
				tokensUsed: row.tokensUsed,
				costCny: row.costCny,
				estimatedCostUsd: row.costCny,
			},
			checkpointJson: row.checkpointJson,
		};
		this.runs.set(runId, rec);
		return rec;
	}

	private persistAndEmit(run: TaskRunRecord): void {
		if (this.stateDb) {
			this.stateDb.upsertTaskRun({
				runId: run.runId,
				sessionId: run.sessionId,
				parentRunId: run.parentRunId,
				activeTaskId: run.activeTaskId,
				status: run.status,
				endReason: run.endReason ?? null,
				ownerPid: run.ownerPid,
				ownerStartedAt: run.ownerStartedAt,
				iterations: run.budgetUsage.iterations,
				activeDurationMs: run.budgetUsage.activeDurationMs,
				tokensUsed: run.budgetUsage.tokensUsed,
				costCny: run.budgetUsage.costCny,
				tainted: run.tainted,
				checkpointJson: run.checkpointJson ?? null,
				createdAt: run.startedAt,
				endedAt: run.endedAt ?? null,
			});
		}
		for (const listener of this.listeners) {
			listener(run);
		}
	}
}

export interface AttachTaskRunOptions {
	stateDb?: StateDatabase;
	getTodos?: () => readonly TodoItem[];
	getBudgetLimits?: () => TaskRunBudgetLimits;
	estimateTurnCostCny?: (msg: AssistantMessage) => { tokens: number; costCny: number };
	onForegroundStreamChange?: (streaming: boolean) => void;
}

/** Attach streamlined TaskRun lifecycle & 1A single-run budget enforcement onto pi's ExtensionAPI. */
export function attachTaskRunModule(pi: ExtensionAPI, options: AttachTaskRunOptions = {}): TaskRunManager {
	const manager = new TaskRunManager({
		stateDb: options.stateDb,
		getBudgetLimits: options.getBudgetLimits,
	});

	pi.on("session_start", () => {
		manager.reconcileOrphanRuns();
		manager.setActiveRun(undefined);
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (event.messageType !== "user") return;
		const existing = manager.getActiveRun();
		// steer / followUp during an active run reuse the SAME runId without resetting budget!
		if (existing && !isTerminalTaskRunStatus(existing.status)) {
			if (existing.status === "waiting_for_approval") {
				manager.resumeFromApprovalWait(existing.runId);
			}
			return;
		}
		options.onForegroundStreamChange?.(true);
		manager.createRun(ctx.sessionManager.getSessionId(), event.prompt, {
			todos: options.getTodos?.(),
		});
	});

	pi.on("turn_end", (event, ctx) => {
		const active = manager.getActiveRun();
		if (!active || isTerminalTaskRunStatus(active.status)) return;
		if (event.message && event.message.role === "assistant") {
			const assistant = event.message as AssistantMessage;
			const usageInfo = options.estimateTurnCostCny
				? options.estimateTurnCostCny(assistant)
				: {
						tokens:
							(assistant.usage?.input ?? 0) +
							(assistant.usage?.output ?? 0) +
							(assistant.usage?.cacheRead ?? 0),
						costCny: assistant.usage?.cost?.total ?? 0,
					};
			const updated = manager.recordBudgetDelta(active.runId, {
				iterations: 1,
				tokensUsed: usageInfo.tokens,
				costCny: usageInfo.costCny,
			});
			if (updated.status === "budget_exceeded") {
				ctx.abort();
				if (ctx.hasUI) {
					ctx.ui.notify(
						`单次运行预算已触顶（${updated.endReason}），已自动暂停当前任务。可发送消息继续续跑。`,
						"warning",
					);
				}
			}
		}
	});

	pi.on("tool_result", (event) => {
		const active = manager.getActiveRun();
		if (!active || isTerminalTaskRunStatus(active.status)) return;
		if (event.toolName === "request_human_input") {
			manager.markHumanInputRequested(active.runId);
		}
		manager.recordBudgetDelta(active.runId, { toolCalls: 1 });
	});

	pi.on("agent_end", (event) => {
		options.onForegroundStreamChange?.(false);
		const active = manager.getActiveRun();
		if (!active || isTerminalTaskRunStatus(active.status)) return;

		const lastMsg = event.messages[event.messages.length - 1];
		if (lastMsg && lastMsg.role === "assistant") {
			const assistant = lastMsg as AssistantMessage;
			if (assistant.stopReason === "error") {
				manager.transition(active.runId, "failed", {
					endReason: "model_error",
					reason: assistant.errorMessage ?? "主模型调用异常终止",
				});
				return;
			}
			if (assistant.stopReason === "aborted") {
				const breach = manager.checkBudgetBreach(active);
				if (breach) {
					manager.transition(active.runId, "budget_exceeded", {
						endReason: breach,
						reason: `预算触顶中止：${breach}`,
					});
				} else {
					manager.transition(active.runId, "cancelled", {
						endReason: "user_aborted",
						reason: "任务被用户中止",
					});
				}
				return;
			}
		}

		const todos = options.getTodos?.() ?? [];
		const outcome = evaluateRunCompletionOutcome({
			todos,
			activeTaskId: active.activeTaskId,
			requestHumanInputCalled: active.requestHumanInputCalled,
		});
		manager.transition(active.runId, outcome.status, {
			endReason: outcome.endReason,
			todos,
		});
	});

	return manager;
}
