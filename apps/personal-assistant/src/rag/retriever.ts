// 5-Step Hybrid Knowledge Retrieval Pipeline (Section 3.3.3, Data Model §19):
// 1. Metadata filter (`type: "all" | "note" | "raw_doc" | "experience"`, `dir`, `tags`; active-only `experience` with zero time decay)
// 2. Dual recall: FTS5 Top-30 (`OR` + `bm25()`) + `sqlite-vec` Top-30 (`bge-m3` 1024-dim, oversampling 30->120 on filter; offline -> `degraded: "fts_only"`)
// 3. Local weighted RRF (`k = 60`, exact lexical boost `0.7 / 0.3`) -> Top-20
// 4. Domestic Cloud Rerank with **3000ms hard timeout** & silent fallback to local RRF (`top_k = 6` default, hard cap `12`)
// 5. Same-document contiguous chunk merge + **single-doc & `source_doc` (`string | string[]`) homologous cluster seat cap (`<= ceil(top_k / 3)`, default 2)**!

import type {
	KnowledgeDatabase,
	KnowledgeMetadataFilter,
	ScoredKnowledgeChunk,
	StoredKnowledgeChunk,
} from "./knowledge-db.ts";
import type { KnowledgeDocType } from "./parser.ts";
import { buildSafeOrFtsMatchQuery } from "./sqlite-vec-engine.ts";

export type RetrievalMode = "bm25" | "vector" | "hybrid" | "hybrid_rerank";

export interface CloudRerankResultItem {
	index: number;
	score: number;
}

export type CloudRerankInvoker = (params: {
	query: string;
	documents: readonly string[];
	topN: number;
	timeoutMs: number;
}) => Promise<CloudRerankResultItem[]>;

export interface RetrieveOptions {
	query: string;
	filter?: KnowledgeMetadataFilter;
	/** Default `6`, hard cap `12` (Section 3.3.3). */
	topK?: number;
	bm25TopN?: number;
	vectorTopN?: number;
	rrfTopN?: number;
	rrfK?: number;
	useReranker?: boolean;
	rerankTimeoutMs?: number;
	/** Optional ablation mode override (`bm25` | `vector` | `hybrid` | `hybrid_rerank` for M7 RAG eval). */
	mode?: RetrievalMode;
}

export interface RetrievedHit {
	chunkIds: string[];
	docPath: string;
	docType: KnowledgeDocType;
	/** Legacy alias matching `docType` for downstream evaluation scripts. */
	sourceType: KnowledgeDocType;
	title: string;
	section: string;
	pageRange: [number, number] | null;
	pageRangeRaw: string | null;
	totalPages: number | null;
	tags: string[];
	docDate: string;
	sourceDocs: string[];
	contextPrefix: string;
	content: string;
	score: number;
	bm25Rank?: number;
	vectorRank?: number;
	rerankScore?: number;
}

export interface RetrieveResult {
	query: string;
	mode: RetrievalMode;
	isExactQuery: boolean;
	weights: { bm25: number; vector: number };
	hits: RetrievedHit[];
	latencyMs: number;
	rerankerApplied: boolean;
	degraded?: "fts_only";
	warnings: string[];
}

export const DEFAULT_RRF_K = 60;
export const DEFAULT_RECALL_TOP_N = 30;
export const DEFAULT_RRF_POOL_SIZE = 20;
export const DEFAULT_FINAL_TOP_K = 6;
export const HARD_MAX_TOP_K = 12;
export const HARD_RERANK_TIMEOUT_MS = 3000;

/**
 * Build an OpenAI/SiliconFlow/Bailian-compatible HTTP Cloud Rerank invoker with hard `AbortSignal.timeout(3000)`.
 */
export function createHttpCloudRerankInvoker(params: {
	baseUrl: string;
	modelId: string;
	getApiKey: () => string | undefined;
	fetchFn?: typeof fetch;
}): CloudRerankInvoker {
	return async ({ query, documents, topN, timeoutMs }) => {
		const apiKey = params.getApiKey()?.trim();
		if (!apiKey || !params.baseUrl.trim()) {
			return [];
		}
		const fetchImpl = params.fetchFn ?? fetch;
		const cleanBase = params.baseUrl.replace(/\/+$/, "");
		const url = cleanBase.endsWith("/rerank") ? cleanBase : `${cleanBase}/rerank`;

		const effectiveTimeout = Math.min(HARD_RERANK_TIMEOUT_MS, Math.max(200, timeoutMs));
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), effectiveTimeout);

		try {
			const resp = await fetchImpl(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify({
					model: params.modelId,
					query,
					documents,
					top_n: topN,
				}),
				signal: controller.signal,
			});
			if (!resp.ok) {
				return [];
			}
			const json = (await resp.json()) as {
				results?: Array<{ index?: number; relevance_score?: number; score?: number }>;
			};
			if (!Array.isArray(json.results)) return [];
			return json.results
				.filter(
					(r): r is { index: number; relevance_score?: number; score?: number } => typeof r.index === "number",
				)
				.map((r) => ({
					index: r.index,
					score: Number(r.relevance_score ?? r.score ?? 0),
				}));
		} finally {
			clearTimeout(timer);
		}
	};
}

/** Detect whether a query carries exact paths, code symbols, quoted phrases, or alphanumeric IDs (`0.7 / 0.3` BM25 tilt). */
export function isExactLexicalQuery(query: string): boolean {
	if (/["“”'‘’`].+["“”'‘’`]/.test(query)) return true;
	if (/(?:[A-Za-z0-9_-]+\/)+[A-Za-z0-9_.-]+/.test(query)) return true;
	if (/[A-Za-z]+-[0-9]+|[A-Z]{2,}_[A-Z0-9_]+/.test(query)) return true;
	if (/\.[a-z]{2,5}\b/i.test(query)) return true;
	return false;
}

/** Weighted Reciprocal Rank Fusion (`k = 60`). */
export function fuseWithRrf(
	bm25Hits: readonly ScoredKnowledgeChunk[],
	vectorHits: readonly ScoredKnowledgeChunk[],
	options: { k?: number; bm25Weight: number; vectorWeight: number; topN?: number },
): Array<{ chunk: StoredKnowledgeChunk; score: number; bm25Rank?: number; vectorRank?: number; rerankScore?: number }> {
	const k = options.k ?? DEFAULT_RRF_K;
	const topN = options.topN ?? DEFAULT_RRF_POOL_SIZE;

	const fused = new Map<
		string,
		{ chunk: StoredKnowledgeChunk; score: number; bm25Rank?: number; vectorRank?: number }
	>();

	for (let i = 0; i < bm25Hits.length; i++) {
		const rank = i + 1;
		const hit = bm25Hits[i]!;
		const contribution = options.bm25Weight / (k + rank);
		const existing = fused.get(hit.chunk.chunkId);
		if (existing) {
			existing.score += contribution;
			existing.bm25Rank = rank;
		} else {
			fused.set(hit.chunk.chunkId, {
				chunk: hit.chunk,
				score: contribution,
				bm25Rank: rank,
			});
		}
	}

	for (let i = 0; i < vectorHits.length; i++) {
		const rank = i + 1;
		const hit = vectorHits[i]!;
		const contribution = options.vectorWeight / (k + rank);
		const existing = fused.get(hit.chunk.chunkId);
		if (existing) {
			existing.score += contribution;
			existing.vectorRank = rank;
		} else {
			fused.set(hit.chunk.chunkId, {
				chunk: hit.chunk,
				score: contribution,
				vectorRank: rank,
			});
		}
	}

	return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, topN);
}

/**
 * Merge adjacent chunk hits (`Math.abs(seqA - seqB) === 1`) from the same document and section,
 * preserving highest rank position and expanding `pageRange`.
 */
export function mergeAdjacentKnowledgeHits(
	candidates: ReadonlyArray<{
		chunk: StoredKnowledgeChunk;
		score: number;
		bm25Rank?: number;
		vectorRank?: number;
		rerankScore?: number;
	}>,
): RetrievedHit[] {
	const merged: Array<{
		chunkIds: string[];
		docPath: string;
		docType: KnowledgeDocType;
		title: string;
		section: string;
		pageStart: number | null;
		pageEnd: number | null;
		totalPages: number | null;
		tags: string[];
		docDate: string;
		sourceDocs: string[];
		contextPrefix: string;
		parts: Array<{ seq: number; content: string }>;
		score: number;
		bm25Rank?: number;
		vectorRank?: number;
		rerankScore?: number;
	}> = [];

	for (const item of candidates) {
		const c = item.chunk;
		const parsedPage = parsePageRangeTuple(c.pageRange);

		const target =
			c.docType !== "experience"
				? merged.find(
						(m) =>
							m.docPath === c.path &&
							m.section === c.section &&
							m.parts.some((p) => Math.abs(p.seq - c.seq) === 1),
					)
				: undefined;

		if (target) {
			target.chunkIds.push(c.chunkId);
			target.parts.push({ seq: c.seq, content: c.contentRaw });
			target.parts.sort((a, b) => a.seq - b.seq);
			target.score = Math.max(target.score, item.score);
			if (parsedPage) {
				target.pageStart = target.pageStart === null ? parsedPage[0] : Math.min(target.pageStart, parsedPage[0]);
				target.pageEnd = target.pageEnd === null ? parsedPage[1] : Math.max(target.pageEnd, parsedPage[1]);
			}
		} else {
			merged.push({
				chunkIds: [c.chunkId],
				docPath: c.path,
				docType: c.docType,
				title: c.title,
				section: c.section,
				pageStart: parsedPage ? parsedPage[0] : null,
				pageEnd: parsedPage ? parsedPage[1] : null,
				totalPages: c.totalPages,
				tags: [...c.tags],
				docDate: c.docDate,
				sourceDocs: [...c.sourceDocs],
				contextPrefix: c.structPrefix,
				parts: [{ seq: c.seq, content: c.contentRaw }],
				score: item.score,
				bm25Rank: item.bm25Rank,
				vectorRank: item.vectorRank,
				rerankScore: item.rerankScore,
			});
		}
	}

	return merged.map((m) => {
		const pageRange: [number, number] | null =
			m.pageStart !== null && m.pageEnd !== null ? [m.pageStart, m.pageEnd] : null;
		const pageRangeRaw = pageRange
			? pageRange[0] === pageRange[1]
				? `${pageRange[0]}`
				: `${pageRange[0]}-${pageRange[1]}`
			: null;
		return {
			chunkIds: m.chunkIds,
			docPath: m.docPath,
			docType: m.docType,
			sourceType: m.docType,
			title: m.title,
			section: m.section,
			pageRange,
			pageRangeRaw,
			totalPages: m.totalPages,
			tags: m.tags,
			docDate: m.docDate,
			sourceDocs: m.sourceDocs,
			contextPrefix: m.contextPrefix,
			content: m.parts.map((p) => p.content).join("\n\n"),
			score: m.score,
			...(m.bm25Rank !== undefined ? { bm25Rank: m.bm25Rank } : {}),
			...(m.vectorRank !== undefined ? { vectorRank: m.vectorRank } : {}),
			...(m.rerankScore !== undefined ? { rerankScore: m.rerankScore } : {}),
		};
	});
}

/**
 * Enforce single-document & homologous `source_doc` (`string | string[]`) cluster seat cap:
 * Any two hits sharing `docPath` or sharing any canonical `sourceDocs` path belong to the same homologous cluster
 * (connected components via Union-Find so multi-source notes link cleanly without order dependence!),
 * and each cluster may occupy at most `maxSeatsPerCluster = Math.max(1, Math.ceil(topK / 3))` seats (default `2` for `topK = 6`)!
 */
export function enforceSourceClusterSeatCap(hits: readonly RetrievedHit[], topK: number): RetrievedHit[] {
	if (hits.length === 0) return [];
	const maxSeatsPerCluster = Math.max(1, Math.ceil(topK / 3));

	// Build connected-component clusters over all keys (`docPath` + `sourceDocs`)
	const parent = new Map<string, string>();
	const find = (x: string): string => {
		let cur = x;
		while (parent.has(cur) && parent.get(cur) !== cur) {
			cur = parent.get(cur)!;
		}
		return cur;
	};
	const union = (a: string, b: string) => {
		const ra = find(a);
		const rb = find(b);
		if (ra !== rb) parent.set(rb, ra);
	};

	const hitPrimaryKeys: string[] = [];
	for (const hit of hits) {
		const selfKey = hit.docPath.replace(/\\/g, "/").toLowerCase();
		if (!parent.has(selfKey)) parent.set(selfKey, selfKey);
		for (const src of hit.sourceDocs) {
			const srcKey = src.replace(/\\/g, "/").toLowerCase();
			if (!srcKey) continue;
			if (!parent.has(srcKey)) parent.set(srcKey, srcKey);
			union(selfKey, srcKey);
		}
		hitPrimaryKeys.push(selfKey);
	}

	const clusterUsedSeats = new Map<string, number>();
	const selected: RetrievedHit[] = [];

	for (let i = 0; i < hits.length; i++) {
		if (selected.length >= topK) break;
		const hit = hits[i]!;
		const clusterId = find(hitPrimaryKeys[i]!);
		const used = clusterUsedSeats.get(clusterId) ?? 0;
		if (used >= maxSeatsPerCluster) {
			continue;
		}
		clusterUsedSeats.set(clusterId, used + 1);
		selected.push(hit);
	}

	return selected;
}

/**
 * 5-step Hybrid Knowledge Retriever over `KnowledgeDatabase`.
 */
export class HybridRetriever {
	private readonly db: KnowledgeDatabase;
	private queryEmbedFn?: (text: string) => Promise<Float32Array>;
	private rerankInvoker?: CloudRerankInvoker;

	constructor(
		db: KnowledgeDatabase,
		options: {
			queryEmbedFn?: (text: string) => Promise<Float32Array>;
			rerankInvoker?: CloudRerankInvoker;
		} = {},
	) {
		this.db = db;
		this.queryEmbedFn = options.queryEmbedFn;
		this.rerankInvoker = options.rerankInvoker;
	}

	setProviders(options: {
		queryEmbedFn?: (text: string) => Promise<Float32Array>;
		rerankInvoker?: CloudRerankInvoker;
	}): void {
		if (options.queryEmbedFn !== undefined) this.queryEmbedFn = options.queryEmbedFn;
		if (options.rerankInvoker !== undefined) this.rerankInvoker = options.rerankInvoker;
	}

	async retrieve(options: RetrieveOptions): Promise<RetrieveResult> {
		const startMs = performance.now();
		const warnings: string[] = [];
		const topK = Math.max(1, Math.min(HARD_MAX_TOP_K, options.topK ?? DEFAULT_FINAL_TOP_K));
		const bm25TopN = options.bm25TopN ?? DEFAULT_RECALL_TOP_N;
		const vectorTopN = options.vectorTopN ?? DEFAULT_RECALL_TOP_N;
		const rrfTopN = options.rrfTopN ?? DEFAULT_RRF_POOL_SIZE;

		const requestedMode: RetrievalMode = options.mode ?? (options.useReranker ? "hybrid_rerank" : "hybrid");
		const plan = buildSafeOrFtsMatchQuery(options.query);
		const exactQuery = plan.hasHighSpecificityLexicalAnchor || isExactLexicalQuery(options.query);

		let degraded: "fts_only" | undefined;
		if (this.db.isSignatureStale()) {
			warnings.push(this.db.getSignatureStaleReason() ?? "索引向量签名已过期，请运行 /reindex --full 重建。");
			if (requestedMode !== "bm25") {
				degraded = "fts_only";
			}
		}

		// Step 1 + 2: FTS5 Top-30 + `sqlite-vec` Top-30
		const bm25Hits = requestedMode === "vector" ? [] : this.db.searchFtsBm25(options.query, bm25TopN, options.filter);

		let vectorHits: ScoredKnowledgeChunk[] = [];
		if (requestedMode !== "bm25" && !degraded) {
			if (!this.queryEmbedFn) {
				degraded = "fts_only";
				warnings.push("本地 Ollama 向量通道未就绪，已自动降级为纯 FTS5 关键词检索 (degraded: fts_only)。");
			} else {
				try {
					const qVec = await this.queryEmbedFn(options.query);
					vectorHits = this.db.searchDenseVector(qVec, vectorTopN, options.filter);
				} catch (error) {
					degraded = "fts_only";
					warnings.push(
						`本地 Ollama bge-m3 离线或超时，已自动降级为纯 FTS5 检索：${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		}

		const weights =
			requestedMode === "bm25" || degraded === "fts_only"
				? { bm25: 1, vector: 0 }
				: requestedMode === "vector"
					? { bm25: 0, vector: 1 }
					: exactQuery
						? { bm25: 0.7, vector: 0.3 }
						: { bm25: 0.5, vector: 0.5 };

		// Step 3: Local RRF (`k = 60`) -> Top-20
		let candidates: Array<{
			chunk: StoredKnowledgeChunk;
			score: number;
			bm25Rank?: number;
			vectorRank?: number;
			rerankScore?: number;
		}>;

		if (requestedMode === "bm25" || degraded === "fts_only") {
			candidates = bm25Hits.slice(0, rrfTopN).map((hit, idx) => ({
				chunk: hit.chunk,
				score: 1 / ((options.rrfK ?? DEFAULT_RRF_K) + idx + 1),
				bm25Rank: idx + 1,
			}));
		} else if (requestedMode === "vector") {
			candidates = vectorHits.slice(0, rrfTopN).map((hit, idx) => ({
				chunk: hit.chunk,
				score: hit.score,
				vectorRank: idx + 1,
			}));
		} else {
			candidates = fuseWithRrf(bm25Hits, vectorHits, {
				k: options.rrfK ?? DEFAULT_RRF_K,
				bm25Weight: weights.bm25,
				vectorWeight: weights.vector,
				topN: rrfTopN,
			});
		}

		// Step 4: Domestic Cloud Rerank with 3000ms hard timeout & silent fallback to local RRF
		let rerankerApplied = false;
		const shouldTryRerank =
			(requestedMode === "hybrid_rerank" || options.useReranker === true) &&
			this.rerankInvoker !== undefined &&
			candidates.length > 1;

		if (shouldTryRerank && this.rerankInvoker) {
			const timeoutMs = Math.min(
				HARD_RERANK_TIMEOUT_MS,
				Math.max(200, options.rerankTimeoutMs ?? HARD_RERANK_TIMEOUT_MS),
			);
			try {
				const reranked = await withHardTimeout(
					this.rerankInvoker({
						query: options.query,
						documents: candidates.map((c) => `${c.chunk.structPrefix}\n${c.chunk.contentRaw}`),
						topN: candidates.length,
						timeoutMs,
					}),
					timeoutMs,
				);
				if (reranked.length > 0) {
					const reordered: typeof candidates = [];
					const seenIdx = new Set<number>();
					for (const item of [...reranked].sort((a, b) => b.score - a.score)) {
						const orig = candidates[item.index];
						if (!orig || seenIdx.has(item.index)) continue;
						seenIdx.add(item.index);
						reordered.push({
							...orig,
							score: item.score,
							rerankScore: item.score,
						});
					}
					for (let i = 0; i < candidates.length; i++) {
						if (!seenIdx.has(i)) reordered.push(candidates[i]!);
					}
					candidates = reordered;
					rerankerApplied = true;
				}
			} catch {
				// Silent fallback to local RRF Top-20 order on >3000ms timeout or transient cloud error!
			}
		}

		// Step 5: Merge adjacent chunks from same document + single-doc & `source_doc` cluster seat cap!
		const merged = mergeAdjacentKnowledgeHits(candidates);
		const capped = enforceSourceClusterSeatCap(merged, topK);

		return {
			query: options.query,
			mode: requestedMode,
			isExactQuery: exactQuery,
			weights,
			hits: capped,
			latencyMs: Math.round((performance.now() - startMs) * 100) / 100,
			rerankerApplied,
			...(degraded ? { degraded } : {}),
			warnings,
		};
	}
}

/** Format retrieval hits with citation-ready provenance (`[来源: path#章节]` / `[来源: path#p12-14]`). */
export function formatRetrievedHits(result: RetrieveResult): string {
	if (result.hits.length === 0) {
		const degSuffix = result.degraded === "fts_only" ? "（当前处于纯 FTS5 降级模式）" : "";
		return `未检索到与 "${result.query}" 相关的知识库条目${degSuffix}。`;
	}

	const degBadge = result.degraded === "fts_only" ? ", degraded=fts_only" : "";
	const rerankBadge = result.rerankerApplied ? ", rerank=cloud" : "";
	const header = `检索命中 ${result.hits.length} 条结果（mode=${result.mode}${degBadge}${rerankBadge}, ${result.latencyMs}ms）：`;

	const blocks = result.hits.map((hit, idx) => {
		const pageAnchor = hit.pageRange
			? hit.pageRange[0] === hit.pageRange[1]
				? `#p${hit.pageRange[0]}`
				: `#p${hit.pageRange[0]}-${hit.pageRange[1]}`
			: hit.section
				? `#${hit.section.split(" > ").pop() ?? hit.section}`
				: "";
		return [
			`${idx + 1}. [${hit.docType}] ${hit.docPath}${pageAnchor} | 章节: ${hit.section}`,
			`   结构前缀: ${hit.contextPrefix}`,
			`   推荐引用锚点: [来源: ${hit.docPath}${pageAnchor}]`,
			`   ${hit.content.replace(/\n/g, "\n   ")}`,
		].join("\n");
	});

	const warningBlock = result.warnings.length > 0 ? `\n\n[提示] ${result.warnings.join("；")}` : "";
	return `${header}\n\n${blocks.join("\n\n")}${warningBlock}`;
}

function parsePageRangeTuple(raw: string | null): [number, number] | null {
	if (!raw) return null;
	const m = /^(\d+)(?:-(\d+))?$/.exec(raw.trim());
	if (!m) return null;
	const start = Number.parseInt(m[1]!, 10);
	const end = m[2] ? Number.parseInt(m[2], 10) : start;
	return [start, Math.max(start, end)];
}

function withHardTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
	return new Promise<T>((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => rejectPromise(new Error(`rerank_timeout_${timeoutMs}ms`)), timeoutMs);
		promise.then(
			(val) => {
				clearTimeout(timer);
				resolvePromise(val);
			},
			(err) => {
				clearTimeout(timer);
				rejectPromise(err);
			},
		);
	});
}
