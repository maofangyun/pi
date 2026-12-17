// Cross-session daily/monthly cost ledger, long-term budget guardrails, and /cost command (PA-EVAL-02).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BudgetConfig } from "../config.ts";
import type { AssistantRuntime } from "../extension.ts";
import { withFileLockSync } from "../runtime/file-lock.ts";
import { CURRENT_SCHEMA_VERSIONS, checkSchemaVersion } from "../runtime/schema-version.ts";

export type CostChannel = "main_model" | "auxiliary" | "vision" | "judge" | "search";

export interface CostLedgerEntry {
	timestamp: string;
	date: string;
	month: string;
	sessionId: string;
	runId?: string;
	model: string;
	channel: CostChannel;
	costUsd: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
}

interface CostLedgerFile {
	schema_version: number;
	entries: CostLedgerEntry[];
}

export interface CostSummaryBreakdown {
	totalCostUsd: number;
	entriesCount: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	byModel: Record<string, number>;
	byChannel: Record<string, number>;
}

export interface LongTermBudgetStatus {
	allowed: boolean;
	todayUsd: number;
	monthUsd: number;
	dailyLimitUsd?: number;
	monthlyLimitUsd?: number;
	warnings: string[];
	blockedReason?: string;
}

/** Persistent cross-session cost ledger stored at evidence/traces/cost-ledger.json under cross-process file lock. */
export class CostBudgetLedger {
	private readonly filePath: string;

	constructor(tracesDir: string) {
		this.filePath = join(tracesDir, "cost-ledger.json");
	}

	/** Path to the cost-ledger.json file. */
	getFilePath(): string {
		return this.filePath;
	}

	/** Record one cost entry atomically under a cross-process file lock (PA-NFR-02). */
	recordSpend(input: {
		timestamp?: string;
		sessionId: string;
		runId?: string;
		model: string;
		channel: CostChannel;
		costUsd: number;
		inputTokens?: number;
		outputTokens?: number;
		cacheReadTokens?: number;
	}): CostLedgerEntry {
		const ts = input.timestamp ?? new Date().toISOString();
		const date = ts.slice(0, 10);
		const month = ts.slice(0, 7);
		const entry: CostLedgerEntry = {
			timestamp: ts,
			date,
			month,
			sessionId: input.sessionId,
			runId: input.runId,
			model: input.model,
			channel: input.channel,
			costUsd: Math.max(0, roundUsd(input.costUsd)),
			inputTokens: Math.max(0, input.inputTokens ?? 0),
			outputTokens: Math.max(0, input.outputTokens ?? 0),
			cacheReadTokens: Math.max(0, input.cacheReadTokens ?? 0),
		};

		withFileLockSync(this.filePath, () => {
			const payload = this.readFileUnsafe();
			payload.entries.push(entry);
			mkdirSync(dirname(this.filePath), { recursive: true });
			writeFileSync(this.filePath, JSON.stringify(payload, null, 2), "utf8");
		});

		return entry;
	}

	/** Load all recorded spend entries across sessions. */
	loadAll(): CostLedgerEntry[] {
		return this.readFileUnsafe().entries;
	}

	/** Summarize spend for today, current month, or a specific runId. */
	summarize(scope: "today" | "month" | "run", options: { now?: Date; runId?: string } = {}): CostSummaryBreakdown {
		const nowIso = (options.now ?? new Date()).toISOString();
		const today = nowIso.slice(0, 10);
		const month = nowIso.slice(0, 7);
		const all = this.loadAll();

		const filtered = all.filter((e) => {
			if (scope === "today") return e.date === today;
			if (scope === "month") return e.month === month;
			return options.runId ? e.runId === options.runId : false;
		});

		let totalCostUsd = 0;
		let inputTokens = 0;
		let outputTokens = 0;
		let cacheReadTokens = 0;
		const byModel: Record<string, number> = {};
		const byChannel: Record<string, number> = {};

		for (const e of filtered) {
			totalCostUsd += e.costUsd;
			inputTokens += e.inputTokens;
			outputTokens += e.outputTokens;
			cacheReadTokens += e.cacheReadTokens;
			byModel[e.model] = roundUsd((byModel[e.model] ?? 0) + e.costUsd);
			byChannel[e.channel] = roundUsd((byChannel[e.channel] ?? 0) + e.costUsd);
		}

		return {
			totalCostUsd: roundUsd(totalCostUsd),
			entriesCount: filtered.length,
			inputTokens,
			outputTokens,
			cacheReadTokens,
			byModel,
			byChannel,
		};
	}

	/** Evaluate daily and monthly spend limits and warn threshold ratio (PA-EVAL-02). */
	checkBudget(
		budget: Pick<BudgetConfig, "dailyLimitUsd" | "monthlyLimitUsd" | "budgetWarnRatio">,
		now = new Date(),
	): LongTermBudgetStatus {
		const todayUsd = this.summarize("today", { now }).totalCostUsd;
		const monthUsd = this.summarize("month", { now }).totalCostUsd;
		const warnRatio = budget.budgetWarnRatio ?? 0.8;
		const warnings: string[] = [];
		const blockedReasons: string[] = [];

		if (typeof budget.dailyLimitUsd === "number" && budget.dailyLimitUsd > 0) {
			if (todayUsd >= budget.dailyLimitUsd) {
				blockedReasons.push(
					`今日累计费用 $${todayUsd.toFixed(4)} 已达到日预算上限 $${budget.dailyLimitUsd.toFixed(2)}`,
				);
			} else if (todayUsd >= budget.dailyLimitUsd * warnRatio) {
				warnings.push(
					`今日费用已达日预算的 ${((todayUsd / budget.dailyLimitUsd) * 100).toFixed(0)}%（$${todayUsd.toFixed(4)} / $${budget.dailyLimitUsd.toFixed(2)}）`,
				);
			}
		}

		if (typeof budget.monthlyLimitUsd === "number" && budget.monthlyLimitUsd > 0) {
			if (monthUsd >= budget.monthlyLimitUsd) {
				blockedReasons.push(
					`本月累计费用 $${monthUsd.toFixed(4)} 已达到月预算上限 $${budget.monthlyLimitUsd.toFixed(2)}`,
				);
			} else if (monthUsd >= budget.monthlyLimitUsd * warnRatio) {
				warnings.push(
					`本月费用已达月预算的 ${((monthUsd / budget.monthlyLimitUsd) * 100).toFixed(0)}%（$${monthUsd.toFixed(4)} / $${budget.monthlyLimitUsd.toFixed(2)}）`,
				);
			}
		}

		return {
			allowed: blockedReasons.length === 0,
			todayUsd,
			monthUsd,
			dailyLimitUsd: budget.dailyLimitUsd,
			monthlyLimitUsd: budget.monthlyLimitUsd,
			warnings,
			blockedReason: blockedReasons.length > 0 ? blockedReasons.join("；") : undefined,
		};
	}

	private readFileUnsafe(): CostLedgerFile {
		if (!existsSync(this.filePath)) {
			return { schema_version: CURRENT_SCHEMA_VERSIONS.cost_ledger, entries: [] };
		}
		const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<CostLedgerFile>;
		checkSchemaVersion("cost_ledger", parsed.schema_version);
		return {
			schema_version: CURRENT_SCHEMA_VERSIONS.cost_ledger,
			entries: Array.isArray(parsed.entries) ? parsed.entries : [],
		};
	}
}

/** Format a concise Chinese cost report for /cost output. */
export function formatCostReport(
	scopeLabel: string,
	summary: CostSummaryBreakdown,
	budgetStatus?: LongTermBudgetStatus,
): string {
	const lines = [
		`费用账本统计 (${scopeLabel})`,
		`- 累计费用：$${summary.totalCostUsd.toFixed(4)}（共 ${summary.entriesCount} 条记录）`,
		`- Token：input=${summary.inputTokens}, cacheRead=${summary.cacheReadTokens}, output=${summary.outputTokens}`,
	];

	const models = Object.entries(summary.byModel);
	if (models.length > 0) {
		lines.push(`- 按模型拆分：${models.map(([m, c]) => `${m}=$${c.toFixed(4)}`).join(", ")}`);
	}
	const channels = Object.entries(summary.byChannel);
	if (channels.length > 0) {
		lines.push(`- 按通道拆分：${channels.map(([ch, c]) => `${ch}=$${c.toFixed(4)}`).join(", ")}`);
	}

	if (budgetStatus) {
		const dailyDesc =
			budgetStatus.dailyLimitUsd !== undefined
				? `$${budgetStatus.todayUsd.toFixed(4)} / $${budgetStatus.dailyLimitUsd.toFixed(2)}`
				: `$${budgetStatus.todayUsd.toFixed(4)} (未设上限)`;
		const monthDesc =
			budgetStatus.monthlyLimitUsd !== undefined
				? `$${budgetStatus.monthUsd.toFixed(4)} / $${budgetStatus.monthlyLimitUsd.toFixed(2)}`
				: `$${budgetStatus.monthUsd.toFixed(4)} (未设上限)`;
		lines.push(`- 预算水位：今日 ${dailyDesc} | 本月 ${monthDesc}`);
		if (budgetStatus.blockedReason) {
			lines.push(`- [超限拦截] ${budgetStatus.blockedReason}`);
		} else if (budgetStatus.warnings.length > 0) {
			lines.push(`- [预警] ${budgetStatus.warnings.join("；")}`);
		}
	}

	return lines.join("\n");
}

/** Register the /cost [today|month|run <runId>] command onto pi's ExtensionAPI. */
export function attachCostCommand(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	ledger?: CostBudgetLedger,
): CostBudgetLedger {
	const costLedger = ledger ?? new CostBudgetLedger(runtime.workspace.tracesDir);

	pi.registerCommand("cost", {
		description: "查看跨会话日/月费用与按模型/通道拆分：/cost [today | month | run <runId>]",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "today").toLowerCase();
			const budgetStatus = costLedger.checkBudget(runtime.config.budgets);

			if (sub === "run") {
				const runId = parts[1];
				if (!runId) {
					notifyOrLog(ctx, "用法：/cost run <runId>", "warning");
					return;
				}
				const summary = costLedger.summarize("run", { runId });
				notifyOrLog(ctx, formatCostReport(`runId=${runId}`, summary, budgetStatus), "info");
				return;
			}

			if (sub === "month") {
				const summary = costLedger.summarize("month");
				notifyOrLog(
					ctx,
					formatCostReport("本月", summary, budgetStatus),
					budgetStatus.allowed ? "info" : "warning",
				);
				return;
			}

			const summary = costLedger.summarize("today");
			notifyOrLog(ctx, formatCostReport("今日", summary, budgetStatus), budgetStatus.allowed ? "info" : "warning");
		},
	});

	return costLedger;
}

function roundUsd(value: number): number {
	return Math.round(value * 1_000_000) / 1_000_000;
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
