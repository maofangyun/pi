// 1A Shared local Ollama client (`qwen3-4b` + `bge-m3`), forced loopback direct-connect proxy bypass,
// client-side <= 1,750 Token budget guard, 4-level priority scheduler, and `reason === "quit"` VRAM unload.

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { OllamaModelConfig } from "../config.ts";
import { DEFAULT_OLLAMA_MODEL_CONFIG } from "../config.ts";
import { estimateTextTokens, truncateHeadTailByTokens } from "../context/token-estimator.ts";
import { AssistantError } from "../errors.ts";
import type { ShutdownReason } from "./writer-lock.ts";

export const OLLAMA_PRIORITY = {
	P1_SIDECAR: 1,
	P2_INTENT_ROUTER: 2,
	P3_FOREGROUND_EMBED: 3,
	P4_BACKGROUND_EMBED: 4,
} as const;

export type OllamaTaskPriority = (typeof OLLAMA_PRIORITY)[keyof typeof OLLAMA_PRIORITY];

export const OLLAMA_QWEN_MAX_CLIENT_TOKENS = 1750;
export const OLLAMA_QWEN_OUTPUT_RESERVE_TOKENS = 250;

export interface OllamaHttpRequest {
	url: string;
	method: "GET" | "POST";
	body?: string;
	timeoutMs: number;
	bypassProxy: boolean;
}

export interface OllamaHttpResponse {
	status: number;
	body: string;
}

export type OllamaHttpTransport = (req: OllamaHttpRequest) => Promise<OllamaHttpResponse>;

export interface StructuredQwenRequest {
	priority: typeof OLLAMA_PRIORITY.P1_SIDECAR | typeof OLLAMA_PRIORITY.P2_INTENT_ROUTER;
	systemPrompt: string;
	userPrompt: string;
	jsonSchema: Record<string, unknown>;
	timeoutMs?: number;
	maxInputBudgetTokens?: number;
}

export interface OllamaHealthReport {
	reachable: boolean;
	BypassedProxy: boolean;
	installedModels: string[];
	loadedModels: string[];
	hasSidecarModel: boolean;
	hasEmbeddingModel: boolean;
	maxLoadedModelsEnvOk: boolean | "unknown";
	error?: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Check whether a URL targets loopback (`127.0.0.1`, `localhost`, `::1`) where proxies MUST be bypassed. */
export function isLoopbackOllamaUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
	} catch {
		return false;
	}
}

/**
 * Direct Node `http`/`https` socket transport with `agent: false`:
 * Guarantees 100% direct connection to local `127.0.0.1` / `localhost` / `::1` ignoring `HTTP_PROXY`,
 * `HTTPS_PROXY`, `ALL_PROXY`, and any global `undici` proxy agent!
 */
export const directNodeHttpTransport: OllamaHttpTransport = (req) =>
	new Promise<OllamaHttpResponse>((resolvePromise, rejectPromise) => {
		const parsed = new URL(req.url);
		const isHttps = parsed.protocol === "https:";
		const requester = isHttps ? httpsRequest : httpRequest;
		const payloadBuf = req.body !== undefined ? Buffer.from(req.body, "utf8") : undefined;

		const clientReq = requester(
			{
				protocol: parsed.protocol,
				hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
				port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
				path: `${parsed.pathname}${parsed.search}`,
				method: req.method,
				agent: false,
				headers: {
					Accept: "application/json",
					...(payloadBuf
						? {
								"Content-Type": "application/json",
								"Content-Length": String(payloadBuf.byteLength),
							}
						: {}),
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					resolvePromise({
						status: res.statusCode ?? 0,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
			},
		);

		clientReq.setTimeout(req.timeoutMs, () => {
			clientReq.destroy(
				new AssistantError("MODEL_TIMEOUT", `本地 Ollama 请求超时（>${req.timeoutMs}ms）：${req.url}`),
			);
		});

		clientReq.on("error", (err) => {
			if (err instanceof AssistantError) {
				rejectPromise(err);
				return;
			}
			rejectPromise(
				new AssistantError("OLLAMA_UNAVAILABLE", `本地 Ollama 不可达（${req.url}）：${err.message}`, {
					cause: err,
				}),
			);
		});

		if (payloadBuf) {
			clientReq.write(payloadBuf);
		}
		clientReq.end();
	});

interface QueuedOllamaTask<T> {
	priority: OllamaTaskPriority;
	seq: number;
	run: () => Promise<T>;
	resolve: (val: T) => void;
	reject: (err: unknown) => void;
}

/**
 * 1A Shared Local Ollama Client (`qwen3-4b` + `bge-m3`):
 * - Forced direct loopback connection bypassing all system/env proxies
 * - 4-level priority scheduler (`P1 Sidecar > P2 intent-router > P3 foreground embed > P4 background micro-batch`):
 *   Whenever any foreground task (`P1`/`P2`/`P3`) is queued or running, new `P4` background micro-batches immediately pause!
 * - Client-side `<= 1,750 Token` budget enforcement on `qwen3-4b` (`think: false`, `num_ctx: 2048`, `temperature: 0`)
 * - Finite `keep_alive: "30m"` lease; sends `keep_alive: 0` ONLY on `reason === "quit"` or `"signal"`.
 */
export class SharedOllamaClient {
	private config: OllamaModelConfig;
	private readonly transport: OllamaHttpTransport;
	private readonly queue: Array<QueuedOllamaTask<unknown>> = [];
	private seqCounter = 0;
	private activeForegroundCount = 0;
	private activeBackgroundCount = 0;
	private warmedUp = false;
	private warmingPromise: Promise<boolean> | null = null;

	constructor(config: Partial<OllamaModelConfig> = {}, options: { transport?: OllamaHttpTransport } = {}) {
		this.config = { ...DEFAULT_OLLAMA_MODEL_CONFIG, ...config };
		this.transport = options.transport ?? directNodeHttpTransport;
	}

	updateConfig(patch: Partial<OllamaModelConfig>): void {
		this.config = { ...this.config, ...patch };
	}

	getConfig(): OllamaModelConfig {
		return { ...this.config };
	}

	/** Whether startup background warmup of `qwen3-4b` has completed (used by 1B `Intent: warming` vs `degraded`). */
	isWarmedUp(): boolean {
		return this.warmedUp;
	}

	/** Mark warmed state explicitly (useful in offline deterministic unit tests). */
	setWarmedUpForTest(warmed: boolean): void {
		this.warmedUp = warmed;
	}

	/** Inspect active/queued counts for diagnostics and priority preemption tests. */
	getSchedulerStats(): {
		queuedTotal: number;
		activeForeground: number;
		activeBackground: number;
	} {
		return {
			queuedTotal: this.queue.length,
			activeForeground: this.activeForegroundCount,
			activeBackground: this.activeBackgroundCount,
		};
	}

	/** Asynchronously pre-warm `qwen3-4b` in VRAM without blocking TUI startup. */
	warmupQwenBackground(): Promise<boolean> {
		if (this.warmedUp) return Promise.resolve(true);
		if (this.warmingPromise) return this.warmingPromise;

		this.warmingPromise = (async () => {
			try {
				await this.postJson(
					"/api/chat",
					{
						model: this.config.sidecarModel,
						messages: [{ role: "user", content: "ping" }],
						stream: false,
						think: false,
						keep_alive: this.config.keepAlive,
						options: { num_ctx: 2048, num_predict: 1, temperature: 0 },
					},
					5000,
				);
				this.warmedUp = true;
				return true;
			} catch {
				return false;
			} finally {
				this.warmingPromise = null;
			}
		})();

		return this.warmingPromise;
	}

	/**
	 * Execute a structured JSON inference on `qwen3-4b` (`think: false`, `num_ctx: 2048`, `temperature: 0`)
	 * with client-side `<= 1,750 Token` budget enforcement and head/tail truncation.
	 */
	async generateStructured<T = Record<string, unknown>>(
		req: StructuredQwenRequest,
	): Promise<{
		data: T;
		rawText: string;
		inputTokensEstimate: number;
		truncatedInput: boolean;
	}> {
		const maxTotalBudget = Math.min(
			OLLAMA_QWEN_MAX_CLIENT_TOKENS,
			req.maxInputBudgetTokens ?? OLLAMA_QWEN_MAX_CLIENT_TOKENS,
		);
		const schemaJson = JSON.stringify(req.jsonSchema);
		const fixedTokens = estimateTextTokens(req.systemPrompt) + estimateTextTokens(schemaJson);
		const maxAllowedUserTokens = maxTotalBudget - OLLAMA_QWEN_OUTPUT_RESERVE_TOKENS - fixedTokens;

		if (maxAllowedUserTokens < 30) {
			throw new AssistantError(
				"CONFIG_INVALID",
				`本地 qwen3-4b 固定模板与 Schema 体积（${fixedTokens} Tokens）超出客户端安全预算（总预算 <= ${maxTotalBudget} Tokens，需预留输出 ${OLLAMA_QWEN_OUTPUT_RESERVE_TOKENS} Tokens）。`,
			);
		}

		const fittedUser = truncateHeadTailByTokens(req.userPrompt, maxAllowedUserTokens);
		const timeoutMs =
			req.timeoutMs ?? (req.priority === OLLAMA_PRIORITY.P1_SIDECAR ? this.config.sidecarTimeoutMs : 1200);

		return this.schedule(req.priority, async () => {
			const res = await this.postJson(
				"/api/chat",
				{
					model: this.config.sidecarModel,
					messages: [
						{ role: "system", content: req.systemPrompt },
						{ role: "user", content: fittedUser.text },
					],
					stream: false,
					think: false,
					format: req.jsonSchema,
					keep_alive: this.config.keepAlive,
					options: {
						num_ctx: 2048,
						temperature: 0,
					},
				},
				timeoutMs,
			);

			const parsedResp = JSON.parse(res) as { message?: { content?: string }; response?: string };
			const rawContent = (parsedResp.message?.content ?? parsedResp.response ?? "").trim();
			if (!rawContent) {
				throw new AssistantError("OLLAMA_UNAVAILABLE", "本地 Ollama qwen3-4b 返回空结构化内容。");
			}
			let data: T;
			try {
				data = JSON.parse(rawContent) as T;
			} catch (error) {
				throw new AssistantError(
					"OLLAMA_UNAVAILABLE",
					`本地 qwen3-4b 输出不是合法 JSON：${rawContent.slice(0, 160)}`,
					{
						cause: error,
					},
				);
			}
			this.warmedUp = true;
			return {
				data,
				rawText: rawContent,
				inputTokensEstimate: fixedTokens + fittedUser.finalTokens,
				truncatedInput: fittedUser.truncated,
			};
		});
	}

	/** Foreground single-query `bge-m3` embedding (`P3_FOREGROUND_EMBED` priority). */
	async embedQuery(text: string, timeoutMs = 4000): Promise<Float32Array> {
		const vectors = await this.schedule(OLLAMA_PRIORITY.P3_FOREGROUND_EMBED, () =>
			this.requestEmbeddings([text], timeoutMs),
		);
		const first = vectors[0];
		if (!first) {
			throw new AssistantError("OLLAMA_UNAVAILABLE", "Ollama bge-m3 未返回查询向量。");
		}
		return first;
	}

	/**
	 * Background `bge-m3` batch embedding (`P4_BACKGROUND_EMBED` lowest priority):
	 * Automatically slices `texts` into micro-batches of `embedMicroBatchSize` (default `6`, clamped `4-8` in config)
	 * so any arriving foreground `P1`/`P2`/`P3` request preempts immediately between micro-batches!
	 */
	async embedBackgroundBatch(
		texts: readonly string[],
		options: { microBatchSize?: number; timeoutMsPerBatch?: number } = {},
	): Promise<Float32Array[]> {
		if (texts.length === 0) return [];
		const batchSize = Math.max(1, options.microBatchSize ?? this.config.embedMicroBatchSize);
		const timeoutMs = options.timeoutMsPerBatch ?? 15_000;
		const results: Float32Array[] = [];

		for (let offset = 0; offset < texts.length; offset += batchSize) {
			const slice = texts.slice(offset, offset + batchSize);
			const chunkVecs = await this.schedule(OLLAMA_PRIORITY.P4_BACKGROUND_EMBED, () =>
				this.requestEmbeddings(slice, timeoutMs),
			);
			results.push(...chunkVecs);
		}

		return results;
	}

	/**
	 * Unload both `qwen3-4b` and `bge-m3` from VRAM (`keep_alive: 0`) ONLY when `reason === "quit"` or `"signal"`.
	 * Session switches (`new`, `resume`, `fork`, `reload`) NEVER unload models!
	 */
	async unloadOnShutdown(reason: ShutdownReason): Promise<boolean> {
		if (reason !== "quit" && reason !== "signal") {
			return false;
		}
		const unloadCalls = [
			this.postJson("/api/generate", { model: this.config.sidecarModel, prompt: "", keep_alive: 0 }, 2000).catch(
				() => undefined,
			),
			this.postJson("/api/embed", { model: this.config.embeddingModel, input: [], keep_alive: 0 }, 2000).catch(
				() => undefined,
			),
		];
		await Promise.all(unloadCalls);
		this.warmedUp = false;
		return true;
	}

	/** Diagnostic health check for `/setup` and `/doctor` (connectivity, proxy bypass, models, `OLLAMA_MAX_LOADED_MODELS >= 2`). */
	async checkHealth(env: NodeJS.ProcessEnv = process.env): Promise<OllamaHealthReport> {
		const rawMaxLoaded = env.OLLAMA_MAX_LOADED_MODELS?.trim();
		const maxLoadedModelsEnvOk: boolean | "unknown" = rawMaxLoaded
			? Number.parseInt(rawMaxLoaded, 10) >= 2
			: "unknown";
		const bypassedProxy = isLoopbackOllamaUrl(this.config.baseUrl);

		try {
			const tagsRaw = await this.getJson("/api/tags", 3000);
			const tagsJson = JSON.parse(tagsRaw) as { models?: Array<{ name?: string }> };
			const installedModels = (tagsJson.models ?? []).map((m) => (m.name ?? "").trim()).filter(Boolean);

			let loadedModels: string[] = [];
			try {
				const psRaw = await this.getJson("/api/ps", 2500);
				const psJson = JSON.parse(psRaw) as { models?: Array<{ name?: string }> };
				loadedModels = (psJson.models ?? []).map((m) => (m.name ?? "").trim()).filter(Boolean);
			} catch {
				loadedModels = [];
			}

			const matchModel = (list: string[], target: string) => {
				const base = target.split(":")[0]?.toLowerCase() ?? target.toLowerCase();
				return list.some((m) => {
					const low = m.toLowerCase();
					return low === target.toLowerCase() || low.startsWith(`${base}:`) || low === base;
				});
			};

			return {
				reachable: true,
				BypassedProxy: bypassedProxy,
				installedModels,
				loadedModels,
				hasSidecarModel: matchModel(installedModels, this.config.sidecarModel),
				hasEmbeddingModel: matchModel(installedModels, this.config.embeddingModel),
				maxLoadedModelsEnvOk: loadedModels.length >= 2 ? true : maxLoadedModelsEnvOk,
			};
		} catch (error) {
			return {
				reachable: false,
				BypassedProxy: bypassedProxy,
				installedModels: [],
				loadedModels: [],
				hasSidecarModel: false,
				hasEmbeddingModel: false,
				maxLoadedModelsEnvOk,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	private schedule<T>(priority: OllamaTaskPriority, run: () => Promise<T>): Promise<T> {
		return new Promise<T>((resolvePromise, rejectPromise) => {
			this.seqCounter += 1;
			this.queue.push({
				priority,
				seq: this.seqCounter,
				run: run as () => Promise<unknown>,
				resolve: resolvePromise as (val: unknown) => void,
				reject: rejectPromise,
			});
			this.queue.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.seq - b.seq));
			this.pumpScheduler();
		});
	}

	private pumpScheduler(): void {
		while (this.queue.length > 0) {
			const head = this.queue[0];
			if (!head) break;

			const isForeground = head.priority < OLLAMA_PRIORITY.P4_BACKGROUND_EMBED;
			if (isForeground) {
				// Wait for any currently in-flight P4 micro-batch HTTP request to settle before launching the highest-priority
				// foreground task so P1 > P2 > P3 priority ordering is strictly preserved and 6-8GB VRAM is never oversubscribed.
				if (this.activeBackgroundCount > 0 || this.activeForegroundCount >= 1) {
					break;
				}
				this.queue.shift();
				this.activeForegroundCount += 1;
				void this.executeQueuedTask(head, true);
			} else {
				// P4 background micro-batch MUST yield whenever ANY foreground request is active or queued!
				const hasForegroundQueued = this.queue.some((q) => q.priority < OLLAMA_PRIORITY.P4_BACKGROUND_EMBED);
				if (this.activeForegroundCount > 0 || hasForegroundQueued || this.activeBackgroundCount >= 1) {
					break;
				}
				this.queue.shift();
				this.activeBackgroundCount += 1;
				void this.executeQueuedTask(head, false);
			}
		}
	}

	private async executeQueuedTask(task: QueuedOllamaTask<unknown>, isForeground: boolean): Promise<void> {
		try {
			const val = await task.run();
			task.resolve(val);
		} catch (error) {
			task.reject(error);
		} finally {
			if (isForeground) {
				this.activeForegroundCount = Math.max(0, this.activeForegroundCount - 1);
			} else {
				this.activeBackgroundCount = Math.max(0, this.activeBackgroundCount - 1);
			}
			this.pumpScheduler();
		}
	}

	private async requestEmbeddings(texts: readonly string[], timeoutMs: number): Promise<Float32Array[]> {
		const raw = await this.postJson(
			"/api/embed",
			{
				model: this.config.embeddingModel,
				input: texts,
				keep_alive: this.config.keepAlive,
			},
			timeoutMs,
		);
		const parsed = JSON.parse(raw) as { embeddings?: number[][]; embedding?: number[] };
		if (Array.isArray(parsed.embeddings)) {
			return parsed.embeddings.map((arr) => Float32Array.from(arr));
		}
		if (Array.isArray(parsed.embedding)) {
			return [Float32Array.from(parsed.embedding)];
		}
		throw new AssistantError("OLLAMA_UNAVAILABLE", "Ollama /api/embed 返回格式异常，缺少 embeddings 数组。");
	}

	private async getJson(subpath: string, timeoutMs: number): Promise<string> {
		const url = `${this.config.baseUrl.replace(/\/+$/, "")}${subpath}`;
		const resp = await this.transport({
			url,
			method: "GET",
			timeoutMs,
			bypassProxy: isLoopbackOllamaUrl(url),
		});
		if (resp.status < 200 || resp.status >= 300) {
			throw new AssistantError(
				"OLLAMA_UNAVAILABLE",
				`本地 Ollama HTTP ${resp.status}（${subpath}）：${resp.body.slice(0, 200)}`,
			);
		}
		return resp.body;
	}

	private async postJson(subpath: string, payload: Record<string, unknown>, timeoutMs: number): Promise<string> {
		const url = `${this.config.baseUrl.replace(/\/+$/, "")}${subpath}`;
		const resp = await this.transport({
			url,
			method: "POST",
			body: JSON.stringify(payload),
			timeoutMs,
			bypassProxy: isLoopbackOllamaUrl(url),
		});
		if (resp.status < 200 || resp.status >= 300) {
			throw new AssistantError(
				"OLLAMA_UNAVAILABLE",
				`本地 Ollama HTTP ${resp.status}（${subpath}）：${resp.body.slice(0, 200)}`,
			);
		}
		return resp.body;
	}
}
