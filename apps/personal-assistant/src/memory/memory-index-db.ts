// Pure derived `index/memory_index.sqlite` store:
// - File-order deterministic Reducer (`ADD`, explicit-clear `UPDATE`, atomic `SUPERSEDE`, root-ID `DELETE`)
// - Dual-pool frozen `Memory TOC` (`<= 8` seats, `<= 400` Tokens; 5-seat project pool + 30d global pool; global-first tail trim)
// - `memory_search` (`bge-m3 >= 0.50` cosine floor + lexical anchor bypass + theoretical-max RRF normalization + 45d half-life decay + FTS-only offline degradation)
// - `memory_get(id, includeRaw)` walking `parentId` active branch chain & `session_deleted` graceful fallback
// - M1 `SuppressedVectorBackend` (`suppressed_meta` + `suppressed_vec`) (PA-MEM-07, PA-MEM-06).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseSessionEntries, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { estimateTextTokens } from "../context/token-estimator.ts";
import {
	buildSafeOrFtsMatchQuery,
	cosineSimilarity,
	float32ToSqliteBytes,
	openVectorCapableSqlite,
	segmentTextForFts,
	sqliteBytesToFloat32,
	unitL2DistanceToCosine,
} from "../rag/sqlite-vec-engine.ts";
import { CURRENT_SCHEMA_VERSIONS, DEFAULT_EMBEDDING_DIM } from "../runtime/schema-version.ts";
import type { EpisodeMemoryEvent, EpisodeRawPointer, EventStore } from "./event-store.ts";
import type { SuppressedVectorBackend } from "./profile-merger.ts";
import type { ProfileSlotKey, SuppressedItem } from "./profile-store.ts";

export interface MaterializedEpisodeCard {
	rootId: string;
	status: "active" | "superseded" | "deleted";
	projectKey: string | null;
	projectLabel: string | null;
	topic: string;
	summary: string;
	contextPrefix: string;
	confidence: string;
	decisions: string[];
	openLoops: string[];
	entities: string[];
	artifacts: string[];
	rawPointers: EpisodeRawPointer[];
	expiresAt: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface MemorySearchOptions {
	projectKey?: string;
	dateFrom?: string;
	dateTo?: string;
	includeArchived?: boolean;
	limit?: number;
	cosineFloor?: number;
	now?: Date;
}

export interface MemorySearchHit {
	id: string;
	date: string;
	projectLabel: string | null;
	confidence: string;
	topic: string;
	summary: string;
	finalScore: number;
	relevanceScore: number;
	recencyDecay: number;
	cosineSimilarity?: number;
}

export interface MemorySearchResponse {
	hits: MemorySearchHit[];
	degraded?: "fts_only";
}

export interface MemoryGetResponse {
	card: MaterializedEpisodeCard;
	raw?: string | null;
	reason?: "session_deleted" | "entries_not_found";
}

export type QueryEmbedFn = (text: string) => Promise<Float32Array>;
export type BatchEmbedFn = (texts: readonly string[]) => Promise<Float32Array[]>;

const RRF_K = 60;
const HALF_LIFE_DAYS = 45;

/**
 * Pure derived SQLite index (`index/memory_index.sqlite`) materialized from `knowledge/memory/events/YYYY-MM.jsonl`
 * and `knowledge/memory/profile/suppressed.yaml`. Can be `rm -rf`'d and rebuilt with zero data loss!
 */
export class MemoryIndexDatabase implements SuppressedVectorBackend {
	private readonly dbPath: string;
	private readonly db: DatabaseSync;
	private readonly vecAvailable: boolean;
	private readonly embeddingDim: number;
	private queryEmbedFn?: QueryEmbedFn;
	private batchEmbedFn?: BatchEmbedFn;
	private closed = false;
	private ignoredLateEventsCount = 0;

	constructor(
		dbPath: string,
		options: {
			embeddingDim?: number;
			embeddingModel?: string;
			queryEmbedFn?: QueryEmbedFn;
			batchEmbedFn?: BatchEmbedFn;
			forceDisableVecExtension?: boolean;
		} = {},
	) {
		this.dbPath = dbPath;
		this.embeddingDim = options.embeddingDim ?? DEFAULT_EMBEDDING_DIM;
		this.queryEmbedFn = options.queryEmbedFn;
		this.batchEmbedFn = options.batchEmbedFn;

		const handle = openVectorCapableSqlite(dbPath, {
			forceDisableVecExtension: options.forceDisableVecExtension,
		});
		this.db = handle.db;
		this.vecAvailable = handle.vecAvailable;
		this.initSchema(options.embeddingModel ?? "bge-m3");
	}

	setEmbedders(fns: { queryEmbedFn?: QueryEmbedFn; batchEmbedFn?: BatchEmbedFn }): void {
		if (fns.queryEmbedFn !== undefined) this.queryEmbedFn = fns.queryEmbedFn;
		if (fns.batchEmbedFn !== undefined) this.batchEmbedFn = fns.batchEmbedFn;
	}

	isSqliteVecLoaded(): boolean {
		return this.vecAvailable;
	}

	getDbPath(): string {
		return this.dbPath;
	}

	getIgnoredLateEventsCount(): number {
		return this.ignoredLateEventsCount;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}

	checkIntegrity(): { ok: boolean; details: string[] } {
		try {
			const rows = this.db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check?: string }>;
			const details = rows.map((r) => String(r.integrity_check ?? ""));
			return { ok: details.length === 1 && details[0]?.toLowerCase() === "ok", details };
		} catch (error) {
			return { ok: false, details: [error instanceof Error ? error.message : String(error)] };
		}
	}

	private initSchema(embeddingModel: string): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS index_meta (
				key        TEXT PRIMARY KEY,
				value      TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS episode_cards (
				root_id           TEXT PRIMARY KEY,
				status            TEXT NOT NULL,
				project_key       TEXT,
				project_label     TEXT,
				topic             TEXT NOT NULL,
				summary           TEXT NOT NULL,
				context_prefix    TEXT NOT NULL,
				confidence        TEXT NOT NULL,
				decisions_json    TEXT NOT NULL,
				open_loops_json   TEXT NOT NULL,
				entities_json     TEXT NOT NULL,
				artifacts_json    TEXT NOT NULL,
				raw_pointers_json TEXT NOT NULL,
				expires_at        TEXT,
				created_at        TEXT NOT NULL,
				updated_at        TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_episode_toc ON episode_cards(status, project_key, updated_at DESC);

			CREATE VIRTUAL TABLE IF NOT EXISTS episode_fts USING fts5(
				root_id UNINDEXED,
				content_segmented,
				tokenize='unicode61'
			);

			CREATE TABLE IF NOT EXISTS suppressed_meta (
				sup_id   TEXT PRIMARY KEY,
				slot_key TEXT NOT NULL,
				content  TEXT NOT NULL
			);
		`);

		if (this.vecAvailable) {
			this.db.exec(`
				CREATE VIRTUAL TABLE IF NOT EXISTS episode_vec USING vec0(
					root_id TEXT PRIMARY KEY,
					embedding FLOAT[${this.embeddingDim}]
				);
				CREATE VIRTUAL TABLE IF NOT EXISTS suppressed_vec USING vec0(
					sup_id TEXT PRIMARY KEY,
					embedding FLOAT[${this.embeddingDim}]
				);
			`);
		} else {
			this.db.exec(`
				CREATE TABLE IF NOT EXISTS episode_vec_blob (
					root_id   TEXT PRIMARY KEY,
					embedding BLOB NOT NULL
				);
				CREATE TABLE IF NOT EXISTS suppressed_vec_blob (
					sup_id    TEXT PRIMARY KEY,
					embedding BLOB NOT NULL
				);
			`);
		}

		const nowIso = new Date().toISOString();
		this.setMeta("schema_version", String(CURRENT_SCHEMA_VERSIONS.index_meta), nowIso);
		this.setMeta("embedding_model", embeddingModel, nowIso);
		this.setMeta("embedding_dim", String(this.embeddingDim), nowIso);
	}

	private setMeta(key: string, value: string, nowIso = new Date().toISOString()): void {
		this.db
			.prepare(
				`INSERT INTO index_meta(key, value, updated_at) VALUES (?, ?, ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
			)
			.run(key, value, nowIso);
	}

	// -------------------------------------------------------------------------
	// 1. Deterministic File-Order Materialized Reducer (Section 3.2.2)
	// -------------------------------------------------------------------------

	/** Apply a single EpisodeMemoryEvent deterministically to `episode_cards` & `episode_fts`. */
	applyEvent(event: EpisodeMemoryEvent): { affectedRootIds: string[]; needsEmbeddingRootId?: string } {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			if (event.op === "ADD") {
				const card: MaterializedEpisodeCard = {
					rootId: event.id,
					status: "active",
					projectKey: event.project_key,
					projectLabel: event.project_label,
					topic: event.topic,
					summary: event.summary,
					contextPrefix: event.context_prefix,
					confidence: event.confidence,
					decisions: [...event.decisions],
					openLoops: [...event.open_loops],
					entities: [...event.entities],
					artifacts: [...event.artifacts],
					rawPointers: event.raw_pointers.map((p) => ({ ...p })),
					expiresAt: event.expires_at,
					createdAt: event.timestamp,
					updatedAt: event.timestamp,
				};
				this.upsertCardAndFtsUnlocked(card);
				this.db.exec("COMMIT");
				return { affectedRootIds: [card.rootId], needsEmbeddingRootId: card.rootId };
			}

			if (event.op === "UPDATE") {
				const target = this.getCardUnlocked(event.target_id);
				if (!target || target.status !== "active") {
					this.ignoredLateEventsCount += 1;
					this.db.exec("COMMIT");
					return { affectedRootIds: [] };
				}

				// State snapshot fields: undefined = keep; explicit [] or null = clear!
				const updated: MaterializedEpisodeCard = {
					...target,
					topic: event.topic !== undefined ? event.topic : target.topic,
					summary: event.summary !== undefined ? event.summary : target.summary,
					contextPrefix: event.context_prefix !== undefined ? event.context_prefix : target.contextPrefix,
					confidence: event.confidence !== undefined ? event.confidence : target.confidence,
					decisions: event.decisions !== undefined ? [...event.decisions] : target.decisions,
					openLoops: event.open_loops !== undefined ? [...event.open_loops] : target.openLoops,
					expiresAt: event.expires_at !== undefined ? event.expires_at : target.expiresAt,
					// Trace fields: deduplicated append!
					entities: mergeDeduplicatedStrings(target.entities, event.entities),
					artifacts: mergeDeduplicatedStrings(target.artifacts, event.artifacts),
					rawPointers: mergeDeduplicatedPointers(target.rawPointers, event.raw_pointers),
					updatedAt: event.timestamp,
				};
				this.upsertCardAndFtsUnlocked(updated);
				this.deleteEpisodeVectorUnlocked(updated.rootId);
				this.db.exec("COMMIT");
				return { affectedRootIds: [updated.rootId], needsEmbeddingRootId: updated.rootId };
			}

			if (event.op === "SUPERSEDE") {
				// Atomic single-event supersede: mark `target_id` as `superseded` AND create new active root card `event.id`!
				const oldTarget = this.getCardUnlocked(event.target_id);
				const affected: string[] = [];
				if (oldTarget && oldTarget.status === "active") {
					this.db
						.prepare(`UPDATE episode_cards SET status = 'superseded', updated_at = ? WHERE root_id = ?`)
						.run(event.timestamp, oldTarget.rootId);
					this.deleteEpisodeFtsUnlocked(oldTarget.rootId);
					this.deleteEpisodeVectorUnlocked(oldTarget.rootId);
					affected.push(oldTarget.rootId);
				} else if (!oldTarget) {
					this.ignoredLateEventsCount += 1;
				}

				const newCard: MaterializedEpisodeCard = {
					rootId: event.id,
					status: "active",
					projectKey: event.project_key,
					projectLabel: event.project_label,
					topic: event.topic,
					summary: event.summary,
					contextPrefix: event.context_prefix,
					confidence: event.confidence,
					decisions: [...event.decisions],
					openLoops: [...event.open_loops],
					entities: [...event.entities],
					artifacts: [...event.artifacts],
					rawPointers: event.raw_pointers.map((p) => ({ ...p })),
					expiresAt: event.expires_at,
					createdAt: event.timestamp,
					updatedAt: event.timestamp,
				};
				this.upsertCardAndFtsUnlocked(newCard);
				affected.push(newCard.rootId);
				this.db.exec("COMMIT");
				return { affectedRootIds: affected, needsEmbeddingRootId: newCard.rootId };
			}

			// event.op === "DELETE"
			const target = this.getCardUnlocked(event.target_id);
			if (!target || target.status !== "active") {
				this.ignoredLateEventsCount += 1;
				this.db.exec("COMMIT");
				return { affectedRootIds: [] };
			}
			this.db
				.prepare(`UPDATE episode_cards SET status = 'deleted', updated_at = ? WHERE root_id = ?`)
				.run(event.timestamp, target.rootId);
			this.deleteEpisodeFtsUnlocked(target.rootId);
			this.deleteEpisodeVectorUnlocked(target.rootId);
			this.db.exec("COMMIT");
			return { affectedRootIds: [target.rootId] };
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	/** Apply event and compute/store its `bge-m3` embedding vector if an embedder is available. */
	async applyEventAndEmbed(event: EpisodeMemoryEvent): Promise<void> {
		const res = this.applyEvent(event);
		if (res.needsEmbeddingRootId) {
			await this.embedActiveCards([res.needsEmbeddingRootId]);
		}
	}

	/**
	 * Rebuild entire `memory_index.sqlite` from `EventStore` (`YYYY-MM.jsonl` filename + physical line ascending)
	 * and `suppressed.yaml` items!
	 */
	async rebuildFromTruth(
		eventStore: EventStore,
		suppressedItems: readonly SuppressedItem[] = [],
	): Promise<{ replayedEvents: number; activeCards: number; embeddedCards: number }> {
		const ordered = eventStore.loadOrderedEvents();
		this.db.exec("DELETE FROM episode_cards;");
		this.db.exec("DELETE FROM episode_fts;");
		this.db.exec("DELETE FROM suppressed_meta;");
		if (this.vecAvailable) {
			this.db.exec("DELETE FROM episode_vec;");
			this.db.exec("DELETE FROM suppressed_vec;");
		} else {
			this.db.exec("DELETE FROM episode_vec_blob;");
			this.db.exec("DELETE FROM suppressed_vec_blob;");
		}
		this.ignoredLateEventsCount = 0;

		for (const item of ordered) {
			this.applyEvent(item.event);
			this.setMeta("last_replayed_file", item.fileName);
			this.setMeta("last_replayed_line", String(item.lineNumber));
		}

		const activeRows = this.db.prepare(`SELECT root_id FROM episode_cards WHERE status = 'active'`).all() as Array<{
			root_id: string;
		}>;
		const activeIds = activeRows.map((r) => r.root_id);
		const embeddedCards = await this.embedActiveCards(activeIds);

		for (const sup of suppressedItems) {
			await this.upsertSuppressedVector(sup).catch(() => undefined);
		}

		return {
			replayedEvents: ordered.length,
			activeCards: activeIds.length,
			embeddedCards,
		};
	}

	async embedActiveCards(rootIds: readonly string[]): Promise<number> {
		if (rootIds.length === 0) return 0;
		const cards: MaterializedEpisodeCard[] = [];
		for (const id of rootIds) {
			const c = this.getCard(id);
			if (c && c.status === "active") cards.push(c);
		}
		if (cards.length === 0) return 0;

		const texts = cards.map((c) => buildEpisodeEmbeddingText(c));
		try {
			let vectors: Float32Array[] | undefined;
			if (this.batchEmbedFn) {
				vectors = await this.batchEmbedFn(texts);
			} else if (this.queryEmbedFn) {
				vectors = [];
				for (const t of texts) {
					vectors.push(await this.queryEmbedFn(t));
				}
			}
			if (!vectors || vectors.length !== cards.length) return 0;

			this.db.exec("BEGIN IMMEDIATE");
			try {
				for (let i = 0; i < cards.length; i++) {
					const card = cards[i]!;
					const vec = vectors[i]!;
					this.upsertEpisodeVectorUnlocked(card.rootId, vec);
				}
				this.db.exec("COMMIT");
			} catch (err) {
				this.db.exec("ROLLBACK");
				throw err;
			}
			return cards.length;
		} catch {
			// Offline Ollama gracefully leaves FTS5 intact without blocking!
			return 0;
		}
	}

	// -------------------------------------------------------------------------
	// 2. Dual-Pool Frozen `Memory TOC` (`<= 8` seats, `<= 400` Tokens)
	// -------------------------------------------------------------------------

	/**
	 * Single-query generation of frozen `<memory_toc>` body at `session_start` (Section 3.2.2):
	 * - Current Project Pool (up to `projectSeats = 5`): exact `project_key` match, NO 30-day cutoff,
	 *   cards with non-empty `open_loops` prioritized first, then `updated_at DESC`.
	 * - Global Recent Pool (fills remaining seats up to `maxTotalSeats = 8`): 30-day window (`updated_at >= now - 30d`),
	 *   max `2` seats per external `project_key`.
	 * - Over `maxTokens = 400` CJK Tokens: trims **global pool tail first**, then **project pool tail** (never mid-line!).
	 * - Cold start (0 active cards): returns `""` (no empty placeholder block injected!).
	 */
	compileMemoryToc(
		currentProjectKey: string | null,
		maxTotalSeats = 8,
		maxTokens = 400,
		options: { projectSeats?: number; now?: Date } = {},
	): string {
		const now = options.now ?? new Date();
		const nowIso = now.toISOString();
		const cutoff30dIso = new Date(now.getTime() - 30 * 24 * 3600 * 1000).toISOString();
		const maxProjectSeats = Math.min(maxTotalSeats, options.projectSeats ?? 5);

		const allActive = (
			this.db
				.prepare(
					`SELECT * FROM episode_cards
					 WHERE status = 'active'
					   AND (expires_at IS NULL OR expires_at > ?)
					 ORDER BY updated_at DESC`,
				)
				.all(nowIso) as Array<Record<string, unknown>>
		).map(mapEpisodeCardRow);

		if (allActive.length === 0) return "";

		const projectPool: MaterializedEpisodeCard[] = [];
		const selectedIds = new Set<string>();

		if (currentProjectKey !== null) {
			const matchingProject = allActive
				.filter((c) => c.projectKey === currentProjectKey)
				.sort((a, b) => {
					const aOpen = a.openLoops.length > 0 ? 1 : 0;
					const bOpen = b.openLoops.length > 0 ? 1 : 0;
					if (aOpen !== bOpen) return bOpen - aOpen;
					return b.updatedAt.localeCompare(a.updatedAt);
				});
			for (const c of matchingProject.slice(0, maxProjectSeats)) {
				projectPool.push(c);
				selectedIds.add(c.rootId);
			}
		}

		const remainingSeats = Math.max(0, maxTotalSeats - projectPool.length);
		const globalPool: MaterializedEpisodeCard[] = [];
		const perExternalProjectCount = new Map<string, number>();

		for (const c of allActive) {
			if (globalPool.length >= remainingSeats) break;
			if (selectedIds.has(c.rootId)) continue;
			if (c.updatedAt < cutoff30dIso) continue;
			if (c.projectKey !== null) {
				const used = perExternalProjectCount.get(c.projectKey) ?? 0;
				if (used >= 2) continue;
				perExternalProjectCount.set(c.projectKey, used + 1);
			}
			globalPool.push(c);
			selectedIds.add(c.rootId);
		}

		if (projectPool.length === 0 && globalPool.length === 0) {
			return "";
		}

		const projectLines = projectPool.map(formatTocCardLine);
		const globalLines = globalPool.map(formatTocCardLine);

		const calcTotalTokens = (pLines: string[], gLines: string[]): number => {
			const combined = [...pLines, ...gLines].join("\n");
			return combined ? estimateTextTokens(combined) : 0;
		};

		// Trim global pool tail FIRST, then current project pool tail if still > 400 Tokens!
		while (globalLines.length > 0 && calcTotalTokens(projectLines, globalLines) > maxTokens) {
			globalLines.pop();
		}
		while (projectLines.length > 0 && calcTotalTokens(projectLines, globalLines) > maxTokens) {
			projectLines.pop();
		}

		return [...projectLines, ...globalLines].join("\n");
	}

	// -------------------------------------------------------------------------
	// 3. `memory_search` & `memory_get(id, includeRaw)` (Section 3.2.2)
	// -------------------------------------------------------------------------

	async searchEpisodes(rawQuery: string, options: MemorySearchOptions = {}): Promise<MemorySearchResponse> {
		const limit = Math.min(20, Math.max(1, options.limit ?? 6));
		const cosineFloor = options.cosineFloor ?? 0.5;
		const now = options.now ?? new Date();
		const nowIso = now.toISOString();

		const plan = buildSafeOrFtsMatchQuery(rawQuery);
		if (!plan.ftsMatchExpr && !rawQuery.trim()) {
			return { hits: [] };
		}

		// 1. Sparse FTS5 lane (Top-30)
		const ftsRanks = new Map<string, number>();
		if (plan.ftsMatchExpr) {
			try {
				const rows = this.db
					.prepare(
						`SELECT root_id, bm25(episode_fts) AS rank
						 FROM episode_fts
						 WHERE episode_fts MATCH ?
						 ORDER BY rank
						 LIMIT 30`,
					)
					.all(plan.ftsMatchExpr) as Array<{ root_id: string }>;
				rows.forEach((r, idx) => {
					ftsRanks.set(r.root_id, idx + 1);
				});
			} catch {
				// Ignore malformed edge-case MATCH token
			}
		}

		// 2. Dense `bge-m3` lane (Top-30) with offline degradation
		let degraded: "fts_only" | undefined;
		const vecRanks = new Map<string, number>();
		const vecCosines = new Map<string, number>();

		if (this.queryEmbedFn) {
			try {
				const qVec = await this.queryEmbedFn(rawQuery);
				const knn = this.queryEpisodeVectorKnn(qVec, 30);
				knn.forEach((item, idx) => {
					vecRanks.set(item.rootId, idx + 1);
					vecCosines.set(item.rootId, item.cosine);
				});
			} catch {
				degraded = "fts_only";
			}
		} else {
			degraded = "fts_only";
		}

		const candidateIds = new Set<string>([...ftsRanks.keys(), ...vecRanks.keys()]);
		if (candidateIds.size === 0) {
			return { hits: [], ...(degraded ? { degraded } : {}) };
		}

		const disableTimeDecay = Boolean(options.dateFrom || options.dateTo);
		// Theoretical maximum RRF score S_max:
		// Dual lane (0.5 / 0.5 weights -> sum = 1.0): max rank=1 in both lanes => 1 / (RRF_K + 1)
		// Single lane FTS-only (weight 1.0): max rank=1 => 1 / (RRF_K + 1)
		const sMax = 1 / (RRF_K + 1);

		const scored: MemorySearchHit[] = [];

		for (const rootId of candidateIds) {
			const card = this.getCard(rootId);
			if (!card) continue;
			if (!options.includeArchived) {
				if (card.status !== "active") continue;
				if (card.expiresAt && card.expiresAt <= nowIso) continue;
			}
			if (options.projectKey && card.projectKey !== options.projectKey) continue;
			if (options.dateFrom && card.updatedAt < options.dateFrom) continue;
			if (options.dateTo && card.updatedAt > options.dateTo) continue;

			const cos = vecCosines.get(rootId);
			const ftsRank = ftsRanks.get(rootId);
			const vecRank = vecRanks.get(rootId);

			// Semantic Cosine Floor Gate (`>= 0.50`), bypassed ONLY by deterministic high-specificity lexical hit!
			if (!degraded) {
				const passesCosine = cos !== undefined && cos >= cosineFloor;
				const passesLexicalBypass =
					ftsRank !== undefined &&
					hasDeterministicLexicalAnchorMatch(card, plan.quotedPhrases, plan.codeOrPathIdentifiers, rawQuery);
				if (!passesCosine && !passesLexicalBypass) {
					continue;
				}
			}

			let rrfScore = 0;
			if (degraded === "fts_only") {
				if (ftsRank !== undefined) {
					rrfScore = 1 / (RRF_K + ftsRank);
				}
			} else {
				if (ftsRank !== undefined) rrfScore += 0.5 * (1 / (RRF_K + ftsRank));
				if (vecRank !== undefined) rrfScore += 0.5 * (1 / (RRF_K + vecRank));
			}

			const relevanceScore = Math.min(1.0, rrfScore / sMax);
			const updatedMs = Date.parse(card.updatedAt);
			const ageDays = Number.isNaN(updatedMs) ? 0 : Math.max(0, (now.getTime() - updatedMs) / (24 * 3600 * 1000));
			const recencyDecay = disableTimeDecay ? 1.0 : 0.5 ** (ageDays / HALF_LIFE_DAYS);
			const finalScore = 0.8 * relevanceScore + 0.2 * recencyDecay;

			scored.push({
				id: card.rootId,
				date: card.updatedAt.slice(0, 10),
				projectLabel: card.projectLabel,
				confidence: card.confidence,
				topic: card.topic,
				summary: card.summary,
				finalScore: Math.round(finalScore * 10_000) / 10_000,
				relevanceScore: Math.round(relevanceScore * 10_000) / 10_000,
				recencyDecay: Math.round(recencyDecay * 10_000) / 10_000,
				...(cos !== undefined ? { cosineSimilarity: Math.round(cos * 10_000) / 10_000 } : {}),
			});
		}

		scored.sort((a, b) => b.finalScore - a.finalScore || b.date.localeCompare(a.date));
		return {
			hits: scored.slice(0, limit),
			...(degraded ? { degraded } : {}),
		};
	}

	/**
	 * Expand full materialized episode card by `rootId`.
	 * When `includeRaw === true`, walks the `parentId` tree chain in `evidence/sessions/<session_id>.jsonl`
	 * from `end_entry_id` back to `start_entry_id` (isolating off-branch `/tree` nodes!),
	 * returning `{ raw: null, reason: "session_deleted" }` gracefully if the session transcript was deleted!
	 */
	getEpisodeWithRaw(
		rootId: string,
		options: { includeRaw?: boolean; sessionsDir?: string } = {},
	): MemoryGetResponse | undefined {
		const card = this.getCard(rootId);
		if (!card) return undefined;
		if (!options.includeRaw) {
			return { card };
		}
		if (!options.sessionsDir || card.rawPointers.length === 0) {
			return { card, raw: null, reason: "entries_not_found" };
		}

		const slices: string[] = [];
		let anySessionDeleted = false;

		for (const ptr of card.rawPointers) {
			const sessionFile = findSessionFileOnDisk(options.sessionsDir, ptr.session_id);
			if (!sessionFile) {
				anySessionDeleted = true;
				continue;
			}
			const extracted = extractBranchRangeAlongParentChain(sessionFile, ptr.start_entry_id, ptr.end_entry_id);
			if (extracted) {
				slices.push(
					`--- [Session: ${ptr.session_id} (${ptr.start_entry_id}..${ptr.end_entry_id})] ---\n${extracted}`,
				);
			}
		}

		if (slices.length === 0 && anySessionDeleted) {
			return { card, raw: null, reason: "session_deleted" };
		}
		if (slices.length === 0) {
			return { card, raw: null, reason: "entries_not_found" };
		}
		return { card, raw: slices.join("\n\n") };
	}

	getCard(rootId: string): MaterializedEpisodeCard | undefined {
		return this.getCardUnlocked(rootId);
	}

	listCards(filter: { includeInactive?: boolean; projectKey?: string | null } = {}): MaterializedEpisodeCard[] {
		const clauses: string[] = [];
		const params: Array<string | null> = [];
		if (!filter.includeInactive) {
			clauses.push("status = 'active'");
		}
		if (filter.projectKey !== undefined) {
			if (filter.projectKey === null) {
				clauses.push("project_key IS NULL");
			} else {
				clauses.push("project_key = ?");
				params.push(filter.projectKey);
			}
		}
		const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.db
			.prepare(`SELECT * FROM episode_cards ${whereSql} ORDER BY updated_at DESC`)
			.all(...params) as Array<Record<string, unknown>>;
		return rows.map(mapEpisodeCardRow);
	}

	/** List active M2 card IDs whose `raw_pointers` reference `sessionId` (for `/sessions delete` impact preview). */
	findCardIdsReferencingSession(sessionId: string): string[] {
		const active = this.listCards({ includeInactive: false });
		return active.filter((c) => c.rawPointers.some((p) => p.session_id === sessionId)).map((c) => c.rootId);
	}

	// -------------------------------------------------------------------------
	// 4. SuppressedVectorBackend (`suppressed_meta` + `suppressed_vec`, >= 0.85 anti-resurrection)
	// -------------------------------------------------------------------------

	async checkSemanticSuppressed(
		slotKey: ProfileSlotKey,
		content: string,
		threshold: number,
	): Promise<{ matchedSupId: string | null; cosine: number; offline: boolean }> {
		const slotRows = this.db.prepare(`SELECT sup_id FROM suppressed_meta WHERE slot_key = ?`).all(slotKey) as Array<{
			sup_id: string;
		}>;
		if (slotRows.length === 0) {
			return { matchedSupId: null, cosine: 0, offline: false };
		}
		if (!this.queryEmbedFn) {
			return { matchedSupId: null, cosine: 0, offline: true };
		}
		try {
			const qVec = await this.queryEmbedFn(content);
			const allowedIds = new Set(slotRows.map((r) => r.sup_id));
			const knn = this.querySuppressedVectorKnn(qVec, Math.max(10, allowedIds.size));
			let bestId: string | null = null;
			let bestCos = 0;
			for (const hit of knn) {
				if (!allowedIds.has(hit.supId)) continue;
				if (hit.cosine > bestCos) {
					bestCos = hit.cosine;
					if (hit.cosine >= threshold) {
						bestId = hit.supId;
					}
				}
			}
			return { matchedSupId: bestId, cosine: bestCos, offline: false };
		} catch {
			return { matchedSupId: null, cosine: 0, offline: true };
		}
	}

	async upsertSuppressedVector(item: SuppressedItem): Promise<void> {
		this.db
			.prepare(
				`INSERT INTO suppressed_meta(sup_id, slot_key, content) VALUES (?, ?, ?)
				 ON CONFLICT(sup_id) DO UPDATE SET slot_key = excluded.slot_key, content = excluded.content`,
			)
			.run(item.id, item.slot_key, item.content);

		if (!this.queryEmbedFn && !this.batchEmbedFn) return;
		const vec = this.queryEmbedFn
			? await this.queryEmbedFn(item.content)
			: (await this.batchEmbedFn!([item.content]))[0];
		if (!vec || vec.length !== this.embeddingDim) return;
		const bytes = float32ToSqliteBytes(vec);

		if (this.vecAvailable) {
			this.db.prepare(`DELETE FROM suppressed_vec WHERE sup_id = ?`).run(item.id);
			this.db.prepare(`INSERT INTO suppressed_vec(sup_id, embedding) VALUES (?, ?)`).run(item.id, bytes);
		} else {
			this.db
				.prepare(`INSERT OR REPLACE INTO suppressed_vec_blob(sup_id, embedding) VALUES (?, ?)`)
				.run(item.id, bytes);
		}
	}

	deleteSuppressedVector(supId: string): void {
		this.db.prepare(`DELETE FROM suppressed_meta WHERE sup_id = ?`).run(supId);
		if (this.vecAvailable) {
			this.db.prepare(`DELETE FROM suppressed_vec WHERE sup_id = ?`).run(supId);
		} else {
			this.db.prepare(`DELETE FROM suppressed_vec_blob WHERE sup_id = ?`).run(supId);
		}
	}

	// -------------------------------------------------------------------------
	// Internal SQLite Helpers
	// -------------------------------------------------------------------------

	private getCardUnlocked(rootId: string): MaterializedEpisodeCard | undefined {
		const raw = this.db.prepare(`SELECT * FROM episode_cards WHERE root_id = ?`).get(rootId) as
			| Record<string, unknown>
			| undefined;
		return raw ? mapEpisodeCardRow(raw) : undefined;
	}

	private upsertCardAndFtsUnlocked(card: MaterializedEpisodeCard): void {
		this.db
			.prepare(
				`INSERT INTO episode_cards(
					root_id, status, project_key, project_label, topic, summary, context_prefix, confidence,
					decisions_json, open_loops_json, entities_json, artifacts_json, raw_pointers_json,
					expires_at, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(root_id) DO UPDATE SET
					status = excluded.status,
					project_key = excluded.project_key,
					project_label = excluded.project_label,
					topic = excluded.topic,
					summary = excluded.summary,
					context_prefix = excluded.context_prefix,
					confidence = excluded.confidence,
					decisions_json = excluded.decisions_json,
					open_loops_json = excluded.open_loops_json,
					entities_json = excluded.entities_json,
					artifacts_json = excluded.artifacts_json,
					raw_pointers_json = excluded.raw_pointers_json,
					expires_at = excluded.expires_at,
					updated_at = excluded.updated_at`,
			)
			.run(
				card.rootId,
				card.status,
				card.projectKey,
				card.projectLabel,
				card.topic,
				card.summary,
				card.contextPrefix,
				card.confidence,
				JSON.stringify(card.decisions),
				JSON.stringify(card.openLoops),
				JSON.stringify(card.entities),
				JSON.stringify(card.artifacts),
				JSON.stringify(card.rawPointers),
				card.expiresAt,
				card.createdAt,
				card.updatedAt,
			);

		this.deleteEpisodeFtsUnlocked(card.rootId);
		if (card.status === "active") {
			const combinedText = [
				card.topic,
				card.summary,
				...card.entities,
				...card.decisions,
				...card.openLoops,
				...card.artifacts,
			].join(" ");
			const segmented = segmentTextForFts(combinedText);
			this.db
				.prepare(`INSERT INTO episode_fts(root_id, content_segmented) VALUES (?, ?)`)
				.run(card.rootId, segmented);
		}
	}

	private deleteEpisodeFtsUnlocked(rootId: string): void {
		this.db.prepare(`DELETE FROM episode_fts WHERE root_id = ?`).run(rootId);
	}

	private upsertEpisodeVectorUnlocked(rootId: string, vec: Float32Array): void {
		if (vec.length !== this.embeddingDim) return;
		const bytes = float32ToSqliteBytes(vec);
		if (this.vecAvailable) {
			this.db.prepare(`DELETE FROM episode_vec WHERE root_id = ?`).run(rootId);
			this.db.prepare(`INSERT INTO episode_vec(root_id, embedding) VALUES (?, ?)`).run(rootId, bytes);
		} else {
			this.db
				.prepare(`INSERT OR REPLACE INTO episode_vec_blob(root_id, embedding) VALUES (?, ?)`)
				.run(rootId, bytes);
		}
	}

	private deleteEpisodeVectorUnlocked(rootId: string): void {
		if (this.vecAvailable) {
			this.db.prepare(`DELETE FROM episode_vec WHERE root_id = ?`).run(rootId);
		} else {
			this.db.prepare(`DELETE FROM episode_vec_blob WHERE root_id = ?`).run(rootId);
		}
	}

	private queryEpisodeVectorKnn(queryVec: Float32Array, topK: number): Array<{ rootId: string; cosine: number }> {
		if (queryVec.length !== this.embeddingDim) return [];
		const qBytes = float32ToSqliteBytes(queryVec);

		if (this.vecAvailable) {
			const rows = this.db
				.prepare(`SELECT root_id, distance FROM episode_vec WHERE embedding MATCH ? AND k = ?`)
				.all(qBytes, topK) as Array<{ root_id: string; distance: number }>;
			return rows.map((r) => ({
				rootId: r.root_id,
				cosine: unitL2DistanceToCosine(Number(r.distance)),
			}));
		}

		const rows = this.db.prepare(`SELECT root_id, embedding FROM episode_vec_blob`).all() as Array<{
			root_id: string;
			embedding: Uint8Array;
		}>;
		return rows
			.map((r) => ({
				rootId: r.root_id,
				cosine: cosineSimilarity(queryVec, sqliteBytesToFloat32(r.embedding)),
			}))
			.sort((a, b) => b.cosine - a.cosine)
			.slice(0, topK);
	}

	private querySuppressedVectorKnn(queryVec: Float32Array, topK: number): Array<{ supId: string; cosine: number }> {
		if (queryVec.length !== this.embeddingDim) return [];
		const qBytes = float32ToSqliteBytes(queryVec);

		if (this.vecAvailable) {
			const rows = this.db
				.prepare(`SELECT sup_id, distance FROM suppressed_vec WHERE embedding MATCH ? AND k = ?`)
				.all(qBytes, topK) as Array<{ sup_id: string; distance: number }>;
			return rows.map((r) => ({
				supId: r.sup_id,
				cosine: unitL2DistanceToCosine(Number(r.distance)),
			}));
		}

		const rows = this.db.prepare(`SELECT sup_id, embedding FROM suppressed_vec_blob`).all() as Array<{
			sup_id: string;
			embedding: Uint8Array;
		}>;
		return rows
			.map((r) => ({
				supId: r.sup_id,
				cosine: cosineSimilarity(queryVec, sqliteBytesToFloat32(r.embedding)),
			}))
			.sort((a, b) => b.cosine - a.cosine)
			.slice(0, topK);
	}
}

function buildEpisodeEmbeddingText(card: MaterializedEpisodeCard): string {
	return [card.contextPrefix, card.topic, card.summary, card.decisions.join("; "), card.openLoops.join("; ")]
		.filter(Boolean)
		.join("\n");
}

function formatTocCardLine(card: MaterializedEpisodeCard): string {
	const ymd = card.updatedAt.slice(0, 10);
	const topicChars = Array.from(card.topic.replace(/\s+/g, " ").trim());
	const shortTopic = topicChars.length <= 20 ? topicChars.join("") : `${topicChars.slice(0, 19).join("")}…`;
	return `[${card.rootId}] ${ymd} ${shortTopic} | 待办: ${card.openLoops.length}`;
}

function hasDeterministicLexicalAnchorMatch(
	card: MaterializedEpisodeCard,
	quotedPhrases: readonly string[],
	identifiers: readonly string[],
	rawQuery: string,
): boolean {
	const cardHaystack = [
		card.topic,
		card.summary,
		...card.entities,
		...card.artifacts,
		...card.decisions,
		...card.openLoops,
	]
		.join("\n")
		.toLowerCase();

	for (const phrase of quotedPhrases) {
		if (cardHaystack.includes(phrase.toLowerCase())) return true;
	}
	for (const id of identifiers) {
		if (cardHaystack.includes(id.toLowerCase())) return true;
	}
	const qLow = rawQuery.trim().toLowerCase();
	for (const ent of card.entities) {
		if (ent.length >= 2 && qLow.includes(ent.toLowerCase())) return true;
	}
	for (const art of card.artifacts) {
		const base = art.split("/").pop()?.toLowerCase() ?? art.toLowerCase();
		if (base.length >= 3 && qLow.includes(base)) return true;
	}
	return false;
}

function findSessionFileOnDisk(sessionsDir: string, sessionId: string): string | undefined {
	const direct = join(sessionsDir, `${sessionId}.jsonl`);
	if (existsSync(direct)) return direct;
	if (!existsSync(sessionsDir)) return undefined;
	for (const name of readdirSync(sessionsDir)) {
		if (name.endsWith(`_${sessionId}.jsonl`) || name === `${sessionId}.jsonl`) {
			return join(sessionsDir, name);
		}
	}
	return undefined;
}

/**
 * Walk `parentId` chain backwards from `endEntryId` to `startEntryId` inside a `pi` v3 tree JSONL file,
 * strictly isolating the target active branch and excluding abandoned `/tree` sibling branches!
 */
export function extractBranchRangeAlongParentChain(
	sessionFilePath: string,
	startEntryId: string,
	endEntryId: string,
): string | null {
	const parsed = parseSessionEntries(readFileSync(sessionFilePath, "utf8")).filter(
		(x): x is SessionEntry => x.type !== "session",
	);
	if (parsed.length === 0) return null;

	const byId = new Map<string, SessionEntry>();
	for (const entry of parsed) {
		byId.set(entry.id, entry);
	}

	const endEntry = byId.get(endEntryId) ?? parsed[parsed.length - 1];
	if (!endEntry) return null;

	const chainReversed: SessionEntry[] = [];
	let cursor: SessionEntry | undefined = endEntry;
	const visited = new Set<string>();

	while (cursor && !visited.has(cursor.id)) {
		visited.add(cursor.id);
		chainReversed.push(cursor);
		if (cursor.id === startEntryId) {
			break;
		}
		cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
	}

	const orderedChain = chainReversed.reverse();
	const lines: string[] = [];
	for (const entry of orderedChain) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "user") {
			const text =
				typeof msg.content === "string"
					? msg.content
					: msg.content
							.filter((b): b is { type: "text"; text: string } => b.type === "text")
							.map((b) => b.text)
							.join("\n");
			const clean = text.replace(/<agent_status>[\s\S]*?<\/agent_status>/g, "").trim();
			if (clean) lines.push(`[${entry.id}] User: ${clean}`);
		} else if (msg.role === "assistant") {
			const text = msg.content
				.filter((b): b is { type: "text"; text: string } => b.type === "text")
				.map((b) => b.text)
				.join("\n")
				.trim();
			if (text) lines.push(`[${entry.id}] Assistant: ${text}`);
		}
	}

	return lines.length > 0 ? lines.join("\n") : null;
}

function mergeDeduplicatedStrings(base: readonly string[], additions?: readonly string[]): string[] {
	if (!additions || additions.length === 0) return [...base];
	const set = new Set<string>(base);
	for (const item of additions) {
		if (item) set.add(item);
	}
	return [...set];
}

function mergeDeduplicatedPointers(
	base: readonly EpisodeRawPointer[],
	additions?: readonly EpisodeRawPointer[],
): EpisodeRawPointer[] {
	if (!additions || additions.length === 0) return base.map((p) => ({ ...p }));
	const out = base.map((p) => ({ ...p }));
	for (const add of additions) {
		const exists = out.some(
			(p) =>
				p.session_id === add.session_id &&
				p.start_entry_id === add.start_entry_id &&
				p.end_entry_id === add.end_entry_id,
		);
		if (!exists) out.push({ ...add });
	}
	return out;
}

function mapEpisodeCardRow(raw: Record<string, unknown>): MaterializedEpisodeCard {
	const parseArr = (v: unknown): string[] => {
		if (typeof v !== "string") return [];
		try {
			const p = JSON.parse(v);
			return Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [];
		} catch {
			return [];
		}
	};
	let pointers: EpisodeRawPointer[] = [];
	if (typeof raw.raw_pointers_json === "string") {
		try {
			const p = JSON.parse(raw.raw_pointers_json);
			if (Array.isArray(p)) pointers = p;
		} catch {
			pointers = [];
		}
	}
	return {
		rootId: String(raw.root_id),
		status: raw.status as MaterializedEpisodeCard["status"],
		projectKey: typeof raw.project_key === "string" ? raw.project_key : null,
		projectLabel: typeof raw.project_label === "string" ? raw.project_label : null,
		topic: String(raw.topic),
		summary: String(raw.summary),
		contextPrefix: String(raw.context_prefix),
		confidence: String(raw.confidence),
		decisions: parseArr(raw.decisions_json),
		openLoops: parseArr(raw.open_loops_json),
		entities: parseArr(raw.entities_json),
		artifacts: parseArr(raw.artifacts_json),
		rawPointers: pointers,
		expiresAt: typeof raw.expires_at === "string" ? raw.expires_at : null,
		createdAt: String(raw.created_at),
		updatedAt: String(raw.updated_at),
	};
}
