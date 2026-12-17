// Mixed CJK/ASCII weighted token estimator, head/tail boundary truncation, and C2 dual-threshold helpers.

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";

export interface ConversationTokenEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
}

/** Default C2 compaction ratio threshold (70% of context window). */
export const DEFAULT_C2_RATIO_THRESHOLD = 0.7;

/** Default C2 compaction absolute soft token threshold (60,000 tokens, configurable 16K-96K). */
export const DEFAULT_C2_MAX_SOFT_TOKENS = 60_000;

/** Hard safety window ratio (90% of context window) for fallback truncation. */
export const HARD_CONTEXT_WINDOW_RATIO = 0.9;

// Keep legacy constants exported so downstream tests/modules referencing them stay valid until migrated.
export const L2_COMPACT_THRESHOLD_RATIO = 0.62;
export const L3_COMPACT_THRESHOLD_RATIO = DEFAULT_C2_RATIO_THRESHOLD;

const CJK_TOKEN_WEIGHT = 1.2;
const ASCII_TOKEN_WEIGHT = 0.25;
const OTHER_NON_ASCII_WEIGHT = 0.75;
const IMAGE_FALLBACK_TOKENS = 1200;
const MESSAGE_OVERHEAD_TOKENS = 8;

/** Estimate token count for mixed Chinese/English text using CJK-weighted character classes. */
export function estimateTextTokens(text: string): number {
	if (text.length === 0) return 0;
	let weight = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		if (code <= 0x7f) {
			weight += ASCII_TOKEN_WEIGHT;
		} else if (isCjkCodePoint(code)) {
			weight += CJK_TOKEN_WEIGHT;
		} else {
			weight += OTHER_NON_ASCII_WEIGHT;
		}
	}
	return Math.ceil(weight);
}

/** Compute the C2 dual-threshold soft compaction trigger: min(contextWindow * ratio, maxSoftTokens). */
export function computeC2SoftThreshold(
	contextWindow: number,
	maxSoftTokens: number = DEFAULT_C2_MAX_SOFT_TOKENS,
	ratio: number = DEFAULT_C2_RATIO_THRESHOLD,
): number {
	const clampedSoft = Math.min(96_000, Math.max(16_000, Math.floor(maxSoftTokens)));
	const ratioTokens = Math.floor(Math.max(1, contextWindow) * ratio);
	return Math.max(1_000, Math.min(ratioTokens, clampedSoft));
}

/** Check whether estimated tokens reached the C2 dual-threshold trigger. */
export function shouldTriggerC2Compaction(
	estimatedTokens: number,
	contextWindow: number,
	maxSoftTokens: number = DEFAULT_C2_MAX_SOFT_TOKENS,
	ratio: number = DEFAULT_C2_RATIO_THRESHOLD,
): boolean {
	return estimatedTokens >= computeC2SoftThreshold(contextWindow, maxSoftTokens, ratio);
}

/** Legacy helper kept compatible with C2 threshold check. */
export function shouldTriggerCompaction(
	estimatedTokens: number,
	contextWindow: number,
	thresholdRatio: number,
): boolean {
	if (contextWindow <= 0) return false;
	return estimatedTokens >= Math.floor(contextWindow * thresholdRatio);
}

/**
 * Truncate text from head and tail within a CJK-estimated token budget,
 * snapping cleanly to paragraph or line boundaries when possible so sentences are not cut mid-token.
 */
export function truncateHeadTailByTokens(
	text: string,
	maxBudgetTokens: number,
	marker = "\n...[中间内容已省略]...\n",
): { text: string; truncated: boolean; originalTokens: number; finalTokens: number } {
	const originalTokens = estimateTextTokens(text);
	if (originalTokens <= maxBudgetTokens) {
		return { text, truncated: false, originalTokens, finalTokens: originalTokens };
	}
	const markerTokens = estimateTextTokens(marker);
	const usableTokens = Math.max(20, maxBudgetTokens - markerTokens);
	const halfBudget = Math.floor(usableTokens / 2);

	const chars = Array.from(text);
	let headWeight = 0;
	let headEnd = 0;
	for (let i = 0; i < chars.length; i++) {
		const w = charTokenWeight(chars[i] ?? "");
		if (Math.ceil(headWeight + w) > halfBudget) break;
		headWeight += w;
		headEnd = i + 1;
	}

	let tailWeight = 0;
	let tailStart = chars.length;
	for (let i = chars.length - 1; i >= headEnd; i--) {
		const w = charTokenWeight(chars[i] ?? "");
		if (Math.ceil(tailWeight + w) > usableTokens - Math.ceil(headWeight)) break;
		tailWeight += w;
		tailStart = i;
	}

	let headSlice = chars.slice(0, headEnd).join("");
	let tailSlice = chars.slice(tailStart).join("");

	// Snap to nearest line/paragraph boundary if one exists in the outer 35% of the slice
	const lastNewline = headSlice.lastIndexOf("\n");
	if (lastNewline >= Math.floor(headSlice.length * 0.65)) {
		headSlice = headSlice.slice(0, lastNewline);
	}
	const firstNewline = tailSlice.indexOf("\n");
	if (firstNewline >= 0 && firstNewline <= Math.floor(tailSlice.length * 0.35)) {
		tailSlice = tailSlice.slice(firstNewline + 1);
	}

	const combined = `${headSlice}${marker}${tailSlice}`;
	return {
		text: combined,
		truncated: true,
		originalTokens,
		finalTokens: estimateTextTokens(combined),
	};
}

/** Estimate tokens for a single AgentMessage including tool calls, thinking, and custom entries. */
export function estimateMessageTokens(message: AgentMessage): number {
	switch (message.role) {
		case "user": {
			if (typeof message.content === "string") {
				return MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.content);
			}
			return MESSAGE_OVERHEAD_TOKENS + estimateContentBlocks(message.content);
		}
		case "assistant": {
			let tokens = MESSAGE_OVERHEAD_TOKENS;
			for (const block of message.content) {
				if (block.type === "text") {
					tokens += estimateTextTokens(block.text);
				} else if (block.type === "thinking") {
					tokens += estimateTextTokens(block.thinking);
				} else if (block.type === "toolCall") {
					tokens += estimateTextTokens(block.name) + estimateTextTokens(JSON.stringify(block.arguments));
				}
			}
			return tokens;
		}
		case "toolResult": {
			return MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.toolName) + estimateContentBlocks(message.content);
		}
		case "custom": {
			const contentTokens =
				typeof message.content === "string"
					? estimateTextTokens(message.content)
					: estimateContentBlocks(message.content);
			return MESSAGE_OVERHEAD_TOKENS + contentTokens;
		}
		case "compactionSummary":
		case "branchSummary": {
			return MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.summary);
		}
		case "bashExecution": {
			return MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.command) + estimateTextTokens(message.output);
		}
		default: {
			return MESSAGE_OVERHEAD_TOKENS;
		}
	}
}

/**
 * Estimate active conversation tokens by anchoring on the latest valid assistant usage
 * and adding CJK-weighted estimates for trailing messages since that usage.
 */
export function estimateConversationTokens(messages: readonly AgentMessage[]): ConversationTokenEstimate {
	let lastUsageIndex: number | null = null;
	let usageTokens = 0;

	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!msg || msg.role !== "assistant") continue;
		const assistant = msg as AssistantMessage;
		if (assistant.stopReason === "aborted" || assistant.stopReason === "error") continue;
		const total = extractTotalTokens(assistant.usage);
		if (total > 0) {
			lastUsageIndex = i;
			usageTokens = total;
			break;
		}
	}

	const startIndex = lastUsageIndex === null ? 0 : lastUsageIndex + 1;
	let trailingTokens = 0;
	for (let i = startIndex; i < messages.length; i++) {
		const msg = messages[i];
		if (msg) {
			trailingTokens += estimateMessageTokens(msg);
		}
	}

	return {
		tokens: usageTokens + trailingTokens,
		usageTokens,
		trailingTokens,
		lastUsageIndex,
	};
}

function extractTotalTokens(usage: Usage): number {
	if (usage.totalTokens > 0) return usage.totalTokens;
	return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function estimateContentBlocks(
	blocks: ReadonlyArray<{ type: string; text?: string }>,
): number {
	let tokens = 0;
	for (const block of blocks) {
		if (block.type === "text" && typeof block.text === "string") {
			tokens += estimateTextTokens(block.text);
		} else if (block.type === "image") {
			tokens += IMAGE_FALLBACK_TOKENS;
		}
	}
	return tokens;
}

function charTokenWeight(ch: string): number {
	const code = ch.codePointAt(0) ?? 0;
	if (code <= 0x7f) return ASCII_TOKEN_WEIGHT;
	if (isCjkCodePoint(code)) return CJK_TOKEN_WEIGHT;
	return OTHER_NON_ASCII_WEIGHT;
}

function isCjkCodePoint(code: number): boolean {
	return (
		(code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
		(code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
		(code >= 0x3000 && code <= 0x303f) || // CJK Symbols and Punctuation
		(code >= 0xff00 && code <= 0xffef) || // Halfwidth and Fullwidth Forms
		(code >= 0x3040 && code <= 0x30ff) || // Hiragana & Katakana
		(code >= 0xac00 && code <= 0xd7af) || // Hangul Syllables
		(code >= 0x20000 && code <= 0x2a6df) // CJK Extension B
	);
}
