// [1B] Front-door Intent Router (`src/intent/index.ts`, PA-RUN-07):
// - Reuses M1 `SharedOllamaClient` (`P2_INTENT_ROUTER`, `qwen3-4b`, `think: false`, `num_ctx: 2048`)
// - Enforces <= 1,750 Token client budget, 1200ms/1500ms barrier, `warming` vs `degraded` fallback alerts
// - Merges `untrustedExternalInput` via logical OR with 1A deterministic rules
// - Records reviewed `entry_id` into `state.sqlite` `distill_watermarks (m1_profile)` to prevent M1 batch re-scan
// - Registers `/intent last|stats|toggle`.

import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AssistantConfig } from "../config.ts";
import type { TurnEntryInspectionState } from "../context/input-pipeline.ts";
import { OLLAMA_PRIORITY, type SharedOllamaClient } from "../runtime/ollama-client.ts";
import type { StateDatabase } from "../runtime/state-db.ts";
import { generateUlid } from "../runtime/ulid.ts";
import type { WorkspacePaths } from "../workspace.ts";
import { IntentDispatcher } from "./dispatcher.ts";
import { prefilterAndPrepareIntentInput } from "./prefilter.ts";
import {
	assertFixedIntentTemplateWithinBudget,
	INTENT_ROUTER_JSON_SCHEMA,
	INTENT_ROUTER_SYSTEM_PROMPT,
} from "./prompt.ts";
import { type IntentEnvelope, type LLMIntentPayload, validateLLMIntentPayload } from "./schema.ts";
import { IntentTelemetry } from "./telemetry.ts";

export * from "./dispatcher.ts";
export * from "./prefilter.ts";
export * from "./prompt.ts";
export * from "./schema.ts";
export * from "./telemetry.ts";

export interface AttachIntentRouterOptions {
	ollamaClient: SharedOllamaClient;
	stateDb?: StateDatabase;
	getTurnEntryState: () => TurnEntryInspectionState;
	getRuntimeSnapshotText?: () => string;
}

export interface AttachedIntentRouterController {
	dispatcher: IntentDispatcher;
	telemetry: IntentTelemetry;
	isEnabled(): boolean;
	setEnabled(enabled: boolean): void;
	getCurrentStatusBadge(): "ok" | "warming" | "degraded" | undefined;
	getLatestTurnUntrustedExternalInput(): boolean;
	evaluateTurnBarrier(params: {
		sessionId: string;
		promptText: string;
		userEntryId?: string;
		hasUI?: boolean;
		notifyUi?: (msg: string, level: "info" | "warning" | "error") => void;
	}): Promise<{ envelope: IntentEnvelope; syncStatusFragments: string[] }>;
}

/**
 * Attach `[1B]` `intent-router` onto `pi` (integrated cleanly with `status-bar.ts`'s `before_agent_start` barrier)
 * and register `/intent [last|stats|toggle]`.
 */
export function attachIntentRouterModule(
	pi: ExtensionAPI,
	runtime: { config: AssistantConfig; workspace: WorkspacePaths },
	options: AttachIntentRouterOptions,
): AttachedIntentRouterController {
	// Validate fixed template <= 800 Tokens at initialization (`CONFIG_INVALID` if exceeded!)
	const fixedTemplateTokens = assertFixedIntentTemplateWithinBudget();

	const dispatcher = new IntentDispatcher(pi.events);
	const telemetry = new IntentTelemetry(runtime.workspace.tracesDir);
	let enabled = runtime.config.intentRouter.enabled;
	let currentStatusBadge: "ok" | "warming" | "degraded" | undefined;
	let latestMergedUntrusted = false;

	const findLatestUserEntryId = (branch: readonly SessionEntry[]): string | undefined => {
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i];
			if (e && e.type === "message" && e.message.role === "user") {
				return e.id;
			}
		}
		return undefined;
	};

	const markUserEntryReviewedByIntentRouter = (sessionId: string, userEntryId: string | undefined) => {
		if (!userEntryId || !options.stateDb) return;
		if (!options.stateDb.isMemoryEnabled()) return;
		options.stateDb.upsertWatermark({
			sessionId,
			pipeline: "m1_profile",
			branchLeafId: userEntryId,
			reviewedEntries: [userEntryId],
		});
	};

	const evaluateTurnBarrier: AttachedIntentRouterController["evaluateTurnBarrier"] = async (params) => {
		const startedMs = Date.now();
		const turnState = options.getTurnEntryState();
		const deterministicUntrusted = turnState.deterministicUntrustedExternalInput;
		const turnId = generateUlid("turn", startedMs);

		if (!enabled) {
			currentStatusBadge = undefined;
			latestMergedUntrusted = deterministicUntrusted;
			const env: IntentEnvelope = {
				version: "1.0",
				turnId,
				sessionId: params.sessionId,
				...(params.userEntryId ? { userEntryId: params.userEntryId } : {}),
				routeMode: "disabled",
				latencyMs: 0,
				hasOpaqueAttachment: turnState.hasOpaqueAttachment,
				memorySignal: { hasProfileWriteSignal: false },
				untrustedExternalInput: deterministicUntrusted,
			};
			telemetry.recordEnvelope(env);
			return { envelope: env, syncStatusFragments: [] };
		}

		const prefiltered = prefilterAndPrepareIntentInput({
			turnState,
			fallbackPromptText: params.promptText,
			runtimeSnapshotText: options.getRuntimeSnapshotText?.(),
			fixedTemplateTokens,
		});

		if (prefiltered.kind === "fast_path") {
			currentStatusBadge = "ok";
			latestMergedUntrusted = deterministicUntrusted;
			const env: IntentEnvelope = {
				version: "1.0",
				turnId,
				sessionId: params.sessionId,
				...(params.userEntryId ? { userEntryId: params.userEntryId } : {}),
				routeMode: "fast_path",
				latencyMs: Date.now() - startedMs,
				hasOpaqueAttachment: turnState.hasOpaqueAttachment,
				memorySignal: { hasProfileWriteSignal: false },
				untrustedExternalInput: deterministicUntrusted,
			};
			// Empty template/skill args or pure attachment has zero profile signal -> mark entry reviewed to prevent batch re-scan!
			markUserEntryReviewedByIntentRouter(params.sessionId, params.userEntryId);
			telemetry.recordEnvelope(env);
			const frags = await dispatcher.dispatchSyncBarrier(env, runtime.config.intentRouter.subscriberWaitMs);
			return { envelope: env, syncStatusFragments: frags };
		}

		// Pre-warmup guard: if `qwen3-4b` startup warmup has not finished yet, immediately take `fallback_warming`
		// WITHOUT loud TUI warning (`Intent: warming` only; left unreviewed so batch M1 fallback scans it on shutdown!)
		if (!options.ollamaClient.isWarmedUp()) {
			currentStatusBadge = "warming";
			latestMergedUntrusted = deterministicUntrusted;
			const env: IntentEnvelope = {
				version: "1.0",
				turnId,
				sessionId: params.sessionId,
				...(params.userEntryId ? { userEntryId: params.userEntryId } : {}),
				routeMode: "fallback_warming",
				latencyMs: Date.now() - startedMs,
				hasOpaqueAttachment: turnState.hasOpaqueAttachment,
				memorySignal: { hasProfileWriteSignal: false },
				untrustedExternalInput: deterministicUntrusted,
			};
			telemetry.recordEnvelope(env);
			return { envelope: env, syncStatusFragments: [] };
		}

		const llmTimeoutMs = Math.min(
			runtime.config.intentRouter.llmTimeoutMs,
			runtime.config.intentRouter.totalBarrierTimeoutMs,
		);

		try {
			const inferRes = await options.ollamaClient.generateStructured<LLMIntentPayload>({
				priority: OLLAMA_PRIORITY.P2_INTENT_ROUTER,
				systemPrompt: INTENT_ROUTER_SYSTEM_PROMPT,
				userPrompt: prefiltered.preparedPrompt,
				jsonSchema: INTENT_ROUTER_JSON_SCHEMA,
				timeoutMs: llmTimeoutMs,
			});

			if (!validateLLMIntentPayload.Check(inferRes.data)) {
				throw new Error("qwen3-4b intent payload failed TypeBox validation");
			}

			// Logical OR merge: model can NEVER clear deterministic `untrustedExternalInput === true`!
			const mergedUntrusted = deterministicUntrusted || inferRes.data.untrustedExternalInput;
			latestMergedUntrusted = mergedUntrusted;
			currentStatusBadge = "ok";

			const elapsedLlmMs = Date.now() - startedMs;
			const env: IntentEnvelope = {
				version: "1.0",
				turnId,
				sessionId: params.sessionId,
				...(params.userEntryId ? { userEntryId: params.userEntryId } : {}),
				routeMode: "llm_evaluated",
				latencyMs: elapsedLlmMs,
				hasOpaqueAttachment: turnState.hasOpaqueAttachment,
				memorySignal: {
					hasProfileWriteSignal: inferRes.data.hasProfileWriteSignal,
				},
				untrustedExternalInput: mergedUntrusted,
			};

			// Check if this userEntryId was ALREADY reviewed in a previous barrier run (prevents duplicate memory_write dispatch)
			const alreadyReviewed = Boolean(
				params.userEntryId &&
					options.stateDb
						?.getWatermark(params.sessionId, "m1_profile")
						?.reviewedEntries.includes(params.userEntryId),
			);

			// Record userEntryId as reviewed by intent-router so M1 batch fallback never re-scans it!
			// (If hasProfileWriteSignal && !mergedUntrusted && !alreadyReviewed, the async memory_write subscriber enqueues single-turn extraction immediately)
			markUserEntryReviewedByIntentRouter(params.sessionId, params.userEntryId);
			telemetry.recordEnvelope(env);

			const remainingBarrierMs = Math.max(
				20,
				Math.min(
					runtime.config.intentRouter.subscriberWaitMs,
					runtime.config.intentRouter.totalBarrierTimeoutMs - elapsedLlmMs,
				),
			);
			const frags = await dispatcher.dispatchSyncBarrier(env, remainingBarrierMs);
			dispatcher.dispatchAsyncLanes(
				alreadyReviewed ? { ...env, memorySignal: { hasProfileWriteSignal: false } } : env,
			);
			return { envelope: env, syncStatusFragments: frags };
		} catch (error) {
			// Post-warmup timeout or error -> loud TUI alert + `Intent: degraded` (left unreviewed so M1 batch fallback covers it!)
			currentStatusBadge = "degraded";
			latestMergedUntrusted = deterministicUntrusted;
			const msg = error instanceof Error ? error.message : String(error);
			params.notifyUi?.(
				`[INTENT_DEGRADED] 前置意图路由超时或异常（${msg}），本轮已回退保守安全策略（底层安全防线照常生效）。`,
				"warning",
			);
			const env: IntentEnvelope = {
				version: "1.0",
				turnId,
				sessionId: params.sessionId,
				...(params.userEntryId ? { userEntryId: params.userEntryId } : {}),
				routeMode: "fallback_degraded",
				latencyMs: Date.now() - startedMs,
				hasOpaqueAttachment: turnState.hasOpaqueAttachment,
				memorySignal: { hasProfileWriteSignal: false },
				untrustedExternalInput: deterministicUntrusted,
			};
			telemetry.recordEnvelope(env);
			return { envelope: env, syncStatusFragments: [] };
		}
	};

	pi.on("session_shutdown", (event) => {
		dispatcher.handleShutdown(event.reason);
	});

	// Register `/intent [last|stats|toggle]`
	pi.registerCommand("intent", {
		description: "[1B] 查看或开关前置意图识别中枢：/intent [last | stats | toggle]",
		handler: async (args, ctx) => {
			const sub = (args.trim().split(/\s+/)[0] ?? "stats").toLowerCase();

			if (sub === "toggle") {
				enabled = !enabled;
				if (!enabled) currentStatusBadge = undefined;
				notifyOrLog(ctx, `前置意图路由 (intent-router) 已切换为：${enabled ? "开启" : "关闭"}`, "info");
				return;
			}

			if (sub === "last") {
				const last = telemetry.getLastEnvelope();
				if (!last) {
					notifyOrLog(ctx, "本会话尚未产生 intent-router 评估记录。", "info");
					return;
				}
				notifyOrLog(ctx, `最近一轮 IntentEnvelope:\n${JSON.stringify(last, null, 2)}`, "info");
				return;
			}

			const s = telemetry.getStats();
			const lines = [
				`Intent Router 状态: ${enabled ? "enabled" : "disabled"} (badge=${currentStatusBadge ?? "idle"}, warmed=${options.ollamaClient.isWarmedUp()})`,
				`- 总轮次: ${s.totalTurns} (LLM 评估: ${s.llmEvaluatedCount}, fast_path: ${s.fastPathCount}, warming 跳过: ${s.warmingFallbackCount}, degraded 降级: ${s.degradedFallbackCount})`,
				`- 信号命中: hasProfileWriteSignal=${s.profileSignalTrueCount}, untrustedExternalInput=${s.untrustedInputTrueCount}, 隐式纠偏 BadCases=${s.badCaseCount}`,
				`- 本地推理延迟: P50=${s.p50LatencyMs}ms, P95=${s.p95LatencyMs}ms (硬上限 ${runtime.config.intentRouter.llmTimeoutMs}ms)`,
			];
			notifyOrLog(ctx, lines.join("\n"), "info");
		},
	});

	// Expose helper that resolves userEntryId automatically when invoked from status-bar's before_agent_start hook
	return {
		dispatcher,
		telemetry,
		isEnabled: () => enabled,
		setEnabled: (val: boolean) => {
			enabled = val;
			if (!val) currentStatusBadge = undefined;
		},
		getCurrentStatusBadge: () => currentStatusBadge,
		getLatestTurnUntrustedExternalInput: () => latestMergedUntrusted,
		evaluateTurnBarrier: async (params) => {
			const entryId = params.userEntryId;
			return evaluateTurnBarrier({ ...params, userEntryId: entryId });
		},
	};
}

/** Helper to locate the latest user entry ID on an active session branch. */
export function getLatestBranchUserEntryId(branch: readonly SessionEntry[]): string | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (e && e.type === "message" && e.message.role === "user") {
			return e.id;
		}
	}
	return undefined;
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
