// Deterministic model routing, native `/thinking` cache-rebuild awareness, Prompt-Cache-aware cost table,
// and foreground-yielding / 429 independent backoff coordinator for background DeepSeek non-thinking tasks (Section 1.5).

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantConfig, ModelCatalogEntry } from "../config.ts";
import { AssistantError, normalizeToAssistantError } from "../errors.ts";

export type ModelTaskKind =
	| "main_decision"
	| "async_cloud"
	| "m1_profile_extract"
	| "m1_profile_merge"
	| "m2_episode_distill"
	| "c2_compaction"
	| "session_title"
	| "rerank"
	| "vision_ocr"
	| "judge_glm"
	| "intent_router"
	| "sidecar"
	// Legacy aliases for M4-M9 modules
	| "l3_compaction"
	| "event_extraction"
	| "l2_semantic_prefix";

export interface ModelRouteDecision {
	task: ModelTaskKind;
	lane:
		| "primary"
		| "async_cloud"
		| "local_ollama"
		| "cloud_rerank"
		| "cloud_vision"
		| "cloud_judge"
		| "main"
		| "auxiliary"
		| "sidecar";
	provider: string;
	model: string;
	thinking: ThinkingLevel;
	baseUrl?: string;
	credentialRef?: string;
	temperature?: number;
	topP?: number;
	timeoutMs?: number;
	catalog: ModelCatalogEntry;
}

export interface TokenCostInput {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
}

export interface CloudChatCompletionRequest {
	messages: ReadonlyArray<{ role: "system" | "user" | "assistant"; content: string }>;
	jsonMode?: boolean;
	maxTokens?: number;
	timeoutMs?: number;
}

export type AsyncCloudTextInvoker = (req: CloudChatCompletionRequest) => Promise<{
	content: string;
	usage?: TokenCostInput;
}>;

export const DEFAULT_MODEL_CATALOG: Readonly<Record<string, ModelCatalogEntry>> = {
	"deepseek-reasoner": {
		contextWindow: 128_000,
		maxOutputTokens: 64_000,
		// Prices per 1M tokens (CNY-aligned DeepSeek API cache-hit discount rates)
		costPerMillion: { input: 4.0, output: 16.0, cacheRead: 1.0 },
	},
	"deepseek-chat": {
		contextWindow: 128_000,
		maxOutputTokens: 8_192,
		costPerMillion: { input: 2.0, output: 8.0, cacheRead: 0.5 },
	},
	"deepseek-v4-pro": {
		contextWindow: 1_000_000,
		maxOutputTokens: 384_000,
		costPerMillion: { input: 1.32, output: 3.96, cacheRead: 0.044 },
	},
	"deepseek-flash": {
		contextWindow: 1_000_000,
		maxOutputTokens: 384_000,
		costPerMillion: { input: 0.3, output: 1.2, cacheRead: 0.006 },
	},
};

const ASYNC_NON_THINKING_TASKS = new Set<ModelTaskKind>([
	"async_cloud",
	"m1_profile_extract",
	"m1_profile_merge",
	"m2_episode_distill",
	"c2_compaction",
	"session_title",
	"l3_compaction",
	"event_extraction",
	"l2_semantic_prefix",
]);

/**
 * Coordinates foreground streaming yield and HTTP 429 rate-limit backoff for background DeepSeek non-thinking tasks:
 * - Pauses starting new background tasks while foreground primary model is streaming (`isForegroundStreaming()`)
 * - Tracks independent 429 backoff window without consuming `distill_jobs` business `retry_count <= 3`
 * - Pauses & surfaces alert when continuously throttled > `maxThrottleWindowMs` (default 30 minutes).
 */
export class AsyncCloudBackoffCoordinator {
	private foregroundStreaming = false;
	private backoffUntilMs = 0;
	private throttledSinceMs: number | null = null;
	private consecutive429Count = 0;
	private pausedAlerted = false;
	private readonly maxThrottleWindowMs: number;

	constructor(options: { maxThrottleWindowMs?: number } = {}) {
		this.maxThrottleWindowMs = options.maxThrottleWindowMs ?? 30 * 60_000;
	}

	setForegroundStreaming(active: boolean): void {
		this.foregroundStreaming = active;
	}

	isForegroundStreaming(): boolean {
		return this.foregroundStreaming;
	}

	/** Check whether a new background async cloud task is permitted to start right now. */
	canDispatchBackgroundNow(nowMs = Date.now()):
		| { allowed: true }
		| {
				allowed: false;
				reason: "foreground_streaming" | "rate_limit_backoff" | "throttled_paused";
				retryAfterMs: number;
		  } {
		if (this.pausedAlerted) {
			return { allowed: false, reason: "throttled_paused", retryAfterMs: 60_000 };
		}
		if (this.foregroundStreaming) {
			return { allowed: false, reason: "foreground_streaming", retryAfterMs: 1500 };
		}
		if (nowMs < this.backoffUntilMs) {
			return {
				allowed: false,
				reason: "rate_limit_backoff",
				retryAfterMs: Math.max(200, this.backoffUntilMs - nowMs),
			};
		}
		return { allowed: true };
	}

	/** Record an HTTP 429 rate limit on background lane; returns true if continuous throttle exceeded 30 minutes. */
	recordRateLimit429(
		nowMs = Date.now(),
		retryAfterHeaderMs?: number,
	): {
		backoffMs: number;
		exceededMaxWindow: boolean;
	} {
		if (this.throttledSinceMs === null) {
			this.throttledSinceMs = nowMs;
		}
		this.consecutive429Count += 1;
		const expMs = Math.min(120_000, 2000 * 2 ** Math.min(6, this.consecutive429Count - 1));
		const backoffMs = retryAfterHeaderMs !== undefined ? Math.max(retryAfterHeaderMs, expMs) : expMs;
		this.backoffUntilMs = nowMs + backoffMs;
		const exceededMaxWindow = nowMs - this.throttledSinceMs >= this.maxThrottleWindowMs;
		if (exceededMaxWindow) {
			this.pausedAlerted = true;
		}
		return { backoffMs, exceededMaxWindow };
	}

	/** Clear rate-limit backoff counters after a successful background DeepSeek call. */
	recordSuccess(): void {
		this.backoffUntilMs = 0;
		this.throttledSinceMs = null;
		this.consecutive429Count = 0;
		this.pausedAlerted = false;
	}

	isPausedByProlongedThrottle(): boolean {
		return this.pausedAlerted;
	}
}

/**
 * Deterministic per-task model router (Section 1.5):
 * - Primary decision -> Cloud DeepSeek (default thinking, sampling params stripped when thinking !== "off")
 * - Async text/summary (M1, M2, C2, session title) -> Cloud DeepSeek non-thinking (`deepseek-chat` / `thinking: "off"`)
 * - Local guard & embedding -> Local Ollama (`qwen3-4b` `think: false` / `bge-m3`)
 * - Rerank -> Domestic cloud Rerank (3000ms hard timeout fallback to RRF)
 * - Evaluation Judge -> Cloud GLM (heterogeneous non-DeepSeek judge)
 * - Zero cross-vendor primary failover.
 */
export class ModelRouter {
	private config: AssistantConfig;
	private currentThinking: ThinkingLevel;
	private currentTemperature: number | undefined;
	private currentTopP: number | undefined;
	readonly asyncCoordinator: AsyncCloudBackoffCoordinator;

	constructor(config: AssistantConfig, coordinator?: AsyncCloudBackoffCoordinator) {
		this.config = config;
		this.currentThinking = config.models.primary.thinking;
		this.currentTemperature = config.models.sampling?.temperature;
		this.currentTopP = config.models.sampling?.topP;
		this.asyncCoordinator = coordinator ?? new AsyncCloudBackoffCoordinator();
	}

	updateConfig(nextConfig: AssistantConfig): void {
		this.config = nextConfig;
	}

	/** Deterministically route a task to its assigned model lane and parameters. */
	route(task: ModelTaskKind): ModelRouteDecision {
		if (task === "sidecar" || task === "intent_router") {
			const model = this.config.models.ollama.sidecarModel;
			return {
				task,
				lane: task === "sidecar" ? "sidecar" : "local_ollama",
				provider: "ollama",
				model,
				thinking: "off",
				baseUrl: this.config.models.ollama.baseUrl,
				temperature: 0,
				timeoutMs:
					task === "sidecar" ? this.config.models.ollama.sidecarTimeoutMs : this.config.intentRouter.llmTimeoutMs,
				catalog: this.getCatalogEntry(model),
			};
		}

		if (ASYNC_NON_THINKING_TASKS.has(task)) {
			const asyncCfg = this.config.models.asyncCloud;
			return {
				task,
				lane: "async_cloud",
				provider: asyncCfg.provider,
				model: asyncCfg.modelId,
				thinking: "off",
				baseUrl: asyncCfg.baseUrl ?? this.config.models.primary.baseUrl,
				credentialRef: asyncCfg.credentialRef,
				temperature: 0,
				catalog: this.getCatalogEntry(asyncCfg.modelId),
			};
		}

		if (task === "rerank") {
			const r = this.config.models.rerank;
			const modelId = r.modelId ?? "BAAI/bge-reranker-v2-m3";
			return {
				task,
				lane: "cloud_rerank",
				provider: r.provider ?? "siliconflow",
				model: modelId,
				thinking: "off",
				baseUrl: r.baseUrl,
				credentialRef: r.credentialRef,
				timeoutMs: r.timeoutMs,
				catalog: this.getCatalogEntry(modelId),
			};
		}

		if (task === "vision_ocr") {
			const v = this.config.models.vision;
			const modelId = v?.modelId ?? v?.model ?? "cloud-vision";
			return {
				task,
				lane: "cloud_vision",
				provider: v?.provider ?? "vision",
				model: modelId,
				thinking: "off",
				baseUrl: v?.baseUrl,
				credentialRef: v?.credentialRef,
				catalog: this.getCatalogEntry(modelId),
			};
		}

		if (task === "judge_glm") {
			const j = this.config.models.judge;
			const modelId = j?.modelId ?? j?.model ?? "glm-4-plus";
			return {
				task,
				lane: "cloud_judge",
				provider: j?.provider ?? "zhipu",
				model: modelId,
				thinking: "off",
				baseUrl: j?.baseUrl,
				credentialRef: j?.credentialRef ?? "pi-assistant/glm-judge",
				temperature: 0,
				catalog: this.getCatalogEntry(modelId),
			};
		}

		// Foreground primary DeepSeek decision:
		// Automatically strip temperature / topP whenever thinking mode is active (`thinking !== "off"`).
		const primary = this.config.models.primary;
		const isThinkingOn = this.currentThinking !== "off";
		return {
			task,
			lane: "main",
			provider: primary.provider,
			model: primary.modelId,
			thinking: this.currentThinking,
			baseUrl: primary.baseUrl,
			credentialRef: primary.credentialRef,
			...(isThinkingOn
				? {}
				: {
						temperature: this.currentTemperature,
						topP: this.currentTopP,
					}),
			catalog: this.getCatalogEntry(primary.modelId),
		};
	}

	setThinkingLevel(level: ThinkingLevel): { changed: boolean; cacheRebuildWarning?: string } {
		const prevWasThinking = this.currentThinking !== "off";
		const nextIsThinking = level !== "off";
		const changed = this.currentThinking !== level;
		this.currentThinking = level;
		if (changed && prevWasThinking !== nextIsThinking) {
			return {
				changed: true,
				cacheRebuildWarning:
					"思考/非思考模式已切换（静态前缀保持不变，但本次模式切换可能触发一次 Prompt Cache 重建）。",
			};
		}
		return { changed };
	}

	getThinkingLevel(): ThinkingLevel {
		return this.currentThinking;
	}

	setSampling(params: { temperature?: number; topP?: number }): void {
		if (params.temperature !== undefined) this.currentTemperature = params.temperature;
		if (params.topP !== undefined) this.currentTopP = params.topP;
	}

	getActiveParams(): { thinking: ThinkingLevel; temperature?: number; topP?: number } {
		const isThinkingOn = this.currentThinking !== "off";
		return {
			thinking: this.currentThinking,
			...(isThinkingOn ? {} : { temperature: this.currentTemperature, topP: this.currentTopP }),
		};
	}

	getCatalogEntry(modelId: string): ModelCatalogEntry {
		const configured = this.config.models.catalog?.[modelId];
		if (configured) return configured;
		if (modelId === this.config.models.primary.modelId) {
			const builtin = DEFAULT_MODEL_CATALOG[modelId];
			return {
				contextWindow: this.config.models.primary.contextWindow,
				maxOutputTokens: this.config.models.primary.maxOutputTokens,
				costPerMillion: builtin?.costPerMillion ?? { input: 2.0, output: 8.0, cacheRead: 0.5 },
			};
		}
		const builtin = DEFAULT_MODEL_CATALOG[modelId];
		if (builtin) return builtin;
		return {
			contextWindow: 128_000,
			maxOutputTokens: 16_384,
			costPerMillion: { input: 0, output: 0, cacheRead: 0 },
		};
	}

	/**
	 * Estimate cost accounting for Prompt Cache discount (`cacheReadTokens` billed at `cacheRead`,
	 * non-cached input tokens billed at `input`).
	 */
	estimateCostCny(modelId: string, usage: TokenCostInput): number {
		const entry = this.getCatalogEntry(modelId);
		const cacheHits = Math.max(0, usage.cacheReadTokens ?? 0);
		const uncachedInput = Math.max(0, usage.inputTokens);
		const inputCost = (uncachedInput / 1_000_000) * entry.costPerMillion.input;
		const cacheCost = (cacheHits / 1_000_000) * entry.costPerMillion.cacheRead;
		const outputCost = (Math.max(0, usage.outputTokens) / 1_000_000) * entry.costPerMillion.output;
		return Math.round((inputCost + cacheCost + outputCost) * 1_000_000) / 1_000_000;
	}

	/** Alias kept for M7 cost/trace compatibility. */
	estimateCostUsd(modelId: string, usage: TokenCostInput): number {
		return this.estimateCostCny(modelId, usage);
	}

	/**
	 * Invoke DeepSeek non-thinking (`deepseek-chat`) over OpenAI-compatible HTTP endpoint for background/C2 tasks.
	 */
	async invokeAsyncNonThinking(
		req: CloudChatCompletionRequest,
		options: { apiKey?: string; fetchFn?: typeof fetch; bypassForegroundCheck?: boolean } = {},
	): Promise<{ content: string; usage: TokenCostInput }> {
		if (!options.bypassForegroundCheck) {
			const gate = this.asyncCoordinator.canDispatchBackgroundNow();
			if (!gate.allowed) {
				throw new AssistantError(
					"MODEL_RATE_LIMIT",
					`后台 DeepSeek 任务暂缓执行（原因：${gate.reason}，退避 ${gate.retryAfterMs}ms）`,
					{ retryable: true, details: { reason: gate.reason, retryAfterMs: gate.retryAfterMs } },
				);
			}
		}

		const decision = this.route("async_cloud");
		const apiKey = options.apiKey?.trim();
		if (!apiKey) {
			throw new AssistantError(
				"CREDENTIAL_ERROR",
				`未找到云端异步模型（${decision.model}）所需的 API Key（credentialRef=${decision.credentialRef ?? "pi-assistant/deepseek"}）。`,
			);
		}

		const endpoint = `${(decision.baseUrl ?? "https://api.deepseek.com/v1").replace(/\/+$/, "")}/chat/completions`;
		const fetchImpl = options.fetchFn ?? fetch;
		const controller = new AbortController();
		const timeoutMs = req.timeoutMs ?? this.config.network.requestTimeoutMs;
		const timer = setTimeout(() => controller.abort(), timeoutMs);

		try {
			const resp = await fetchImpl(endpoint, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify({
					model: decision.model,
					messages: req.messages,
					temperature: 0,
					stream: false,
					...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
					...(req.jsonMode ? { response_format: { type: "json_object" } } : {}),
				}),
				signal: controller.signal,
			});

			if (resp.status === 429) {
				const retryHeader = Number.parseInt(resp.headers.get("retry-after") ?? "", 10);
				const retryMs = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader * 1000 : undefined;
				const rl = this.asyncCoordinator.recordRateLimit429(Date.now(), retryMs);
				throw new AssistantError("MODEL_RATE_LIMIT", `DeepSeek 异步请求限流 (429)，退避 ${rl.backoffMs}ms`, {
					retryable: true,
					details: { backoffMs: rl.backoffMs, exceededMaxWindow: rl.exceededMaxWindow },
				});
			}

			if (!resp.ok) {
				const errBody = await resp.text().catch(() => "");
				throw normalizeToAssistantError({
					status: resp.status,
					message: `DeepSeek HTTP ${resp.status}: ${errBody.slice(0, 240)}`,
				});
			}

			const json = (await resp.json()) as {
				choices?: Array<{ message?: { content?: string } }>;
				usage?: {
					prompt_tokens?: number;
					completion_tokens?: number;
					prompt_cache_hit_tokens?: number;
				};
			};
			this.asyncCoordinator.recordSuccess();
			const content = json.choices?.[0]?.message?.content ?? "";
			return {
				content,
				usage: {
					inputTokens: json.usage?.prompt_tokens ?? 0,
					outputTokens: json.usage?.completion_tokens ?? 0,
					cacheReadTokens: json.usage?.prompt_cache_hit_tokens ?? 0,
				},
			};
		} catch (error) {
			throw normalizeToAssistantError(error);
		} finally {
			clearTimeout(timer);
		}
	}
}

/**
 * Attach ModelRouter onto pi's ExtensionAPI:
 * Reuses pi's built-in `/thinking` and `/model` (never overwriting native `/thinking`),
 * listening to `thinking_level_select` & `model_select` to surface Prompt Cache rebuild notice!
 */
export function attachModelRouterModule(
	pi: ExtensionAPI,
	runtime: { config: AssistantConfig },
	options: { onThinkingSwitch?: (level: ThinkingLevel) => void } = {},
): ModelRouter {
	const router = new ModelRouter(runtime.config);

	pi.on("thinking_level_select", (event, ctx) => {
		const res = router.setThinkingLevel(event.level);
		options.onThinkingSwitch?.(event.level);
		if (res.cacheRebuildWarning && ctx.hasUI) {
			ctx.ui.notify(res.cacheRebuildWarning, "info");
		}
	});

	pi.on("model_select", (event, ctx) => {
		const nextModelId = event.model?.id ?? "";
		const prevModelId = event.previousModel?.id ?? "";
		if (prevModelId && nextModelId && prevModelId !== nextModelId && ctx.hasUI) {
			ctx.ui.notify(`已切换模型至 ${nextModelId}（可能触发一次 Prompt Cache 重建）。`, "info");
		}
	});

	return router;
}
