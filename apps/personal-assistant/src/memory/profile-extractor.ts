// M1 Stateless Profile Extractor (Cloud DeepSeek non-thinking):
// - <= 6,000 Token batching, independent `m1_profile` watermark & reviewed `entry_id` dedup
// - `/fork` & `/clone` watermark inheritance preventing `distinct_sessions` inflation
// - Per-turn `hasExternalSource` cross-turn isolation (omits external-tainted assistant message; cross-turn confirmations forced to `inferred`)
// - `user_self_fact` attribution filter + `evidence_quote` normalized fuzzy match + explicit/implicit triple rule (PA-MEM-06).

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AssistantConfig } from "../config.ts";
import { estimateTextTokens } from "../context/token-estimator.ts";
import type { ModelRouter } from "../runtime/model-router.ts";
import type { StateDatabase } from "../runtime/state-db.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import {
	DEFAULT_M1_CONTENT_MAX_TOKENS,
	DEFAULT_M1_SCOPE_MAX_TOKENS,
	isProfileSlotKey,
	type ProfileInferenceLevel,
	type ProfileSlotKey,
} from "./profile-store.ts";

export type ExtractedSignalAction = "NOOP" | "OBSERVE_FACT" | "CLOSURE_EVENT" | "REVOKE_INTENT";
export type ExtractedAttribution =
	| "user_self_fact"
	| "hypothetical_or_roleplay"
	| "third_party_or_material"
	| "ephemeral_task";

export interface RawExtractorSignalItem {
	/** Placed BEFORE conclusion fields to ground extraction in verbatim user evidence! */
	evidence_quote: string;
	turn_entry_id?: string;
	action: ExtractedSignalAction;
	attribution: ExtractedAttribution;
	slot_key?: ProfileSlotKey;
	content?: string;
	scope?: string;
	backstory?: string;
	relies_on_assistant_proposal?: boolean;
	has_explicit_trigger_phrase?: boolean;
	is_zero_hop_direct?: boolean;
	has_explicit_persistence_or_scope?: boolean;
	inference_level?: ProfileInferenceLevel;
}

export interface VerifiedProfileSignal {
	action: Exclude<ExtractedSignalAction, "NOOP">;
	slotKey: ProfileSlotKey;
	content: string;
	scope: string;
	backstory?: string;
	evidenceQuote: string;
	inferenceLevel: ProfileInferenceLevel;
	sessionId: string;
	userEntryId: string;
}

export interface ExtractableUserTurn {
	userEntryId: string;
	userText: string;
	/** Included ONLY when the preceding assistant turn had `hasExternalSource === false`! */
	previousAssistantText?: string;
	previousAssistantHadExternalSource: boolean;
	untrustedExternalInput: boolean;
}

export type ProfileExtractorLlmFn = (turns: readonly ExtractableUserTurn[]) => Promise<RawExtractorSignalItem[]>;

export const M1_EXTRACT_BATCH_MAX_TOKENS = 6000;

const TURN_META_CUSTOM_TYPE = "turn_meta";
const EXTERNAL_SOURCE_TOOLS = new Set(["read", "fetch_url", "web_search", "analyze_visual", "search_knowledge"]);

/** Normalize text for tolerant `evidence_quote` verification (strips whitespace/newlines, unifies full/half-width punctuation, lowercases). */
export function normalizeForQuoteVerification(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[\s\r\n]+/g, "")
		.replace(/[，。！？；：、“”‘’（）【】《》、,.!?;:"'()[\]<>-]/g, "");
}

/**
 * Verify that `evidence_quote` actually appears in the user's raw utterance (exact normalized substring
 * or >= 0.85 character bigram overlap for minor punctuation/particle tolerance).
 */
export function verifyEvidenceQuoteMatchesUtterance(evidenceQuote: string, userUtterance: string): boolean {
	const normQuote = normalizeForQuoteVerification(evidenceQuote);
	const normUser = normalizeForQuoteVerification(userUtterance);
	if (normQuote.length < 2 || normUser.length < 2) return false;
	if (normUser.includes(normQuote)) return true;
	if (normQuote.length < 4) return false;

	// High-overlap tolerance (>= 0.85) in case LLM elided a filler particle inside a long sentence
	const userBigrams = new Set<string>();
	for (let i = 0; i < normUser.length - 1; i++) {
		userBigrams.add(normUser.slice(i, i + 2));
	}
	let hits = 0;
	const total = normQuote.length - 1;
	for (let i = 0; i < total; i++) {
		if (userBigrams.has(normQuote.slice(i, i + 2))) {
			hits += 1;
		}
	}
	return hits / total >= 0.85;
}

/**
 * Inherit pre-fork reviewed `entry_id`s into the new forked/cloned session's M1 & M2 watermarks
 * so historical parent turns are NEVER re-scanned as a new session to inflate `distinct_sessions`!
 */
export function inheritForkWatermarks(options: {
	stateDb: StateDatabase;
	newSessionId: string;
	forkedBranchEntries: readonly SessionEntry[];
}): void {
	if (options.forkedBranchEntries.length === 0) return;
	const leafId = options.forkedBranchEntries[options.forkedBranchEntries.length - 1]?.id ?? "";
	if (!leafId) return;
	const allIds = options.forkedBranchEntries.map((e) => e.id).filter(Boolean);

	options.stateDb.upsertWatermark({
		sessionId: options.newSessionId,
		pipeline: "m1_profile",
		branchLeafId: leafId,
		reviewedEntries: allIds,
		skipReason: "inherited_from_fork",
	});
	options.stateDb.upsertWatermark({
		sessionId: options.newSessionId,
		pipeline: "m2_episode",
		branchLeafId: leafId,
		reviewedEntries: allIds,
		skipReason: "inherited_from_fork",
	});
}

/**
 * Collect unreviewed user turns along the active branch for M1 extraction:
 * - Skips any user `entry_id` already present in `distill_watermarks (m1_profile)` (including `[1B]` `intent-router` evaluated turns & `/fork` inherited turns!)
 * - Skips turns where `untrustedExternalInput === true`
 * - Enforces per-turn `hasExternalSource` isolation: if the immediately preceding assistant turn read external files/web/RAG
 *   (or `turn_meta.hasExternalSource === true`), omits `previousAssistantText` so external material can never leak into profile extraction!
 */
export function collectUnreviewedM1TurnsFromBranch(
	branchEntries: readonly SessionEntry[],
	reviewedEntryIds: ReadonlySet<string>,
): ExtractableUserTurn[] {
	// Pre-index `turn_meta` flags keyed by `userEntryId` / `assistantEntryId`
	const turnMetaByUser = new Map<string, { hasExternalSource?: boolean; untrustedExternalInput?: boolean }>();
	const turnMetaByAssistant = new Map<string, { hasExternalSource?: boolean }>();

	for (const entry of branchEntries) {
		if (entry.type === "custom" && entry.customType === TURN_META_CUSTOM_TYPE) {
			const data = entry.data as
				| {
						userEntryId?: string;
						assistantEntryId?: string;
						hasExternalSource?: boolean;
						untrustedExternalInput?: boolean;
				  }
				| undefined;
			if (data?.userEntryId) {
				turnMetaByUser.set(data.userEntryId, data);
			}
			if (data?.assistantEntryId) {
				turnMetaByAssistant.set(data.assistantEntryId, data);
			}
		}
	}

	const result: ExtractableUserTurn[] = [];
	let lastAssistantText: string | undefined;
	let lastAssistantHadExternal = false;
	let currentTurnUsedExternalTool = false;

	for (const entry of branchEntries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;

		if (msg.role === "user") {
			const userText = extractCleanUserText(msg.content);
			const meta = turnMetaByUser.get(entry.id);
			const untrusted =
				Boolean(meta?.untrustedExternalInput) ||
				userText.includes("[超长代码块已折叠落盘:") ||
				userText.includes("[超长粘贴全文");

			if (!reviewedEntryIds.has(entry.id) && userText.trim().length > 0 && !untrusted) {
				result.push({
					userEntryId: entry.id,
					userText,
					...(lastAssistantText && !lastAssistantHadExternal ? { previousAssistantText: lastAssistantText } : {}),
					previousAssistantHadExternalSource: lastAssistantHadExternal,
					untrustedExternalInput: false,
				});
			}

			// Reset assistant tracker for this new turn
			lastAssistantText = undefined;
			lastAssistantHadExternal = false;
			currentTurnUsedExternalTool = false;
		} else if (msg.role === "assistant") {
			for (const blk of msg.content) {
				if (blk.type === "toolCall") {
					const argsObj = blk.arguments as Record<string, unknown> | undefined;
					if (
						EXTERNAL_SOURCE_TOOLS.has(blk.name) ||
						blk.name.startsWith("mcp__") ||
						(blk.name === "clipboard" && argsObj?.action === "read") ||
						blk.name === "clipboard_read"
					) {
						currentTurnUsedExternalTool = true;
					}
				}
			}
			const textParts = msg.content
				.filter((b): b is { type: "text"; text: string } => b.type === "text")
				.map((b) => b.text)
				.join("\n")
				.trim();
			if (textParts) {
				lastAssistantText = textParts;
				const aMeta = turnMetaByAssistant.get(entry.id);
				lastAssistantHadExternal = currentTurnUsedExternalTool || Boolean(aMeta?.hasExternalSource);
			}
		} else if (msg.role === "toolResult") {
			const isClipboardRead =
				msg.toolName === "clipboard_read" ||
				(msg.toolName === "clipboard" && (msg.details as { action?: string } | undefined)?.action === "read");
			const isOutOfBoundsRead = Boolean((msg.details as { outOfBoundsRead?: boolean } | undefined)?.outOfBoundsRead);
			if (
				EXTERNAL_SOURCE_TOOLS.has(msg.toolName) ||
				msg.toolName.startsWith("mcp__") ||
				isClipboardRead ||
				isOutOfBoundsRead
			) {
				currentTurnUsedExternalTool = true;
				lastAssistantHadExternal = true;
			}
		}
	}

	return result;
}

/** Partition extractable user turns into batches of `<= 6,000` CJK-estimated Tokens. */
export function chunkM1TurnsIntoBatches(
	turns: readonly ExtractableUserTurn[],
	maxBatchTokens = M1_EXTRACT_BATCH_MAX_TOKENS,
): ExtractableUserTurn[][] {
	const batches: ExtractableUserTurn[][] = [];
	let current: ExtractableUserTurn[] = [];
	let currentTokens = 0;

	for (const t of turns) {
		const turnTokens =
			estimateTextTokens(t.userText) +
			(t.previousAssistantText ? estimateTextTokens(t.previousAssistantText) : 0) +
			24;
		if (current.length > 0 && currentTokens + turnTokens > maxBatchTokens) {
			batches.push(current);
			current = [];
			currentTokens = 0;
		}
		current.push(t);
		currentTokens += turnTokens;
	}
	if (current.length > 0) {
		batches.push(current);
	}
	return batches;
}

/**
 * Validate and classify raw LLM extractor outputs against all M1 safety & precision iron rules (Section 3.2.1):
 * 1. Attribution filter: ONLY `user_self_fact` passes!
 * 2. Verbatim `evidence_quote` normalized fuzzy check against the actual user turn text!
 * 3. Token length hard caps (`content <= 80`, `scope <= 30` CJK tokens)!
 * 4. Cross-turn confirmation rule: if `relies_on_assistant_proposal === true`, ALWAYS downgraded to `inferred`!
 * 5. Explicit vs Implicit Triple Rule: `explicit` requires trigger phrase + zero-hop direct + explicit scope/persistence; else `inferred`!
 */
export function validateAndFilterExtractedSignals(
	rawSignals: readonly RawExtractorSignalItem[],
	batchTurns: readonly ExtractableUserTurn[],
	sessionId: string,
	limits: { contentMaxTokens?: number; scopeMaxTokens?: number } = {},
): VerifiedProfileSignal[] {
	const contentMax = limits.contentMaxTokens ?? DEFAULT_M1_CONTENT_MAX_TOKENS;
	const scopeMax = limits.scopeMaxTokens ?? DEFAULT_M1_SCOPE_MAX_TOKENS;
	const verified: VerifiedProfileSignal[] = [];

	for (const raw of rawSignals) {
		if (!raw || raw.action === "NOOP") continue;
		if (raw.attribution !== "user_self_fact") continue;
		if (typeof raw.evidence_quote !== "string" || !raw.evidence_quote.trim()) continue;

		// Match quote against the declared turn or any turn in the batch
		const matchedTurn = raw.turn_entry_id
			? (batchTurns.find(
					(t) =>
						t.userEntryId === raw.turn_entry_id &&
						verifyEvidenceQuoteMatchesUtterance(raw.evidence_quote, t.userText),
				) ?? batchTurns.find((t) => verifyEvidenceQuoteMatchesUtterance(raw.evidence_quote, t.userText)))
			: batchTurns.find((t) => verifyEvidenceQuoteMatchesUtterance(raw.evidence_quote, t.userText));

		if (!matchedTurn) {
			continue;
		}

		const slotKey: ProfileSlotKey = isProfileSlotKey(raw.slot_key) ? raw.slot_key : "unclassified_facts";
		const content = (raw.content ?? "").trim();
		if (!content) continue;
		const scope = (raw.scope ?? "全局默认").trim() || "全局默认";

		if (estimateTextTokens(content) > contentMax || estimateTextTokens(scope) > scopeMax) {
			continue;
		}

		// Triple rule + cross-turn assistant-proposal downgrade
		const satisfiesTripleExplicit =
			raw.inference_level === "explicit" &&
			raw.has_explicit_trigger_phrase !== false &&
			raw.is_zero_hop_direct !== false &&
			raw.has_explicit_persistence_or_scope !== false;

		const inferenceLevel: ProfileInferenceLevel =
			raw.relies_on_assistant_proposal === true ? "inferred" : satisfiesTripleExplicit ? "explicit" : "inferred";

		verified.push({
			action: raw.action,
			slotKey,
			content,
			scope,
			...(raw.backstory?.trim() ? { backstory: raw.backstory.trim() } : {}),
			evidenceQuote: raw.evidence_quote.trim(),
			inferenceLevel,
			sessionId,
			userEntryId: matchedTurn.userEntryId,
		});
	}

	return verified;
}

/** Build the system prompt for Cloud DeepSeek non-thinking M1 Stateless Extractor. */
export function buildM1ExtractorSystemPrompt(): string {
	return [
		'你是 M1 核心用户画像无状态抽取器。从给定的用户对话轮次中提取关于用户本人的长期偏好、身份背景、工具栈、约束或阶段目标，输出严格 JSON `{ "signals": [...] }`。',
		"硬性规则：",
		'1. 默认 NOOP 优先；无明确长期价值直接返回 `{ "signals": [] }`。',
		"2. 字段顺序：`evidence_quote` 必须放在第一字段，且必须逐字摘自 `<user>` 原文（严禁从 `<prev_assistant_context>` 或想象中摘录）。",
		"3. 每条信号包含字段：`evidence_quote`（string）、`turn_entry_id`（string）、`action`（`OBSERVE_FACT` | `CLOSURE_EVENT` | `REVOKE_INTENT` | `NOOP`）、`attribution`（`user_self_fact` | `hypothetical_or_roleplay` | `third_party_or_material` | `ephemeral_task`）、`slot_key`（`identity_role` | `domain_tools` | `output_preference` | `hard_constraints` | `active_goals` | `unclassified_facts`）、`content`（<=80 Tokens）、`scope`（<=30 Tokens）、`relies_on_assistant_proposal`（boolean）、`has_explicit_trigger_phrase`（boolean）、`is_zero_hop_direct`（boolean）、`has_explicit_persistence_or_scope`（boolean）、`inference_level`（`explicit` | `inferred`）。",
		"4. attribution 仅在陈述用户本人事实时填 `user_self_fact`；假设/角色扮演、第三方资料、单次临时任务一律跳过。",
		"5. 显隐式三重铁律：仅当用户原话同时具备①显式持久/规范/身份触发词（如“以后都/统一用/永远禁止/我是一名.../我是...”）、②零跳直白表达、③明确范围或持久身份，且不依赖上一轮助手提议时，`inference_level` 才填 `explicit`（并将三项布尔标记置 true）；凡依赖助手提议确认或带推测色彩一律填 `inferred`。",
		'6. 若用户宣布某阶段目标已结束（如“面试结束了”），输出 `action: "CLOSURE_EVENT"`；若用户要求删除之前记住的偏好，输出 `action: "REVOKE_INTENT"`。',
		'示例：输入 `<turn id="u1"><user>我是一名Java开发，平时主要做后端微服务</user></turn>` ->',
		'{"signals":[{"evidence_quote":"我是一名Java开发","turn_entry_id":"u1","action":"OBSERVE_FACT","attribution":"user_self_fact","slot_key":"identity_role","content":"Java 后端开发工程师，主要做后端微服务","scope":"全局默认","relies_on_assistant_proposal":false,"has_explicit_trigger_phrase":true,"is_zero_hop_direct":true,"has_explicit_persistence_or_scope":true,"inference_level":"explicit"}]}',
	].join("\n");
}

function extractJsonObjectFromLlmText(rawText: string): string {
	const trimmed = rawText.trim();
	const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
	const candidate = fenceMatch?.[1]?.trim() ?? trimmed;
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	if (start >= 0 && end > start) {
		return candidate.slice(start, end + 1);
	}
	return candidate;
}

/**
 * Create the default cloud M1 profile extractor backed by `models.asyncCloud` (`deepseek-chat` non-thinking).
 */
export function createCloudM1ProfileExtractor(deps: {
	modelRouter: ModelRouter;
	credentialStore: CredentialStore;
	config: AssistantConfig;
}): ProfileExtractorLlmFn {
	return async (turns) => {
		const asyncCfg = deps.config.models.asyncCloud;
		const primaryCfg = deps.config.models.primary;
		const apiKey = deps.credentialStore.resolve({
			credentialRef: asyncCfg.credentialRef ?? primaryCfg.credentialRef,
			fallbackEnvVar: deps.config.models.main.apiKeyEnv ?? "DEEPSEEK_API_KEY",
			provider: asyncCfg.provider,
		});

		const userPayload = turns
			.map((t) => {
				const parts = [`<turn id="${t.userEntryId}">`];
				if (t.previousAssistantText) {
					parts.push(`<prev_assistant_context>${t.previousAssistantText.slice(0, 600)}</prev_assistant_context>`);
				}
				parts.push(`<user>${t.userText}</user>`, "</turn>");
				return parts.join("\n");
			})
			.join("\n\n");

		const resp = await deps.modelRouter.invokeAsyncNonThinking(
			{
				messages: [
					{ role: "system", content: buildM1ExtractorSystemPrompt() },
					{ role: "user", content: userPayload },
				],
				jsonMode: true,
				maxTokens: 1500,
			},
			{ apiKey },
		);

		try {
			const parsed = JSON.parse(extractJsonObjectFromLlmText(resp.content)) as { signals?: unknown };
			return Array.isArray(parsed.signals) ? (parsed.signals as RawExtractorSignalItem[]) : [];
		} catch {
			return [];
		}
	};
}

/** Execute M1 batch extraction over a session branch and advance `m1_profile` watermark. */
export async function runM1BatchExtraction(options: {
	sessionId: string;
	branchEntries: readonly SessionEntry[];
	stateDb: StateDatabase;
	invokeExtractor: ProfileExtractorLlmFn;
	contentMaxTokens?: number;
	scopeMaxTokens?: number;
}): Promise<{ signals: VerifiedProfileSignal[]; reviewedUserEntryIds: string[] }> {
	if (!options.stateDb.isMemoryEnabled()) {
		return { signals: [], reviewedUserEntryIds: [] };
	}

	const wm = options.stateDb.getWatermark(options.sessionId, "m1_profile");
	const reviewedSet = new Set<string>(wm?.reviewedEntries ?? []);
	const turns = collectUnreviewedM1TurnsFromBranch(options.branchEntries, reviewedSet);
	if (turns.length === 0) {
		return { signals: [], reviewedUserEntryIds: [] };
	}

	const batches = chunkM1TurnsIntoBatches(turns, M1_EXTRACT_BATCH_MAX_TOKENS);
	const allSignals: VerifiedProfileSignal[] = [];
	const newlyReviewed: string[] = [];

	for (const batch of batches) {
		const rawItems = await options.invokeExtractor(batch);
		const verified = validateAndFilterExtractedSignals(rawItems, batch, options.sessionId, {
			contentMaxTokens: options.contentMaxTokens,
			scopeMaxTokens: options.scopeMaxTokens,
		});
		allSignals.push(...verified);

		const batchIds = batch.map((t) => t.userEntryId);
		newlyReviewed.push(...batchIds);
		const leafId = options.branchEntries[options.branchEntries.length - 1]?.id ?? batchIds[batchIds.length - 1] ?? "";
		options.stateDb.upsertWatermark({
			sessionId: options.sessionId,
			pipeline: "m1_profile",
			branchLeafId: leafId,
			reviewedEntries: batchIds,
		});
	}

	return { signals: allSignals, reviewedUserEntryIds: newlyReviewed };
}

function extractCleanUserText(content: unknown): string {
	let raw = "";
	if (typeof content === "string") {
		raw = content;
	} else if (Array.isArray(content)) {
		raw = content
			.filter(
				(b): b is { type: "text"; text: string } =>
					typeof b === "object" && b !== null && (b as { type?: string }).type === "text",
			)
			.map((b) => b.text)
			.join("\n");
	}
	return raw.replace(/<agent_status>[\s\S]*?<\/agent_status>/g, "").trim();
}
