// M2 Episode Boundary Distillation (12K chunking: <= 2K background + <= 10K delta, LCA fork watermark `e2`),
// startup missed-session patrol (`active_sessions` lease-aware), and `concurrency = 1` distill_jobs worker
// with independent 429 / foreground-yield backoff and <= 3 business-failure dead-lettering (PA-MEM-07, PA-MEM-06).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseSessionEntries, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AssistantConfig } from "../config.ts";
import { estimateTextTokens } from "../context/token-estimator.ts";
import { AssistantError } from "../errors.ts";
import type { AsyncCloudBackoffCoordinator, ModelRouter } from "../runtime/model-router.ts";
import type { DistillJobRow, StateDatabase } from "../runtime/state-db.ts";
import { generateUlid } from "../runtime/ulid.ts";
import type { ProcessLivenessChecker, WorkspaceWriterLock } from "../runtime/writer-lock.ts";
import { isProcessAlive } from "../runtime/writer-lock.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { commitKnowledgePaths } from "../workspace.ts";
import {
	buildEpisodeContextPrefix,
	type EpisodeConfidence,
	type EpisodeMemoryEvent,
	type EventStore,
} from "./event-store.ts";
import type { MaterializedEpisodeCard, MemoryIndexDatabase } from "./memory-index-db.ts";
import { type ProfileExtractorLlmFn, runM1BatchExtraction } from "./profile-extractor.ts";
import type { ProfileMerger } from "./profile-merger.ts";

export const M2_BACKGROUND_BUDGET_TOKENS = 2000;
export const M2_DELTA_BUDGET_TOKENS = 10_000;
export const M2_TOTAL_SLICE_MAX_TOKENS = 12_000;
export const DEFAULT_STARTUP_PATROL_IDLE_MS = 30 * 60_000;

export interface M2DistillSlice {
	startEntryId: string;
	endEntryId: string;
	readOnlyBackgroundText: string;
	deltaTurnsText: string;
	reviewedEntryIds: string[];
}

export interface RawM2DistillDecision {
	op: "ADD" | "UPDATE" | "SUPERSEDE" | "NOOP";
	target_id?: string | null;
	topic?: string;
	summary?: string;
	confidence?: EpisodeConfidence;
	entities?: string[];
	decisions?: string[];
	open_loops?: string[];
	artifacts?: string[];
	expires_at?: string | null;
}

export type M2DistillLlmFn = (params: {
	readOnlyBackgroundText: string;
	deltaTurnsText: string;
	similarActiveCards: readonly MaterializedEpisodeCard[];
	projectKey: string | null;
	projectLabel: string | null;
}) => Promise<RawM2DistillDecision>;

interface UserTurnSpan {
	startEntryId: string;
	endEntryId: string;
	entryIds: string[];
	formattedText: string;
	tokens: number;
}

/**
 * Compute LCA fork point `e2` along `branchEntries` against `reviewedEntryIds`,
 * and slice undistilled turns after `e2` into ordered **12K chunks** (`<= 2,000T` read-only background + `<= 10,000T` delta),
 * folding any `untrustedExternalInput` turns to block prompt-injection memory poisoning!
 */
export function planM2DistillSlices(
	branchEntries: readonly SessionEntry[],
	reviewedEntryIds: ReadonlySet<string>,
	budgets: { backgroundMaxTokens?: number; deltaMaxTokens?: number } = {},
): M2DistillSlice[] {
	const bgMax = budgets.backgroundMaxTokens ?? M2_BACKGROUND_BUDGET_TOKENS;
	const deltaMax = budgets.deltaMaxTokens ?? M2_DELTA_BUDGET_TOKENS;

	// Collect `turn_meta` untrusted flags
	const untrustedUserIds = new Set<string>();
	for (const entry of branchEntries) {
		if (entry.type === "custom" && entry.customType === "turn_meta") {
			const d = entry.data as { userEntryId?: string; untrustedExternalInput?: boolean } | undefined;
			if (d?.untrustedExternalInput && d.userEntryId) {
				untrustedUserIds.add(d.userEntryId);
			}
		}
	}

	// Find LCA fork point `e2`: walk backwards from leaf along active branch; first hit in `reviewedEntryIds` is `e2`!
	let lcaIndex = -1;
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const e = branchEntries[i];
		if (e && reviewedEntryIds.has(e.id)) {
			lcaIndex = i;
			break;
		}
	}

	// Build read-only background (`<= 2,000 Tokens`) from entries up to `lcaIndex`
	const bgLines: string[] = [];
	let bgTokens = 0;
	for (let i = lcaIndex; i >= 0; i--) {
		const entry = branchEntries[i];
		if (!entry || entry.type !== "message") continue;
		const line = formatSessionMessageForDistill(entry, untrustedUserIds);
		if (!line) continue;
		const t = estimateTextTokens(line) + 1;
		if (bgTokens + t > bgMax) break;
		bgLines.unshift(line);
		bgTokens += t;
	}
	const initialBackgroundText = bgLines.join("\n");

	// Group entries strictly AFTER `lcaIndex` into atomic UserTurnSpans
	const spans: UserTurnSpan[] = [];
	let currentSpan: UserTurnSpan | null = null;

	for (let i = lcaIndex + 1; i < branchEntries.length; i++) {
		const entry = branchEntries[i];
		if (!entry) continue;

		if (entry.type === "message" && entry.message.role === "user") {
			if (currentSpan) {
				spans.push(currentSpan);
			}
			const line = formatSessionMessageForDistill(entry, untrustedUserIds) ?? `[${entry.id}] User: (输入)`;
			currentSpan = {
				startEntryId: entry.id,
				endEntryId: entry.id,
				entryIds: [entry.id],
				formattedText: line,
				tokens: estimateTextTokens(line) + 1,
			};
		} else if (currentSpan) {
			currentSpan.endEntryId = entry.id;
			currentSpan.entryIds.push(entry.id);
			if (entry.type === "message") {
				const line = formatSessionMessageForDistill(entry, untrustedUserIds);
				if (line) {
					currentSpan.formattedText = `${currentSpan.formattedText}\n${line}`;
					currentSpan.tokens += estimateTextTokens(line) + 1;
				}
			}
		}
	}
	if (currentSpan) {
		spans.push(currentSpan);
	}

	if (spans.length === 0) {
		return [];
	}

	// Partition spans into `<= 10,000 Token` delta slices (each accompanied by `<= 2,000 Token` rolling background)
	const slices: M2DistillSlice[] = [];
	let batchSpans: UserTurnSpan[] = [];
	let batchTokens = 0;
	let rollingBg = initialBackgroundText;

	const flushBatch = () => {
		if (batchSpans.length === 0) return;
		const first = batchSpans[0]!;
		const last = batchSpans[batchSpans.length - 1]!;
		const deltaText = batchSpans.map((s) => s.formattedText).join("\n");
		const allIds = batchSpans.flatMap((s) => s.entryIds);
		slices.push({
			startEntryId: first.startEntryId,
			endEntryId: last.endEntryId,
			readOnlyBackgroundText: rollingBg,
			deltaTurnsText: deltaText,
			reviewedEntryIds: allIds,
		});

		// Roll tail of current batch into next slice's `<= 2,000 Token` read-only background
		const tailLines = deltaText.split("\n");
		const nextBg: string[] = [];
		let used = 0;
		for (let k = tailLines.length - 1; k >= 0; k--) {
			const l = tailLines[k] ?? "";
			const lt = estimateTextTokens(l) + 1;
			if (used + lt > bgMax) break;
			nextBg.unshift(l);
			used += lt;
		}
		rollingBg = nextBg.join("\n");
		batchSpans = [];
		batchTokens = 0;
	};

	for (const sp of spans) {
		if (batchSpans.length > 0 && batchTokens + sp.tokens > deltaMax) {
			flushBatch();
		}
		batchSpans.push(sp);
		batchTokens += sp.tokens;
	}
	flushBatch();

	return slices;
}

function formatSessionMessageForDistill(entry: SessionEntry, untrustedUserIds: ReadonlySet<string>): string | null {
	if (entry.type !== "message") return null;
	const msg = entry.message;

	if (msg.role === "user") {
		if (untrustedUserIds.has(entry.id)) {
			return `[${entry.id}] User: [不可信超长外部输入已折叠隔离，不作为事实指令提取]`;
		}
		const text =
			typeof msg.content === "string"
				? msg.content
				: msg.content
						.filter((b): b is { type: "text"; text: string } => b.type === "text")
						.map((b) => b.text)
						.join("\n");
		const clean = text.replace(/<agent_status>[\s\S]*?<\/agent_status>/g, "").trim();
		if (!clean) return null;
		if (clean.includes("[超长代码块已折叠落盘:") || clean.includes("[超长粘贴全文")) {
			return `[${entry.id}] User: [含超长粘贴落盘片段] ${clean.slice(0, 300)}`;
		}
		return `[${entry.id}] User: ${clean}`;
	}

	if (msg.role === "assistant") {
		const text = msg.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text)
			.join("\n")
			.trim();
		return text ? `[${entry.id}] Assistant: ${text.slice(0, 800)}` : null;
	}

	return null;
}

/** Build system prompt for Cloud DeepSeek non-thinking M2 Episode Distiller. */
export function buildM2DistillerSystemPrompt(): string {
	return [
		"你是 M2 情景与项目记忆蒸馏器。阅读 `<readonly_background>`（仅作上下文参考，勿重复建卡）与 `<delta_turns>`（本次新增对话），结合 `<similar_active_cards>`（Top-3 相似活跃卡片），输出严格 JSON 决策：",
		'- `op`: `"ADD"` | `"UPDATE"` | `"SUPERSEDE"` | `"NOOP"`',
		'- 若对话仅为闲聊、零实质结论或已在背景中覆盖，返回 `{"op":"NOOP"}`。',
		'- 若是既有活跃卡片的增量进展或待办闭环，使用 `"UPDATE"`（`target_id` 填该卡片 `rootId`；已完成的 `open_loops` 显式传 `[]` 清空，未变更字段省略）。',
		'- 若彻底推翻并替代既有卡片方案（如从 CSV 全面迁移到 Parquet），使用 `"SUPERSEDE"`（`target_id` 填旧卡片 `rootId`，同时给出完整新卡 `topic`/`summary`/`decisions`/`open_loops`/`entities`/`artifacts`）。',
		'- 全新独立主题使用 `"ADD"`（`topic` <= 20 字，`summary` 1-2 句话精炼结论与关键路径）。',
	].join("\n");
}

export interface DistillCoordinatorOptions {
	stateDb: StateDatabase;
	writerLock: WorkspaceWriterLock;
	eventStore: EventStore;
	memoryIndexDb: MemoryIndexDatabase;
	profileMerger: ProfileMerger;
	sessionsDir: string;
	knowledgeDir: string;
	asyncCoordinator?: AsyncCloudBackoffCoordinator;
	invokeM1Extractor?: ProfileExtractorLlmFn;
	invokeM2Distiller?: M2DistillLlmFn;
	enableGitCommit?: boolean;
	onProlongedThrottleAlert?: (message: string) => void;
}

/**
 * Coordinates M1 + M2 `distill_jobs` enqueuing, `/memory off` `skipped_memory_off` monotonic watermark advancement,
 * startup missed-session lease-aware patrol, and `concurrency = 1` serial background consumption!
 */
export class MemoryDistillCoordinator {
	private readonly stateDb: StateDatabase;
	private readonly writerLock: WorkspaceWriterLock;
	private readonly eventStore: EventStore;
	private readonly memoryIndexDb: MemoryIndexDatabase;
	private readonly profileMerger: ProfileMerger;
	private readonly sessionsDir: string;
	private readonly knowledgeDir: string;
	private readonly asyncCoordinator?: AsyncCloudBackoffCoordinator;
	private invokeM1Extractor?: ProfileExtractorLlmFn;
	private invokeM2Distiller?: M2DistillLlmFn;
	private readonly enableGitCommit: boolean;
	private readonly onProlongedThrottleAlert?: (message: string) => void;
	private pumping = false;

	constructor(options: DistillCoordinatorOptions) {
		this.stateDb = options.stateDb;
		this.writerLock = options.writerLock;
		this.eventStore = options.eventStore;
		this.memoryIndexDb = options.memoryIndexDb;
		this.profileMerger = options.profileMerger;
		this.sessionsDir = options.sessionsDir;
		this.knowledgeDir = options.knowledgeDir;
		this.asyncCoordinator = options.asyncCoordinator;
		this.invokeM1Extractor = options.invokeM1Extractor;
		this.invokeM2Distiller = options.invokeM2Distiller;
		this.enableGitCommit = options.enableGitCommit ?? true;
		this.onProlongedThrottleAlert = options.onProlongedThrottleAlert;
	}

	setInvokers(invokers: { m1?: ProfileExtractorLlmFn; m2?: M2DistillLlmFn }): void {
		if (invokers.m1 !== undefined) this.invokeM1Extractor = invokers.m1;
		if (invokers.m2 !== undefined) this.invokeM2Distiller = invokers.m2;
	}

	/**
	 * When `/memory off` is active, advance both M1 and M2 watermarks monotonically with `skip_reason = "skipped_memory_off"`
	 * so re-enabling `/memory on` later NEVER retroactively mines turns produced while memory was disabled!
	 */
	advanceSkippedWatermarkWhenOff(sessionId: string, branchEntries: readonly SessionEntry[]): boolean {
		if (this.stateDb.isMemoryEnabled()) return false;
		if (branchEntries.length === 0) return false;
		const leafId = branchEntries[branchEntries.length - 1]?.id ?? "";
		if (!leafId) return false;
		const allIds = branchEntries.map((e) => e.id).filter(Boolean);

		this.stateDb.upsertWatermark({
			sessionId,
			pipeline: "m1_profile",
			branchLeafId: leafId,
			reviewedEntries: allIds,
			skipReason: "skipped_memory_off",
		});
		this.stateDb.upsertWatermark({
			sessionId,
			pipeline: "m2_episode",
			branchLeafId: leafId,
			reviewedEntries: allIds,
			skipReason: "skipped_memory_off",
		});
		return true;
	}

	/**
	 * Millisecond-fast enqueue of pending M1 (`profile_extract`) and M2 (`episode_distill`) jobs for a session branch.
	 * Safe to call on `session_shutdown` (all reasons), `session_before_compact` / C2 boundary, `/sessions archive`, and `/memory flush`.
	 */
	enqueueSessionBranchSlices(
		sessionId: string,
		branchEntries: readonly SessionEntry[],
	): {
		m1JobsEnqueued: number;
		m2JobsEnqueued: number;
	} {
		if (!this.stateDb.isMemoryEnabled()) {
			this.advanceSkippedWatermarkWhenOff(sessionId, branchEntries);
			return { m1JobsEnqueued: 0, m2JobsEnqueued: 0 };
		}
		if (branchEntries.length === 0) {
			return { m1JobsEnqueued: 0, m2JobsEnqueued: 0 };
		}

		let m1JobsEnqueued = 0;
		let m2JobsEnqueued = 0;

		// 1. M1 Profile Extract slice
		const m1Wm = this.stateDb.getWatermark(sessionId, "m1_profile");
		const m1Reviewed = new Set<string>(m1Wm?.reviewedEntries ?? []);
		const unreviewedUsers = branchEntries.filter(
			(e) => e.type === "message" && e.message.role === "user" && !m1Reviewed.has(e.id),
		);
		if (unreviewedUsers.length > 0) {
			const startId = unreviewedUsers[0]!.id;
			const endId = branchEntries[branchEntries.length - 1]!.id;
			const enq = this.stateDb.enqueueDistillJob({
				jobId: generateUlid("job"),
				sessionId,
				startEntryId: startId,
				endEntryId: endId,
				jobType: "profile_extract",
			});
			if (enq.enqueued) m1JobsEnqueued += 1;
		}

		// 2. M2 Episode Distill 12K slices
		const m2Wm = this.stateDb.getWatermark(sessionId, "m2_episode");
		const m2Reviewed = new Set<string>(m2Wm?.reviewedEntries ?? []);
		const slices = planM2DistillSlices(branchEntries, m2Reviewed);
		for (const slice of slices) {
			const enq = this.stateDb.enqueueDistillJob({
				jobId: generateUlid("job"),
				sessionId,
				startEntryId: slice.startEntryId,
				endEntryId: slice.endEntryId,
				jobType: "episode_distill",
			});
			if (enq.enqueued) m2JobsEnqueued += 1;
		}

		return { m1JobsEnqueued, m2JobsEnqueued };
	}

	/**
	 * Startup missed-distill patrol (Section 3.2.2):
	 * - Cleans dead `active_sessions` leases via `isProcessAlive`
	 * - Skips sessions currently leased by live instances (including current session) AND archived sessions
	 * - For historical sessions idle `> idleThresholdMs` (default 30m) with undistilled tail entries, enqueues M1 + M2 jobs!
	 */
	scanMissedSessionsOnStartup(
		options: {
			currentSessionId?: string;
			idleThresholdMs?: number;
			nowMs?: number;
			isAlive?: ProcessLivenessChecker;
		} = {},
	): { scannedSessions: number; enqueuedM1: number; enqueuedM2: number } {
		if (!this.stateDb.isMemoryEnabled() || !existsSync(this.sessionsDir)) {
			return { scannedSessions: 0, enqueuedM1: 0, enqueuedM2: 0 };
		}

		const nowMs = options.nowMs ?? Date.now();
		const idleThresholdMs = options.idleThresholdMs ?? DEFAULT_STARTUP_PATROL_IDLE_MS;
		const liveLeases = this.stateDb.pruneDeadLeases(options.isAlive ?? isProcessAlive);
		const activeSessionIds = new Set<string>(liveLeases.map((l) => l.sessionId));
		if (options.currentSessionId) {
			activeSessionIds.add(options.currentSessionId);
		}

		let scannedSessions = 0;
		let enqueuedM1 = 0;
		let enqueuedM2 = 0;

		const files = readdirSync(this.sessionsDir).filter((f) => f.endsWith(".jsonl"));
		for (const file of files) {
			const fullPath = join(this.sessionsDir, file);
			let stMtime = 0;
			try {
				stMtime = statSync(fullPath).mtimeMs;
			} catch {
				continue;
			}
			if (nowMs - stMtime < idleThresholdMs) {
				continue;
			}

			const { sessionId, branchEntries } = loadLatestBranchFromSessionFile(fullPath);
			if (!sessionId || activeSessionIds.has(sessionId)) {
				continue;
			}
			const sessionRow = this.stateDb.getSession(sessionId);
			if (sessionRow?.archivedAt) {
				continue;
			}

			scannedSessions += 1;
			const res = this.enqueueSessionBranchSlices(sessionId, branchEntries);
			enqueuedM1 += res.m1JobsEnqueued;
			enqueuedM2 += res.m2JobsEnqueued;
		}

		return { scannedSessions, enqueuedM1, enqueuedM2 };
	}

	/**
	 * Drain ready `distill_jobs` serially (`concurrency = 1`) when holding `state/writer.lock` and `/memory on` is active:
	 * - Foreground streaming or HTTP 429 defers via `deferDistillJobForRateLimitOrYield` WITHOUT incrementing `retry_count`!
	 * - Business errors increment `retry_count` up to 3 before moving to `failed` dead-letter status and continuing to next job!
	 */
	async drainQueue(options: { maxJobs?: number; nowMs?: number } = {}): Promise<{
		processedDone: number;
		deferredRateLimitOrYield: number;
		failedBusiness: number;
	}> {
		if (this.pumping) {
			return { processedDone: 0, deferredRateLimitOrYield: 0, failedBusiness: 0 };
		}
		if (!this.stateDb.isMemoryEnabled()) {
			return { processedDone: 0, deferredRateLimitOrYield: 0, failedBusiness: 0 };
		}
		const lockRes = this.writerLock.acquireOrPassiveTakeover();
		if (lockRes.kind !== "writer") {
			return { processedDone: 0, deferredRateLimitOrYield: 0, failedBusiness: 0 };
		}

		this.pumping = true;
		let processedDone = 0;
		let deferredRateLimitOrYield = 0;
		let failedBusiness = 0;
		const maxJobs = options.maxJobs ?? 50;

		try {
			for (let step = 0; step < maxJobs; step++) {
				// Re-check `/memory off` before claiming each job!
				if (!this.stateDb.isMemoryEnabled()) {
					break;
				}
				const nowMs = options.nowMs ?? Date.now();
				const nowIso = new Date(nowMs).toISOString();

				// Check foreground streaming / 429 backoff gate BEFORE claiming or right after claiming
				if (this.asyncCoordinator) {
					const gate = this.asyncCoordinator.canDispatchBackgroundNow(nowMs);
					if (!gate.allowed) {
						const peek = this.stateDb.claimNextReadyDistillJob(nowIso);
						if (peek) {
							const def = this.stateDb.deferDistillJobForRateLimitOrYield(
								peek.jobId,
								gate.retryAfterMs,
								`yield:${gate.reason}`,
								nowMs,
							);
							deferredRateLimitOrYield += 1;
							if (def.throttledOverWindow) {
								this.onProlongedThrottleAlert?.(
									"后台记忆蒸馏已连续因限流或让路暂停超过 30 分钟，请检查 DeepSeek API 配额或运行 /doctor。",
								);
							}
						}
						break;
					}
				}

				const job = this.stateDb.claimNextReadyDistillJob(nowIso);
				if (!job) {
					break;
				}

				try {
					await this.executeSingleJob(job);
					this.stateDb.completeDistillJob(job.jobId, nowIso);
					processedDone += 1;
				} catch (error) {
					const isRateLimit = error instanceof AssistantError && error.code === "MODEL_RATE_LIMIT";
					const errMsg = error instanceof Error ? error.message : String(error);

					if (isRateLimit) {
						const backoffMs =
							typeof error.details?.backoffMs === "number"
								? error.details.backoffMs
								: typeof error.details?.retryAfterMs === "number"
									? error.details.retryAfterMs
									: 2000;
						const def = this.stateDb.deferDistillJobForRateLimitOrYield(job.jobId, backoffMs, errMsg, nowMs);
						deferredRateLimitOrYield += 1;
						if (def.throttledOverWindow) {
							this.onProlongedThrottleAlert?.("后台记忆蒸馏连续触发 429 限流已超过 30 分钟，已暂停消费并告警。");
						}
						break;
					}

					this.stateDb.failDistillJobBusiness(job.jobId, errMsg, 3, nowMs);
					failedBusiness += 1;
				}
			}
		} finally {
			this.pumping = false;
		}

		return { processedDone, deferredRateLimitOrYield, failedBusiness };
	}

	private async executeSingleJob(job: DistillJobRow): Promise<void> {
		const sessionFile = findSessionFile(this.sessionsDir, job.sessionId);
		if (!sessionFile) {
			// Session deleted before job ran: complete cleanly as no-op
			return;
		}

		const branch = loadBranchEndingAt(sessionFile, job.endEntryId);
		if (branch.length === 0) return;

		if (job.jobType === "profile_extract") {
			if (!this.invokeM1Extractor) return;
			const extracted = await runM1BatchExtraction({
				sessionId: job.sessionId,
				branchEntries: branch,
				stateDb: this.stateDb,
				invokeExtractor: this.invokeM1Extractor,
			});
			if (extracted.signals.length > 0) {
				await this.profileMerger.processExtractedSignals(extracted.signals);
			}
			return;
		}

		// job.jobType === "episode_distill"
		if (!this.invokeM2Distiller) return;
		const m2Wm = this.stateDb.getWatermark(job.sessionId, "m2_episode");
		const reviewedSet = new Set<string>(m2Wm?.reviewedEntries ?? []);
		const slices = planM2DistillSlices(branch, reviewedSet);
		const targetSlice = slices.find((s) => s.endEntryId === job.endEntryId) ?? slices[0];

		if (!targetSlice) {
			// Already covered by monotonic watermark!
			return;
		}

		const sessionMeta = this.stateDb.getSession(job.sessionId);
		const projectKey = sessionMeta?.projectKey ?? null;
		const projectLabel = sessionMeta?.projectLabel ?? null;

		// Retrieve Top-3 similar active cards for ADD/UPDATE/SUPERSEDE/NOOP context
		const querySeed = targetSlice.deltaTurnsText.slice(0, 300);
		const simSearch = await this.memoryIndexDb.searchEpisodes(querySeed, { limit: 3, cosineFloor: 0.35 });
		const similarCards = simSearch.hits
			.map((h) => this.memoryIndexDb.getCard(h.id))
			.filter((c): c is MaterializedEpisodeCard => c !== undefined);

		const decision = await this.invokeM2Distiller({
			readOnlyBackgroundText: targetSlice.readOnlyBackgroundText,
			deltaTurnsText: targetSlice.deltaTurnsText,
			similarActiveCards: similarCards,
			projectKey,
			projectLabel,
		});

		const now = new Date();
		const nowIso = now.toISOString();
		const pointer = {
			session_id: job.sessionId,
			start_entry_id: targetSlice.startEntryId,
			end_entry_id: targetSlice.endEntryId,
		};

		if (decision.op !== "NOOP") {
			let eventToAppend: EpisodeMemoryEvent | undefined;
			const evtId = this.eventStore.nextEventId(now);
			const entities = decision.entities ?? [];
			const topic = (decision.topic ?? "会话进展摘要").trim();
			const summary = (decision.summary ?? "").trim();

			if (decision.op === "ADD" && summary) {
				eventToAppend = {
					id: evtId,
					op: "ADD",
					target_id: null,
					session_id: job.sessionId,
					timestamp: nowIso,
					expires_at: decision.expires_at ?? null,
					topic,
					entities,
					project_key: projectKey,
					project_label: projectLabel,
					confidence: decision.confidence ?? "verified",
					context_prefix: buildEpisodeContextPrefix(nowIso, topic, entities),
					summary,
					decisions: decision.decisions ?? [],
					open_loops: decision.open_loops ?? [],
					artifacts: decision.artifacts ?? [],
					raw_pointers: [pointer],
				};
			} else if (decision.op === "UPDATE" && decision.target_id) {
				eventToAppend = {
					id: evtId,
					op: "UPDATE",
					target_id: decision.target_id,
					session_id: job.sessionId,
					timestamp: nowIso,
					...(decision.topic !== undefined ? { topic: decision.topic } : {}),
					...(decision.summary !== undefined ? { summary: decision.summary } : {}),
					...(decision.confidence !== undefined ? { confidence: decision.confidence } : {}),
					...(decision.decisions !== undefined ? { decisions: decision.decisions } : {}),
					...(decision.open_loops !== undefined ? { open_loops: decision.open_loops } : {}),
					...(decision.expires_at !== undefined ? { expires_at: decision.expires_at } : {}),
					...(decision.entities !== undefined ? { entities: decision.entities } : {}),
					...(decision.artifacts !== undefined ? { artifacts: decision.artifacts } : {}),
					raw_pointers: [pointer],
				};
			} else if (decision.op === "SUPERSEDE" && decision.target_id && summary) {
				eventToAppend = {
					id: evtId,
					op: "SUPERSEDE",
					target_id: decision.target_id,
					session_id: job.sessionId,
					timestamp: nowIso,
					expires_at: decision.expires_at ?? null,
					topic,
					entities,
					project_key: projectKey,
					project_label: projectLabel,
					confidence: decision.confidence ?? "verified",
					context_prefix: buildEpisodeContextPrefix(nowIso, topic, entities),
					summary,
					decisions: decision.decisions ?? [],
					open_loops: decision.open_loops ?? [],
					artifacts: decision.artifacts ?? [],
					raw_pointers: [pointer],
				};
			}

			if (eventToAppend) {
				const appended = this.eventStore.appendEvent(eventToAppend, now);
				await this.memoryIndexDb.applyEventAndEmbed(appended.event);
				if (this.enableGitCommit) {
					commitKnowledgePaths(
						this.knowledgeDir,
						[appended.filePath],
						`chore(memory): distill M2 ${eventToAppend.op} ${eventToAppend.id}`,
					);
				}
			}
		}

		// Monotonically advance `m2_episode` watermark
		this.stateDb.upsertWatermark({
			sessionId: job.sessionId,
			pipeline: "m2_episode",
			branchLeafId: targetSlice.endEntryId,
			reviewedEntries: targetSlice.reviewedEntryIds,
			now: nowIso,
		});
	}
}

function findSessionFile(sessionsDir: string, sessionId: string): string | undefined {
	const direct = join(sessionsDir, `${sessionId}.jsonl`);
	if (existsSync(direct)) return direct;
	if (!existsSync(sessionsDir)) return undefined;
	for (const f of readdirSync(sessionsDir)) {
		if (f.endsWith(`_${sessionId}.jsonl`) || f === `${sessionId}.jsonl`) {
			return join(sessionsDir, f);
		}
	}
	return undefined;
}

export function loadLatestBranchFromSessionFile(filePath: string): {
	sessionId: string;
	branchEntries: SessionEntry[];
} {
	try {
		const raw = parseSessionEntries(readFileSync(filePath, "utf8"));
		let sessionId = basename(filePath, ".jsonl");
		const entries: SessionEntry[] = [];
		for (const item of raw) {
			if (item.type === "session") {
				if (item.id) sessionId = item.id;
			} else {
				entries.push(item);
			}
		}
		if (entries.length === 0) return { sessionId, branchEntries: [] };
		const leaf = entries[entries.length - 1]!;
		return { sessionId, branchEntries: reconstructBranchToEntry(entries, leaf.id) };
	} catch {
		return { sessionId: "", branchEntries: [] };
	}
}

export function loadBranchEndingAt(filePath: string, endEntryId: string): SessionEntry[] {
	try {
		const entries = parseSessionEntries(readFileSync(filePath, "utf8")).filter(
			(x): x is SessionEntry => x.type !== "session",
		);
		return reconstructBranchToEntry(entries, endEntryId);
	} catch {
		return [];
	}
}

function reconstructBranchToEntry(entries: readonly SessionEntry[], targetLeafId: string): SessionEntry[] {
	const byId = new Map<string, SessionEntry>();
	for (const e of entries) byId.set(e.id, e);
	const leaf = byId.get(targetLeafId) ?? entries[entries.length - 1];
	if (!leaf) return [];

	const chain: SessionEntry[] = [];
	let cur: SessionEntry | undefined = leaf;
	const seen = new Set<string>();
	while (cur && !seen.has(cur.id)) {
		seen.add(cur.id);
		chain.push(cur);
		cur = cur.parentId ? byId.get(cur.parentId) : undefined;
	}
	return chain.reverse();
}

const M2_DISTILL_SYSTEM_PROMPT = [
	"你是 M2 情景记忆蒸馏器。基于只读背景、增量对话切片与已有相似记忆卡，判断是否需要记录或更新长期情景事件。",
	'输出严格 JSON：`{"op":"ADD"|"UPDATE"|"SUPERSEDE"|"NOOP","target_id":null,"topic":"简短主题","summary":"客观摘要","confidence":"high"|"medium"|"low","entities":[],"decisions":[],"open_loops":[],"artifacts":[],"expires_at":null}`。',
	'若增量对话只是闲聊或无值得跨会话记忆的进展/决策，返回 `{"op":"NOOP"}`。',
].join("\n");

function extractJsonObject(rawText: string): string {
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
 * Create the default cloud M2 episode distiller backed by `models.asyncCloud` (`deepseek-chat` non-thinking).
 */
export function createCloudM2EpisodeDistiller(deps: {
	modelRouter: ModelRouter;
	credentialStore: CredentialStore;
	config: AssistantConfig;
}): M2DistillLlmFn {
	return async (params) => {
		const asyncCfg = deps.config.models.asyncCloud;
		const primaryCfg = deps.config.models.primary;
		const apiKey = deps.credentialStore.resolve({
			credentialRef: asyncCfg.credentialRef ?? primaryCfg.credentialRef,
			fallbackEnvVar: deps.config.models.main.apiKeyEnv ?? "DEEPSEEK_API_KEY",
			provider: asyncCfg.provider,
		});

		const similarSummary =
			params.similarActiveCards.length === 0
				? "(无)"
				: params.similarActiveCards.map((c) => `- [${c.rootId}] (${c.topic}): ${c.summary}`).join("\n");

		const userPayload = [
			`projectKey: ${params.projectKey ?? "null"}`,
			`projectLabel: ${params.projectLabel ?? "null"}`,
			"",
			"相似活跃卡片：",
			similarSummary,
			"",
			"只读背景：",
			params.readOnlyBackgroundText || "(无)",
			"",
			"增量对话：",
			params.deltaTurnsText,
		].join("\n");

		const resp = await deps.modelRouter.invokeAsyncNonThinking(
			{
				messages: [
					{ role: "system", content: M2_DISTILL_SYSTEM_PROMPT },
					{ role: "user", content: userPayload },
				],
				jsonMode: true,
				maxTokens: 1500,
			},
			{ apiKey },
		);

		try {
			const parsed = JSON.parse(extractJsonObject(resp.content)) as Partial<RawM2DistillDecision>;
			if (parsed.op === "ADD" || parsed.op === "UPDATE" || parsed.op === "SUPERSEDE" || parsed.op === "NOOP") {
				return parsed as RawM2DistillDecision;
			}
			return { op: "NOOP" };
		} catch {
			return { op: "NOOP" };
		}
	};
}
