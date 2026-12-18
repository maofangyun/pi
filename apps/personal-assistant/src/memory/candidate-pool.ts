// M1 Candidate Observation Pool (`state.sqlite` `profile_candidates`):
// Top-10 coarse pre-screening, 3-session + >=2-day deterministic promotion, 30-day retention, and CLOSURE_EVENT cleanup.

import type { ProfileCandidateRow, StateDatabase } from "../runtime/state-db.ts";
import { generateUlid } from "../runtime/ulid.ts";
import { normalizeProfileComparisonText, type ProfileSlotKey } from "./profile-store.ts";

export interface ObservedInferredFactInput {
	slotKey: ProfileSlotKey;
	content: string;
	scope?: string;
	backstory?: string;
	evidenceQuote: string;
	sessionId: string;
	now?: Date;
}

export interface CandidatePoolPolicy {
	promoteMinSessions: number;
	promoteMinSpanDays: number;
	retentionDays: number;
}

export const DEFAULT_CANDIDATE_POOL_POLICY: CandidatePoolPolicy = {
	promoteMinSessions: 3,
	promoteMinSpanDays: 2,
	retentionDays: 30,
};

export type CandidateMergeJudge = (params: {
	slotKey: ProfileSlotKey;
	incomingContent: string;
	topCandidates: readonly ProfileCandidateRow[];
}) => Promise<{ matchedCandidateId: string | null; refinedContent?: string }>;

/** Compute character-bigram Dice similarity `[0, 1]` for fast Top-10 coarse pre-screening in the same slot. */
export function computeTextOverlapScore(normA: string, normB: string): number {
	if (!normA || !normB) return 0;
	if (normA === normB) return 1;
	if (normA.includes(normB) || normB.includes(normA)) return 0.9;
	if (normA.length < 2 || normB.length < 2) return 0;

	const bigramsA = new Set<string>();
	for (let i = 0; i < normA.length - 1; i++) {
		bigramsA.add(normA.slice(i, i + 2));
	}
	const bigramsB = new Set<string>();
	for (let i = 0; i < normB.length - 1; i++) {
		bigramsB.add(normB.slice(i, i + 2));
	}
	let inter = 0;
	for (const bg of bigramsA) {
		if (bigramsB.has(bg)) inter += 1;
	}
	return (2 * inter) / (bigramsA.size + bigramsB.size);
}

/**
 * M1 `inferred` Candidate Pool Manager (`state/state.sqlite` `profile_candidates` table):
 * - Coarse pre-screens Top-10 pending candidates in the same `slot_key` before optional LLM semantic merge
 * - Promotes deterministically ONLY when `distinct_sessions >= 3` AND `(lastSeenAt - firstSeenAt) >= 2 days`
 * - Cleans up unpromoted candidates older than 30 days
 * - Closes matching pending candidates immediately on `CLOSURE_EVENT`.
 */
export class ProfileCandidatePool {
	private readonly stateDb: StateDatabase;
	private readonly policy: CandidatePoolPolicy;

	constructor(stateDb: StateDatabase, policy: Partial<CandidatePoolPolicy> = {}) {
		this.stateDb = stateDb;
		this.policy = { ...DEFAULT_CANDIDATE_POOL_POLICY, ...policy };
	}

	/** Screen Top-10 most similar `pending` candidates in the same `slotKey` so LLM merge context never explodes. */
	screenTop10Candidates(
		slotKey: ProfileSlotKey,
		incomingContent: string,
	): Array<{ candidate: ProfileCandidateRow; score: number }> {
		const normIncoming = normalizeProfileComparisonText(incomingContent);
		const pending = this.stateDb.listProfileCandidates({ slotKey, status: "pending" });
		return pending
			.map((cand) => ({
				candidate: cand,
				score: computeTextOverlapScore(normIncoming, cand.normalizedContent),
			}))
			.sort((a, b) => b.score - a.score || b.candidate.lastSeenAt.localeCompare(a.candidate.lastSeenAt))
			.slice(0, 10);
	}

	/**
	 * Observe a new `inferred` signal:
	 * Merges into existing candidate (via high text similarity `>= 0.72` or optional cloud non-thinking `mergeJudge` over Top-10),
	 * increments `distinct_sessions` ONLY for new `sessionId`s, and checks the `3 sessions + >= 2 days` promotion gate!
	 */
	async observeInferred(
		input: ObservedInferredFactInput,
		mergeJudge?: CandidateMergeJudge,
	): Promise<{ candidate: ProfileCandidateRow; promoted: boolean }> {
		const now = input.now ?? new Date();
		const nowIso = now.toISOString();
		this.pruneExpired(now);

		const normIncoming = normalizeProfileComparisonText(input.content);
		const top10 = this.screenTop10Candidates(input.slotKey, input.content);

		let matched: ProfileCandidateRow | undefined;
		let refinedContent: string | undefined;

		if (top10[0] && top10[0].score >= 0.72) {
			matched = top10[0].candidate;
		} else if (mergeJudge && top10.length > 0) {
			const judged = await mergeJudge({
				slotKey: input.slotKey,
				incomingContent: input.content,
				topCandidates: top10.map((x) => x.candidate),
			});
			if (judged.matchedCandidateId) {
				matched = top10.find((x) => x.candidate.candidateId === judged.matchedCandidateId)?.candidate;
				refinedContent = judged.refinedContent;
			}
		}

		if (!matched) {
			const created: ProfileCandidateRow = {
				candidateId: generateUlid("cand", now.getTime()),
				slotKey: input.slotKey,
				normalizedContent: normIncoming,
				content: input.content.trim(),
				scope: input.scope?.trim() ?? null,
				backstory: input.backstory?.trim() ?? null,
				distinctSessions: 1,
				sessionIds: [input.sessionId],
				evidenceQuotes: [{ quote: input.evidenceQuote, session_id: input.sessionId }],
				firstSeenAt: nowIso,
				lastSeenAt: nowIso,
				status: "pending",
			};
			this.stateDb.upsertProfileCandidate(created);
			return { candidate: created, promoted: false };
		}

		const nextSessionIds = matched.sessionIds.includes(input.sessionId)
			? [...matched.sessionIds]
			: [...matched.sessionIds, input.sessionId];
		// Never regress distinctSessions if an earlier session was deleted (sessionIds array + monotonic max)
		const distinctSessions = Math.max(
			matched.distinctSessions + (matched.sessionIds.includes(input.sessionId) ? 0 : 1),
			nextSessionIds.length,
		);
		const nextQuotes = [...matched.evidenceQuotes];
		if (!nextQuotes.some((q) => q.quote === input.evidenceQuote && q.session_id === input.sessionId)) {
			nextQuotes.push({ quote: input.evidenceQuote, session_id: input.sessionId });
		}

		const content = refinedContent?.trim() || matched.content;
		const updated: ProfileCandidateRow = {
			...matched,
			content,
			normalizedContent: normalizeProfileComparisonText(content),
			scope: input.scope?.trim() ?? matched.scope,
			backstory: input.backstory?.trim() ?? matched.backstory,
			distinctSessions,
			sessionIds: nextSessionIds,
			evidenceQuotes: nextQuotes,
			lastSeenAt: nowIso,
		};

		const promoted = this.meetsPromotionGate(updated);
		if (promoted) {
			updated.status = "promoted";
		}
		this.stateDb.upsertProfileCandidate(updated);
		return { candidate: updated, promoted };
	}

	/** Check deterministic promotion gate: `distinct_sessions >= 3` AND `(lastSeenAt - firstSeenAt) >= 2 days`. */
	meetsPromotionGate(
		candidate: Pick<ProfileCandidateRow, "distinctSessions" | "firstSeenAt" | "lastSeenAt" | "status">,
	): boolean {
		if (candidate.status === "closed" || candidate.status === "suppressed") return false;
		if (candidate.distinctSessions < this.policy.promoteMinSessions) return false;
		const firstMs = Date.parse(candidate.firstSeenAt);
		const lastMs = Date.parse(candidate.lastSeenAt);
		if (Number.isNaN(firstMs) || Number.isNaN(lastMs)) return false;
		const spanDays = (lastMs - firstMs) / (24 * 3600 * 1000);
		return spanDays >= this.policy.promoteMinSpanDays;
	}

	/** Close matching unpromoted candidates on `CLOSURE_EVENT` or `profile_revoke` so ended goals never promote later! */
	closeMatchingCandidates(
		keywordOrContent: string,
		options: { slotKey?: ProfileSlotKey; status?: "closed" | "suppressed" } = {},
	): ProfileCandidateRow[] {
		const targetNorm = normalizeProfileComparisonText(keywordOrContent);
		if (!targetNorm) return [];
		const targetStatus = options.status ?? "closed";
		const pending = this.stateDb.listProfileCandidates({ slotKey: options.slotKey, status: "pending" });
		const closed: ProfileCandidateRow[] = [];

		const extractGoalKeywords = (normText: string): string[] => {
			const segs = [...new Intl.Segmenter("zh-CN", { granularity: "word" }).segment(normText)];
			const ignore = new Set(["已经", "结束", "完成", "准备", "最近", "目前", "正在", "阶段", "项目", "目标"]);
			return segs
				.filter((s) => s.isWordLike && s.segment.length >= 2 && !ignore.has(s.segment))
				.map((s) => s.segment);
		};
		const targetWords = extractGoalKeywords(targetNorm);

		for (const cand of pending) {
			const overlap = computeTextOverlapScore(targetNorm, cand.normalizedContent);
			const sharedKeyword = targetWords.some((w) => cand.normalizedContent.includes(w));
			if (
				overlap >= 0.45 ||
				cand.normalizedContent.includes(targetNorm) ||
				targetNorm.includes(cand.normalizedContent) ||
				(options.slotKey === "active_goals" && sharedKeyword)
			) {
				this.stateDb.updateCandidateStatus(cand.candidateId, targetStatus);
				closed.push({ ...cand, status: targetStatus });
			}
		}
		return closed;
	}

	/** Delete pending candidates inactive for more than `retentionDays` (default 30 days). */
	pruneExpired(now = new Date()): number {
		const cutoffMs = now.getTime() - this.policy.retentionDays * 24 * 3600 * 1000;
		return this.stateDb.pruneExpiredCandidates(new Date(cutoffMs).toISOString());
	}
}
