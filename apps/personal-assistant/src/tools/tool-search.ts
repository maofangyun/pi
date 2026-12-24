// Custom CN/EN BM25 `tool_search` for deferred external MCP tools ONLY (Section 4.2.1 & 4.2.2):
// - Exposed ONLY when >= 1 authorized external MCP server is configured
// - Node native `Intl.Segmenter("zh-CN")` + CN/EN stopwords + camelCase/punct splitting + bilingual `searchKeywords`
// - Single call default limit 5 (cap 8), session activation cap 20 (`TOOL_ACTIVATION_LIMIT`)
// - Honest DeepSeek Prompt Cache rebuild notification & trace flag (`cache_rebuild_reason: "tool_activation"`)
// - Per-runId consecutive empty-search soft breaker (2 misses -> namespaces, 3rd -> soft pause without failing task)
// - Reserves `ToolRanker` interface for Phase-2 L2 (`> 150` tools, `bge-m3` + RRF).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const TOOL_SEARCH_DEFAULT_LIMIT = 5;
export const TOOL_SEARCH_MAX_LIMIT = 8;
export const TOOL_SEARCH_SESSION_ACTIVATION_CAP = 20;
export const TOOL_SEARCH_EMPTY_BREAKER_THRESHOLD = 2;

export interface SearchableToolDocument {
	name: string;
	namespace: string;
	description: string;
	searchKeywords?: readonly string[];
}

/** Reserved L1/L2 ToolRanker interface (Phase-2 L2 plugs in `bge-m3` + RRF). */
export interface ToolRanker {
	rank(
		query: string,
		docs: readonly SearchableToolDocument[],
		options?: { namespace?: string; limit?: number },
	): Array<{ doc: SearchableToolDocument; score: number }>;
}

const CN_EN_STOPWORDS = new Set([
	"the",
	"a",
	"an",
	"to",
	"of",
	"for",
	"in",
	"on",
	"and",
	"or",
	"is",
	"are",
	"with",
	"tool",
	"get",
	"的",
	"了",
	"和",
	"与",
	"在",
	"是",
	"使用",
	"工具",
	"一个",
	"可以",
]);

const zhSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });

/** Tokenize mixed Chinese/English query or tool text with camelCase splitting & stopword removal. */
export function tokenizeToolSearchText(raw: string): string[] {
	// Split camelCase and snake/kebab/double-underscore delimiters first
	const expanded = raw
		.replace(/__/g, " ")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_./:-]+/g, " ")
		.toLowerCase();

	const tokens: string[] = [];
	for (const seg of zhSegmenter.segment(expanded)) {
		if (!seg.isWordLike) continue;
		const t = seg.segment.trim();
		if (!t || t.length === 0) continue;
		if (CN_EN_STOPWORDS.has(t)) continue;
		tokens.push(t);
	}
	return tokens;
}

/** Lightweight L1 CN/EN BM25 ranker with exact/prefix boost and bilingual local `searchKeywords`. */
export class BilingualBm25ToolRanker implements ToolRanker {
	private readonly minScore: number;

	constructor(minScore = 0.25) {
		this.minScore = minScore;
	}

	rank(
		query: string,
		docs: readonly SearchableToolDocument[],
		options: { namespace?: string; limit?: number } = {},
	): Array<{ doc: SearchableToolDocument; score: number }> {
		const filtered = options.namespace
			? docs.filter((d) => d.namespace.toLowerCase() === options.namespace!.toLowerCase())
			: docs;
		const qTokens = tokenizeToolSearchText(query);
		if (qTokens.length === 0 || filtered.length === 0) return [];

		const qLow = query.trim().toLowerCase();
		const tokenizedDocs = filtered.map((doc) => {
			const combined = [doc.name, doc.namespace, doc.description, ...(doc.searchKeywords ?? [])].join(" ");
			const tokens = tokenizeToolSearchText(combined);
			const freq = new Map<string, number>();
			for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
			return { doc, len: tokens.length, freq };
		});

		const avgDl = tokenizedDocs.reduce((sum, d) => sum + d.len, 0) / tokenizedDocs.length || 1;
		const df = new Map<string, number>();
		for (const qt of new Set(qTokens)) {
			let count = 0;
			for (const td of tokenizedDocs) {
				if ((td.freq.get(qt) ?? 0) > 0) count += 1;
			}
			df.set(qt, count);
		}

		const k1 = 1.5;
		const b = 0.75;
		const N = tokenizedDocs.length;
		const scored: Array<{ doc: SearchableToolDocument; score: number }> = [];

		for (const td of tokenizedDocs) {
			let score = 0;
			for (const qt of qTokens) {
				const tf = td.freq.get(qt) ?? 0;
				if (tf === 0) continue;
				const docFreq = df.get(qt) ?? 0;
				const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
				score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * td.len) / avgDl)));
			}
			// Exact / prefix boost on tool name or namespace
			const nameLow = td.doc.name.toLowerCase();
			if (nameLow === qLow) score += 4.0;
			else if (nameLow.includes(qLow) || td.doc.namespace.toLowerCase().includes(qLow)) score += 1.5;

			if (score >= this.minScore) {
				scored.push({ doc: td.doc, score });
			}
		}

		scored.sort((a, bItem) => bItem.score - a.score || a.doc.name.localeCompare(bItem.doc.name));
		const cap = Math.min(TOOL_SEARCH_MAX_LIMIT, Math.max(1, options.limit ?? TOOL_SEARCH_DEFAULT_LIMIT));
		return scored.slice(0, cap);
	}
}

const ToolSearchParams = Type.Object({
	query: Type.String({ description: "检索关键词（检索英文工具优先用英文或中英双语关键词）" }),
	options: Type.Optional(
		Type.Object({
			namespace: Type.Optional(Type.String({ description: "可选限定 MCP 命名空间" })),
			limit: Type.Optional(
				Type.Number({ description: "最多激活新工具数量，默认 5，上限 8", minimum: 1, maximum: 8 }),
			),
		}),
	),
});

export interface AttachToolSearchOptions {
	getCandidates: () => SearchableToolDocument[];
	isToolEnabled: (name: string) => boolean;
	getActiveRunId: () => string | undefined;
	onToolsActivated?: (newlyActivated: string[]) => void;
	ranker?: ToolRanker;
}

/** Register custom `tool_search` onto pi's ExtensionAPI (call ONLY when >= 1 authorized external MCP server exists!). */
export function attachToolSearchTool(
	pi: ExtensionAPI,
	options: AttachToolSearchOptions,
): {
	removeFromPool: (toolNames: readonly string[]) => void;
	resetSession: () => void;
	getActivatedCount: () => number;
} {
	const ranker = options.ranker ?? new BilingualBm25ToolRanker();
	const excludedFromPool = new Set<string>();
	const activatedInSession = new Set<string>();
	const emptyStreakByRun = new Map<string, number>();

	const resetSession = () => {
		activatedInSession.clear();
		emptyStreakByRun.clear();
	};

	const removeFromPool = (toolNames: readonly string[]) => {
		for (const name of toolNames) {
			excludedFromPool.add(name);
		}
	};

	pi.on("session_start", () => {
		resetSession();
	});

	pi.registerTool({
		name: "tool_search",
		label: "Tool Search (MCP)",
		description:
			"按需检索并延迟激活已授权外部 MCP 工具（默认 5 个，上限 8 个；会话累计上限 20 个）。注：激活新工具会触发一次 Prompt Cache 重建。",
		promptSnippet: "检索并按需激活延迟加载的外部 MCP 工具",
		executionMode: "parallel",
		parameters: ToolSearchParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const runId = options.getActiveRunId() ?? "run-default";
			const currentMisses = emptyStreakByRun.get(runId) ?? 0;

			// Soft circuit breaker on 3rd search attempt after 2 consecutive empty searches in same runId
			if (currentMisses >= TOOL_SEARCH_EMPTY_BREAKER_THRESHOLD) {
				const namespaces = [...new Set(options.getCandidates().map((d) => d.namespace))];
				return {
					content: [
						{
							type: "text",
							text: `本轮已连续 ${currentMisses} 次检索未命中新可激活 MCP 工具，已触发软熔断暂停本轮 tool_search（不判定任务失败）。可用命名空间：${namespaces.join(", ") || "(无)"}。请收敛方案或通过 request_human_input 询问用户。`,
						},
					],
					details: { softBreaker: true, namespaces },
				};
			}

			const pool = options
				.getCandidates()
				.filter((d) => !excludedFromPool.has(d.name) && options.isToolEnabled(d.name));
			const requestedLimit = Math.min(
				TOOL_SEARCH_MAX_LIMIT,
				Math.max(1, params.options?.limit ?? TOOL_SEARCH_DEFAULT_LIMIT),
			);
			const ranked = ranker.rank(params.query, pool, {
				namespace: params.options?.namespace,
				limit: TOOL_SEARCH_MAX_LIMIT,
			});

			const alreadyActive: string[] = [];
			const toActivate: string[] = [];
			for (const hit of ranked) {
				if (activatedInSession.has(hit.doc.name)) {
					alreadyActive.push(hit.doc.name);
					continue;
				}
				toActivate.push(hit.doc.name);
				if (toActivate.length >= requestedLimit) break;
			}

			if (toActivate.length === 0) {
				const nextMisses = currentMisses + 1;
				emptyStreakByRun.set(runId, nextMisses);
				const namespaces = [...new Set(pool.map((d) => d.namespace))];
				return {
					content: [
						{
							type: "text",
							text: `未找到新的可激活 MCP 工具（本轮连续未命中 ${nextMisses}/${TOOL_SEARCH_EMPTY_BREAKER_THRESHOLD}）。${alreadyActive.length > 0 ? `以下工具已处于激活态 (already_active)：${alreadyActive.join(", ")}。` : ""}可用命名空间：${namespaces.join(", ") || "(无)"}。`,
						},
					],
					details: { alreadyActive, newlyActivated: [], emptyStreak: nextMisses },
				};
			}

			if (activatedInSession.size + toActivate.length > TOOL_SEARCH_SESSION_ACTIVATION_CAP) {
				return {
					content: [
						{
							type: "text",
							text: `TOOL_ACTIVATION_LIMIT：本会话动态激活 MCP 工具数将超过硬上限 ${TOOL_SEARCH_SESSION_ACTIVATION_CAP}（当前已激活 ${activatedInSession.size}），请开启新会话继续。`,
						},
					],
					details: { code: "TOOL_ACTIVATION_LIMIT", currentActivated: activatedInSession.size },
				};
			}

			// Append-only via `pi.setActiveTools()` (never reorders existing tools!)
			const currentActive = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
			const nextActive = [...currentActive];
			for (const name of toActivate) {
				if (!nextActive.includes(name)) nextActive.push(name);
				activatedInSession.add(name);
			}
			if (typeof pi.setActiveTools === "function") {
				pi.setActiveTools(nextActive);
			}
			emptyStreakByRun.set(runId, 0);
			options.onToolsActivated?.(toActivate);

			if (ctx.hasUI) {
				ctx.ui.notify(
					`已激活 ${toActivate.length} 个 MCP 工具（${toActivate.join(", ")}），本轮将触发一次 Prompt Cache 重建。`,
					"info",
				);
			}

			return {
				content: [
					{
						type: "text",
						text: `已激活 ${toActivate.length} 个 MCP 工具：${toActivate.join(", ")}${alreadyActive.length > 0 ? `\n已激活（不占名额 already_active）：${alreadyActive.join(", ")}` : ""}\n[cache_rebuild_reason: tool_activation]`,
					},
				],
				details: {
					newlyActivated: toActivate,
					alreadyActive,
					cacheRebuildReason: "tool_activation",
				},
			};
		},
	});

	return {
		removeFromPool,
		resetSession,
		getActivatedCount: () => activatedInSession.size,
	};
}
