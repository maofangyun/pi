// Fixed task-based model router, /thinking switcher, and configurable model catalog/pricing (PA-RUN-05).
// Strictly fixed routing by task kind (main vs auxiliary vs sidecar); zero cross-vendor main-model failover.

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantConfig, AuxiliaryTaskKind, ModelCatalogEntry } from "../config.ts";
import type { AssistantRuntime } from "../extension.ts";

export type ModelTaskKind =
	| "main_decision"
	| "l3_compaction"
	| "session_title"
	| "event_extraction"
	| "l2_semantic_prefix"
	| "sidecar";

export interface ModelRouteDecision {
	task: ModelTaskKind;
	lane: "main" | "auxiliary" | "sidecar";
	provider: string;
	model: string;
	thinking: ThinkingLevel;
	temperature?: number;
	topP?: number;
	catalog: ModelCatalogEntry;
}

export interface TokenCostInput {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
}

const VALID_THINKING_SHORTCUTS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const AUXILIARY_ELIGIBLE_TASKS = new Set<ModelTaskKind>(["session_title", "event_extraction", "l2_semantic_prefix"]);

export const DEFAULT_MODEL_CATALOG: Readonly<Record<string, ModelCatalogEntry>> = {
	"deepseek-v4-pro": {
		contextWindow: 1_000_000,
		maxOutputTokens: 384_000,
		costPerMillion: { input: 1.32, output: 3.96, cacheRead: 0.044 },
	},
	"deepseek-reasoner": {
		contextWindow: 128_000,
		maxOutputTokens: 64_000,
		costPerMillion: { input: 0.55, output: 2.19, cacheRead: 0.14 },
	},
	"deepseek-chat": {
		contextWindow: 128_000,
		maxOutputTokens: 8_192,
		costPerMillion: { input: 0.27, output: 1.1, cacheRead: 0.07 },
	},
	"deepseek-flash": {
		contextWindow: 1_000_000,
		maxOutputTokens: 384_000,
		costPerMillion: { input: 0.3, output: 1.2, cacheRead: 0.006 },
	},
};

/** Fixed per-task model router with runtime thinking/sampling switches that never mutate static prompt prefix. */
export class ModelRouter {
	private readonly config: AssistantConfig;
	private currentThinking: ThinkingLevel;
	private currentTemperature: number | undefined;
	private currentTopP: number | undefined;

	constructor(config: AssistantConfig) {
		this.config = config;
		this.currentThinking = config.models.main.thinking;
		this.currentTemperature = config.models.sampling?.temperature;
		this.currentTopP = config.models.sampling?.topP;
	}

	/** Resolve fixed target model and parameters for a given task type (no automatic failover). */
	route(task: ModelTaskKind): ModelRouteDecision {
		if (task === "sidecar") {
			const model = this.config.ollama.sidecarModel;
			return {
				task,
				lane: "sidecar",
				provider: "ollama",
				model,
				thinking: "off",
				temperature: 0,
				catalog: this.getCatalogEntry(model),
			};
		}

		const aux = this.config.models.auxiliary;
		if (aux && AUXILIARY_ELIGIBLE_TASKS.has(task) && aux.tasks.includes(task as AuxiliaryTaskKind)) {
			return {
				task,
				lane: "auxiliary",
				provider: aux.provider,
				model: aux.model,
				thinking: "off",
				temperature: this.currentTemperature,
				topP: this.currentTopP,
				catalog: this.getCatalogEntry(aux.model),
			};
		}

		// main_decision, l3_compaction, or unconfigured auxiliary always route to the primary model.
		return {
			task,
			lane: "main",
			provider: this.config.models.main.provider,
			model: this.config.models.main.model,
			thinking: this.currentThinking,
			temperature: this.currentTemperature,
			topP: this.currentTopP,
			catalog: this.getCatalogEntry(this.config.models.main.model),
		};
	}

	/** Switch main-model thinking level at runtime without altering static prompt prefix. */
	setThinkingLevel(level: ThinkingLevel): void {
		this.currentThinking = level;
	}

	/** Get active thinking level. */
	getThinkingLevel(): ThinkingLevel {
		return this.currentThinking;
	}

	/** Update optional sampling overrides. */
	setSampling(params: { temperature?: number; topP?: number }): void {
		if (params.temperature !== undefined) this.currentTemperature = params.temperature;
		if (params.topP !== undefined) this.currentTopP = params.topP;
	}

	/** Read active sampling parameters for Trace recording. */
	getActiveParams(): { thinking: ThinkingLevel; temperature?: number; topP?: number } {
		return {
			thinking: this.currentThinking,
			temperature: this.currentTemperature,
			topP: this.currentTopP,
		};
	}

	/** Look up context window, max output, and per-million token prices from config catalog or defaults. */
	getCatalogEntry(modelId: string): ModelCatalogEntry {
		const configured = this.config.models.catalog?.[modelId];
		if (configured) return configured;
		const builtin = DEFAULT_MODEL_CATALOG[modelId];
		if (builtin) return builtin;
		return {
			contextWindow: 128_000,
			maxOutputTokens: 16_384,
			costPerMillion: { input: 0, output: 0, cacheRead: 0 },
		};
	}

	/** Estimate USD cost from token usage using the configurable price table. */
	estimateCostUsd(modelId: string, usage: TokenCostInput): number {
		const entry = this.getCatalogEntry(modelId);
		const inputUsd = (usage.inputTokens / 1_000_000) * entry.costPerMillion.input;
		const outputUsd = (usage.outputTokens / 1_000_000) * entry.costPerMillion.output;
		const cacheReadUsd = ((usage.cacheReadTokens ?? 0) / 1_000_000) * entry.costPerMillion.cacheRead;
		return Math.round((inputUsd + outputUsd + cacheReadUsd) * 1_000_000) / 1_000_000;
	}
}

/** Attach ModelRouter and /thinking off|low|high command onto pi's ExtensionAPI. */
export function attachModelRouterModule(pi: ExtensionAPI, runtime: AssistantRuntime): ModelRouter {
	const router = new ModelRouter(runtime.config);

	pi.registerCommand("thinking", {
		description: "切换主模型思考强度（off | low | high 等，不修改静态前缀并记入 Trace）",
		handler: async (args, ctx) => {
			const level = args.trim().toLowerCase() as ThinkingLevel;
			if (!level) {
				notifyOrLog(
					ctx,
					`当前主模型思考强度：${router.getThinkingLevel()}（可用：off | low | medium | high）`,
					"info",
				);
				return;
			}
			if (!VALID_THINKING_SHORTCUTS.includes(level)) {
				notifyOrLog(ctx, `非法思考强度 "${level}"，允许值：${VALID_THINKING_SHORTCUTS.join(" | ")}`, "warning");
				return;
			}
			router.setThinkingLevel(level);
			if (typeof pi.setThinkingLevel === "function") {
				pi.setThinkingLevel(level);
			}
			notifyOrLog(ctx, `已切换主模型思考强度为 "${level}"（静态前缀保持不变，后续轮次生效并记入 Trace）。`, "info");
		},
	});

	return router;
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
