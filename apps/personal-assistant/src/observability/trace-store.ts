// Local observability ledger (evidence/traces/YYYY-MM.jsonl): token/cache hit rate, TTFT,
// estimated cost, tool & RAG metrics, Sidecar blocks, Skill/experience activation tracking, and budget guardrails.

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CostBudgetLedger } from "../commands/cost.ts";
import { DEFAULT_BUDGET_CONFIG, type ModelSamplingConfig } from "../config.ts";
import type { TodoItem } from "../context/todo.ts";
import type { AssistantRuntime } from "../extension.ts";
import { appendJsonlAtomic } from "../runtime/file-lock.ts";
import type { ModelRouter } from "../runtime/model-router.ts";
import { CURRENT_SCHEMA_VERSIONS } from "../runtime/schema-version.ts";
import { isTerminalTaskRunStatus, type TaskRunManager } from "../runtime/task-run.ts";
import type { HitlAuditRecord, HitlAuditStore } from "../tools/hitl.ts";

export interface TraceToolCallStat {
	name: string;
	ok: boolean;
}

export interface TraceRagQueryStat {
	tool: "search_knowledge" | "search_memory" | "memory_search";
	query: string;
	hitCount: number;
	mode?: string;
}

export interface TraceTurnRecord {
	schema_version?: number;
	id: string;
	timestamp: string;
	sessionId: string;
	runId?: string;
	turnIndex: number;
	provider: string;
	model: string;
	thinking?: string;
	sampling?: ModelSamplingConfig;
	inputTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	cacheReadTokens: number;
	cacheHitRate: number;
	ttftMs?: number;
	durationMs: number;
	estimatedCostUsd: number;
	toolCalls: TraceToolCallStat[];
	ragQueries: TraceRagQueryStat[];
	sidecarBlocks: number;
	activatedArtifacts: string[];
	approvalIds?: string[];
	cacheRebuildReason?: "tool_activation" | "thinking_toggle" | "compaction";
	tainted?: boolean;
	taintSources?: string[];
}

export interface TraceSummary {
	turns: number;
	inputTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	cacheReadTokens: number;
	cacheHitRate: number;
	cacheHitRateExcludingToolActivation: number;
	toolActivationTurns: number;
	taintedTurns: number;
	taintedTurnRatio: number;
	taintSourceCounts: Record<string, number>;
	avgTtftMs: number | null;
	totalDurationMs: number;
	estimatedCostUsd: number;
	totalToolCalls: number;
	toolSuccessRate: number;
	ragQueryCount: number;
	sidecarBlocks: number;
	artifactActivationCounts: Record<string, number>;
}

export interface TraceBudgetConfig {
	maxTurnsPerTask: number;
	maxDurationMs: number;
	maxToolCallsPerTask: number;
	costWarnThresholdUsd: number;
}

export interface AttachTraceOptions {
	budget?: Partial<TraceBudgetConfig>;
	taskRunManager?: TaskRunManager;
	hitlStore?: HitlAuditStore;
	costLedger?: CostBudgetLedger;
	modelRouter?: ModelRouter;
	getTodos?: () => readonly TodoItem[];
	getTaintState?: () => { tainted: boolean; sources: string[] };
	consumeCacheRebuildReason?: () => "tool_activation" | "thinking_toggle" | "compaction" | undefined;
}

const DEFAULT_BUDGET: TraceBudgetConfig = {
	maxTurnsPerTask: DEFAULT_BUDGET_CONFIG.maxTurnsPerTask,
	maxDurationMs: DEFAULT_BUDGET_CONFIG.maxDurationMs,
	maxToolCallsPerTask: DEFAULT_BUDGET_CONFIG.maxToolCallsPerTask,
	costWarnThresholdUsd: DEFAULT_BUDGET_CONFIG.costWarnThresholdUsd,
};

/** Compute Prompt Cache hit rate safely as cacheRead / (input + cacheRead). */
export function computeCacheHitRate(inputTokens: number, cacheReadTokens: number): number {
	const denom = inputTokens + cacheReadTokens;
	if (denom <= 0) return 0;
	return Math.round((cacheReadTokens / denom) * 10_000) / 10_000;
}

/** Detect whether a read/tool path activates a Skill SKILL.md or knowledge/experience/*.md document. */
export function detectActivatedArtifact(toolName: string, input: Record<string, unknown>): string | undefined {
	if (toolName !== "read") return undefined;
	const rawPath = typeof input.path === "string" ? input.path : undefined;
	if (!rawPath) return undefined;
	const normalized = rawPath.replace(/\\/g, "/");
	if (/(?:^|\/)skills\/[^/]+\/SKILL\.md$/i.test(normalized)) {
		return normalized;
	}
	if (/(?:^|\/)knowledge\/experience\/[^/]+\.md$/i.test(normalized)) {
		return normalized;
	}
	return undefined;
}

/** Append-only monthly JSONL Trace ledger stored under evidence/traces/YYYY-MM.jsonl. */
export class TraceStore {
	private readonly tracesDir: string;
	private seq = 0;

	constructor(tracesDir: string) {
		this.tracesDir = tracesDir;
	}

	/** Append a completed turn trace record to its monthly JSONL file (PA-NFR-02). */
	append(record: Omit<TraceTurnRecord, "id"> & { id?: string }): TraceTurnRecord {
		mkdirSync(this.tracesDir, { recursive: true });
		this.seq += 1;
		const full: TraceTurnRecord = {
			schema_version: record.schema_version ?? CURRENT_SCHEMA_VERSIONS.trace,
			...record,
			id: record.id ?? `tr-${Date.now()}-${this.seq}`,
		};
		const month = full.timestamp.slice(0, 7) || new Date().toISOString().slice(0, 7);
		appendJsonlAtomic(join(this.tracesDir, `${month}.jsonl`), full);
		return full;
	}

	/** Load all recorded trace turns chronologically across all monthly files. */
	loadAll(): TraceTurnRecord[] {
		if (!existsSync(this.tracesDir)) return [];
		const files = readdirSync(this.tracesDir)
			.filter((f) => f.endsWith(".jsonl"))
			.sort((a, b) => a.localeCompare(b));
		const out: TraceTurnRecord[] = [];
		for (const file of files) {
			const lines = readFileSync(join(this.tracesDir, file), "utf8").split(/\r?\n/);
			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				try {
					out.push(JSON.parse(trimmed) as TraceTurnRecord);
				} catch {
					// Ignore malformed trace line.
				}
			}
		}
		return out;
	}

	/** Query all turn trace records bound to a specific TaskRun runId. */
	findByRunId(runId: string): TraceTurnRecord[] {
		return this.loadAll().filter((rec) => rec.runId === runId);
	}

	/** Aggregate metrics across all turns or a single sessionId. */
	summarize(sessionId?: string): TraceSummary {
		const records = sessionId ? this.loadAll().filter((r) => r.sessionId === sessionId) : this.loadAll();
		return summarizeTraceRecords(records);
	}
}

/** Pure aggregation helper computing cache hit rate, cost, tool reliability, and artifact activations. */
export function summarizeTraceRecords(records: readonly TraceTurnRecord[]): TraceSummary {
	let inputTokens = 0;
	let outputTokens = 0;
	let reasoningTokens = 0;
	let cacheReadTokens = 0;
	let stableInputTokens = 0;
	let stableCacheReadTokens = 0;
	let toolActivationTurns = 0;
	let taintedTurns = 0;
	const taintSourceCounts: Record<string, number> = {};
	let totalDurationMs = 0;
	let estimatedCostUsd = 0;
	let totalToolCalls = 0;
	let okToolCalls = 0;
	let ragQueryCount = 0;
	let sidecarBlocks = 0;
	const ttfts: number[] = [];
	const artifactActivationCounts: Record<string, number> = {};

	for (const rec of records) {
		inputTokens += rec.inputTokens;
		outputTokens += rec.outputTokens;
		reasoningTokens += rec.reasoningTokens;
		cacheReadTokens += rec.cacheReadTokens;
		if (rec.cacheRebuildReason === "tool_activation") {
			toolActivationTurns += 1;
		} else {
			stableInputTokens += rec.inputTokens;
			stableCacheReadTokens += rec.cacheReadTokens;
		}
		if (rec.tainted) {
			taintedTurns += 1;
			for (const src of rec.taintSources ?? []) {
				taintSourceCounts[src] = (taintSourceCounts[src] ?? 0) + 1;
			}
		}
		totalDurationMs += rec.durationMs;
		estimatedCostUsd += rec.estimatedCostUsd;
		if (typeof rec.ttftMs === "number") ttfts.push(rec.ttftMs);
		for (const tc of rec.toolCalls) {
			totalToolCalls += 1;
			if (tc.ok) okToolCalls += 1;
		}
		ragQueryCount += rec.ragQueries.length;
		sidecarBlocks += rec.sidecarBlocks;
		for (const art of rec.activatedArtifacts) {
			artifactActivationCounts[art] = (artifactActivationCounts[art] ?? 0) + 1;
		}
	}

	const avgTtftMs = ttfts.length > 0 ? Math.round(ttfts.reduce((sum, v) => sum + v, 0) / ttfts.length) : null;

	return {
		turns: records.length,
		inputTokens,
		outputTokens,
		reasoningTokens,
		cacheReadTokens,
		cacheHitRate: computeCacheHitRate(inputTokens, cacheReadTokens),
		cacheHitRateExcludingToolActivation: computeCacheHitRate(stableInputTokens, stableCacheReadTokens),
		toolActivationTurns,
		taintedTurns,
		taintedTurnRatio: records.length > 0 ? Math.round((taintedTurns / records.length) * 10_000) / 10_000 : 0,
		taintSourceCounts,
		avgTtftMs,
		totalDurationMs,
		estimatedCostUsd: Math.round(estimatedCostUsd * 1_000_000) / 1_000_000,
		totalToolCalls,
		toolSuccessRate: totalToolCalls > 0 ? Math.round((okToolCalls / totalToolCalls) * 10_000) / 10_000 : 1,
		ragQueryCount,
		sidecarBlocks,
		artifactActivationCounts,
	};
}

/** Format a concise Trace summary for /trace command output. */
export function formatTraceSummary(summary: TraceSummary, scopeLabel: string): string {
	const cachePct = `${(summary.cacheHitRate * 100).toFixed(1)}%`;
	const stableCachePct = `${(summary.cacheHitRateExcludingToolActivation * 100).toFixed(1)}%`;
	const taintedPct = `${(summary.taintedTurnRatio * 100).toFixed(1)}%`;
	const toolPct = `${(summary.toolSuccessRate * 100).toFixed(1)}%`;
	const lines = [
		`Trace 统计 (${scopeLabel})`,
		`- 轮次: ${summary.turns} | 总耗时: ${summary.totalDurationMs}ms | 平均 TTFT: ${summary.avgTtftMs !== null ? `${summary.avgTtftMs}ms` : "N/A"}`,
		`- Token: input=${summary.inputTokens}, cacheRead=${summary.cacheReadTokens} (Prompt Cache 命中率 ${cachePct}，排除 tool_activation=${stableCachePct}, 激活轮=${summary.toolActivationTurns}), output=${summary.outputTokens}, reasoning=${summary.reasoningTokens}`,
		`- 污染态势: tainted 轮次=${summary.taintedTurns}/${summary.turns} (${taintedPct})${
			Object.keys(summary.taintSourceCounts).length > 0
				? ` [${Object.entries(summary.taintSourceCounts)
						.map(([k, v]) => `${k}:${v}`)
						.join(", ")}]`
				: ""
		}`,
		`- 估算费用: $${summary.estimatedCostUsd.toFixed(4)}`,
		`- 工具调用: ${summary.totalToolCalls} 次 (成功率 ${toolPct}) | RAG 检索: ${summary.ragQueryCount} 次 | Sidecar 拦截: ${summary.sidecarBlocks} 次`,
	];

	const activated = Object.entries(summary.artifactActivationCounts);
	if (activated.length > 0) {
		lines.push(`- 产物激活统计: ${activated.map(([path, cnt]) => `${path}(${cnt})`).join(", ")}`);
	}
	return lines.join("\n");
}

/** Format the reconstructed execution & approval audit chain for a single runId (/trace run <runId>). */
export function formatRunTraceChain(
	runId: string,
	turns: readonly TraceTurnRecord[],
	approvals: readonly HitlAuditRecord[],
): string {
	const summary = summarizeTraceRecords(turns);
	const lines = [formatTraceSummary(summary, `runId=${runId}`), `- 审批与安全审计记录 (${approvals.length} 条):`];
	if (approvals.length === 0) {
		lines.push("  (无人工审批记录)");
	} else {
		for (const a of approvals) {
			const verdict = a.approved === true ? "APPROVED" : a.approved === false ? "REJECTED" : "INPUT";
			lines.push(
				`  * ${a.id} [${verdict} | policy=${a.policyVersion ?? "n/a"} | tool=${a.tool ?? "n/a"}] ${a.actionSummary}${a.reason ? ` (${a.reason})` : ""}`,
			);
		}
	}
	return lines.join("\n");
}

/** Attach local Trace recording, budget guardrails (with budget_exceeded halt), TUI footer stats, and /trace command. */
export function attachTraceModule(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	options: AttachTraceOptions = {},
): TraceStore {
	const store = new TraceStore(runtime.workspace.tracesDir);
	const budget: TraceBudgetConfig = {
		maxTurnsPerTask:
			options.budget?.maxTurnsPerTask ?? runtime.config.budgets.maxTurnsPerTask ?? DEFAULT_BUDGET.maxTurnsPerTask,
		maxDurationMs:
			options.budget?.maxDurationMs ?? runtime.config.budgets.maxDurationMs ?? DEFAULT_BUDGET.maxDurationMs,
		maxToolCallsPerTask:
			options.budget?.maxToolCallsPerTask ??
			runtime.config.budgets.maxToolCallsPerTask ??
			DEFAULT_BUDGET.maxToolCallsPerTask,
		costWarnThresholdUsd:
			options.budget?.costWarnThresholdUsd ??
			runtime.config.budgets.costWarnThresholdUsd ??
			DEFAULT_BUDGET.costWarnThresholdUsd,
	};

	let requestStartedAt = 0;
	let taskStartedAt = 0;
	let firstStreamTokenAt: number | undefined;
	let turnToolCalls: TraceToolCallStat[] = [];
	let turnRagQueries: TraceRagQueryStat[] = [];
	let turnSidecarBlocks = 0;
	let turnActivatedArtifacts: string[] = [];
	let taskTurnCount = 0;
	let taskToolCallCount = 0;
	let sessionCostUsd = 0;
	let costWarned = false;

	const resetTurnBuffers = () => {
		requestStartedAt = 0;
		firstStreamTokenAt = undefined;
		turnToolCalls = [];
		turnRagQueries = [];
		turnSidecarBlocks = 0;
		turnActivatedArtifacts = [];
	};

	pi.on("session_start", () => {
		resetTurnBuffers();
		taskTurnCount = 0;
		taskToolCallCount = 0;
		taskStartedAt = 0;
		sessionCostUsd = 0;
		costWarned = false;
	});

	pi.on("before_agent_start", (_event, ctx) => {
		if (!options.costLedger) return undefined;
		const status = options.costLedger.checkBudget(runtime.config.budgets);
		if (!status.allowed) {
			const msg = `长期预算护栏拦截 (PA-EVAL-02)：${status.blockedReason ?? "日/月费用已达上限"}。已拒绝启动新任务。`;
			const activeRun = options.taskRunManager?.getActiveRun();
			if (activeRun && !isTerminalTaskRunStatus(activeRun.status)) {
				options.taskRunManager?.transition(activeRun.runId, "budget_exceeded", { reason: msg });
			}
			if (typeof ctx.abort === "function") {
				ctx.abort();
			}
			if (ctx.hasUI) {
				ctx.ui.notify(msg, "warning");
			}
		} else if (status.warnings.length > 0 && ctx.hasUI) {
			ctx.ui.notify(`[费用预警] ${status.warnings.join("；")}`, "warning");
		}
		return undefined;
	});

	pi.on("agent_start", () => {
		taskTurnCount = 0;
		taskToolCallCount = 0;
		taskStartedAt = Date.now();
	});

	pi.on("before_provider_request", () => {
		requestStartedAt = performance.now();
		firstStreamTokenAt = undefined;
	});

	pi.on("provider_stream_event", () => {
		if (requestStartedAt > 0 && firstStreamTokenAt === undefined) {
			firstStreamTokenAt = performance.now();
		}
	});

	pi.on("tool_result", (event) => {
		turnToolCalls.push({ name: event.toolName, ok: !event.isError });

		const artifact = detectActivatedArtifact(event.toolName, event.input);
		if (artifact && !turnActivatedArtifacts.includes(artifact)) {
			turnActivatedArtifacts.push(artifact);
		}

		if (
			event.toolName === "search_knowledge" ||
			event.toolName === "search_memory" ||
			event.toolName === "memory_search"
		) {
			const query = typeof event.input.query === "string" ? event.input.query : "";
			const details =
				typeof event.details === "object" && event.details !== null
					? (event.details as { hits?: unknown[]; mode?: string })
					: undefined;
			turnRagQueries.push({
				tool: event.toolName,
				query,
				hitCount: Array.isArray(details?.hits) ? details.hits.length : 0,
				mode: details?.mode,
			});
		}

		if (event.isError) {
			const text = event.content
				.filter((b): b is { type: "text"; text: string } => b.type === "text")
				.map((b) => b.text)
				.join(" ");
			if (text.includes("Sidecar") || text.includes("层 3/4")) {
				turnSidecarBlocks += 1;
			}
		}
	});

	pi.on("turn_end", (event, ctx) => {
		taskTurnCount += 1;
		const assistant = event.message.role === "assistant" ? (event.message as AssistantMessage) : undefined;
		const usage: Usage | undefined = assistant?.usage;

		const inputTokens = usage?.input ?? 0;
		const outputTokens = usage?.output ?? 0;
		const cacheReadTokens = usage?.cacheRead ?? 0;
		const reasoningTokens = estimateReasoningTokens(assistant);
		const modelName = assistant?.model ?? runtime.config.models.main.model;
		const rawCostUsd = usage?.cost?.total ?? 0;
		const estimatedCostUsd =
			rawCostUsd > 0
				? rawCostUsd
				: options.modelRouter
					? options.modelRouter.estimateCostUsd(modelName, {
							inputTokens,
							outputTokens,
							cacheReadTokens,
						})
					: 0;
		const durationMs = requestStartedAt > 0 ? Math.round(performance.now() - requestStartedAt) : 0;
		const ttftMs =
			requestStartedAt > 0 && firstStreamTokenAt !== undefined
				? Math.round(firstStreamTokenAt - requestStartedAt)
				: undefined;

		const sessionId = ctx.sessionManager.getSessionId();
		const activeRun = options.taskRunManager?.getActiveRun();
		const runId = activeRun?.runId;
		taskToolCallCount += turnToolCalls.length;
		const runApprovals =
			runId && options.hitlStore ? options.hitlStore.findByRunId(runId).map((a) => a.id) : undefined;

		const activeParams = options.modelRouter?.getActiveParams();
		const taint = options.getTaintState?.();
		const cacheRebuildReason = options.consumeCacheRebuildReason?.();
		store.append({
			timestamp: new Date().toISOString(),
			sessionId,
			runId,
			turnIndex: event.turnIndex,
			provider: assistant?.provider ?? runtime.config.models.main.provider,
			model: modelName,
			thinking: activeParams?.thinking ?? runtime.config.models.main.thinking,
			sampling:
				activeParams && (activeParams.temperature !== undefined || activeParams.topP !== undefined)
					? { temperature: activeParams.temperature, topP: activeParams.topP }
					: runtime.config.models.sampling,
			inputTokens,
			outputTokens,
			reasoningTokens,
			cacheReadTokens,
			cacheHitRate: computeCacheHitRate(inputTokens, cacheReadTokens),
			ttftMs,
			durationMs,
			estimatedCostUsd,
			toolCalls: turnToolCalls,
			ragQueries: turnRagQueries,
			sidecarBlocks: turnSidecarBlocks,
			activatedArtifacts: turnActivatedArtifacts,
			approvalIds: runApprovals && runApprovals.length > 0 ? runApprovals : undefined,
			...(cacheRebuildReason ? { cacheRebuildReason } : {}),
			...(taint
				? { tainted: taint.tainted, ...(taint.sources.length > 0 ? { taintSources: taint.sources } : {}) }
				: {}),
		});

		if (options.costLedger) {
			options.costLedger.recordSpend({
				sessionId,
				runId,
				model: modelName,
				channel: "main_model",
				costUsd: estimatedCostUsd,
				inputTokens,
				outputTokens,
				cacheReadTokens,
			});
		}

		if (activeRun && !isTerminalTaskRunStatus(activeRun.status)) {
			options.taskRunManager?.recordBudgetDelta(activeRun.runId, {
				turns: 1,
				durationMs,
				estimatedCostUsd,
			});
		}

		sessionCostUsd += estimatedCostUsd;
		const summary = store.summarize(sessionId);
		const elapsedTaskMs = taskStartedAt > 0 ? Date.now() - taskStartedAt : durationMs;

		const exceededReasons: string[] = [];
		if (taskTurnCount >= budget.maxTurnsPerTask) {
			exceededReasons.push(`轮次达上限 (${taskTurnCount}/${budget.maxTurnsPerTask})`);
		}
		if (taskToolCallCount >= budget.maxToolCallsPerTask) {
			exceededReasons.push(`工具调用达上限 (${taskToolCallCount}/${budget.maxToolCallsPerTask})`);
		}
		if (elapsedTaskMs >= budget.maxDurationMs) {
			exceededReasons.push(`执行时长达上限 (${elapsedTaskMs}ms/${budget.maxDurationMs}ms)`);
		}
		if (options.costLedger) {
			const longTerm = options.costLedger.checkBudget(runtime.config.budgets);
			if (!longTerm.allowed && longTerm.blockedReason) {
				exceededReasons.push(longTerm.blockedReason);
			}
		}

		if (exceededReasons.length > 0 && activeRun && !isTerminalTaskRunStatus(activeRun.status)) {
			const doneTodos = (options.getTodos?.() ?? []).filter((t) => t.status === "completed").map((t) => t.title);
			const stopReason = `预算护栏触发安全停止：${exceededReasons.join("；")}${doneTodos.length > 0 ? `。已完成：${doneTodos.join("、")}` : ""}`;
			options.taskRunManager?.transition(activeRun.runId, "budget_exceeded", { reason: stopReason });
			if (typeof ctx.abort === "function") {
				ctx.abort();
			}
			if (ctx.hasUI) {
				ctx.ui.notify(`[预算护栏停止] ${stopReason}`, "warning");
			}
		} else if (ctx.hasUI) {
			if (taskTurnCount >= budget.maxTurnsPerTask) {
				ctx.ui.notify(
					`[预算护栏提醒] 当前任务已执行 ${taskTurnCount} 轮（阈值 ${budget.maxTurnsPerTask}），请注意检查是否陷入无效循环。`,
					"warning",
				);
			}
		}

		if (ctx.hasUI) {
			ctx.ui.setStatus(
				"assistant-trace",
				`cache ${(summary.cacheHitRate * 100).toFixed(0)}% | $${summary.estimatedCostUsd.toFixed(4)} | turns ${summary.turns}`,
			);
			if (!costWarned && sessionCostUsd >= budget.costWarnThresholdUsd) {
				costWarned = true;
				ctx.ui.notify(
					`[费用护栏提醒] 本会话累计估算费用已达 $${sessionCostUsd.toFixed(4)}（提醒阈值 $${budget.costWarnThresholdUsd.toFixed(2)}）。`,
					"warning",
				);
			}
		}

		resetTurnBuffers();
	});

	pi.registerCommand("trace", {
		description: "查看 Token/Prompt Cache/费用统计或按 runId 还原执行链：/trace [all | run <runId>]",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const mode = parts[0]?.toLowerCase();

			if (mode === "run" && parts[1]) {
				const targetRunId = parts[1];
				const turns = store.findByRunId(targetRunId);
				const approvals = options.hitlStore?.findByRunId(targetRunId) ?? [];
				const text = formatRunTraceChain(targetRunId, turns, approvals);
				if (ctx.hasUI) {
					ctx.ui.notify(text, "info");
				} else {
					console.log(text);
				}
				return;
			}

			const showAll = mode === "all";
			const sessionId = ctx.sessionManager.getSessionId();
			const summary = showAll ? store.summarize() : store.summarize(sessionId);
			const text = formatTraceSummary(summary, showAll ? "全局累计" : `会话 ${sessionId}`);
			if (ctx.hasUI) {
				ctx.ui.notify(text, "info");
			} else {
				console.log(text);
			}
		},
	});

	return store;
}

function estimateReasoningTokens(assistant: AssistantMessage | undefined): number {
	if (!assistant) return 0;
	let chars = 0;
	for (const block of assistant.content) {
		if (block.type === "thinking") {
			chars += block.thinking.length;
		}
	}
	return chars > 0 ? Math.ceil(chars * 0.6) : 0;
}
