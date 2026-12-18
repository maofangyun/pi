// Single-database hybrid knowledge store `index/knowledge.sqlite` (Section 3.3, Data Model §19):
// - SQLite WAL + `file_manifest` + `chunks` + `chunks_fts` (Intl.Segmenter zh-CN) + `chunks_vec` (`sqlite-vec` 1024-dim + Float32 fallback)
// - Fixed 3-directory whitelist (`knowledge/notes/`, `knowledge/experience/`, `evidence/raw_docs/`)
// - `index_meta` compatibility check (`schema_version`, `embedding_model`, `embedding_dim`, `tokenizer`, `chunk_params`)
// - Marker-bounded `knowledge/notes/_index.md` auto-maintenance (`<!-- auto-index:start/end -->` + `<= 25` active `experience/` listing)
// - Immediate post-write single-file FTS5 sync in one transaction + immediate stale vector deletion (`vector_status = 'pending'`) + P4 micro-batch embedding.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import {
	CURRENT_CHUNK_PARAMS_VERSION,
	CURRENT_SCHEMA_VERSIONS,
	CURRENT_TOKENIZER_VERSION,
	checkIndexSignatureCompatibility,
	DEFAULT_EMBEDDING_DIM,
	type IndexEmbeddingSignature,
} from "../runtime/schema-version.ts";
import { AUTO_INDEX_END_MARKER, AUTO_INDEX_START_MARKER, type WorkspacePaths } from "../workspace.ts";
import { chunkKnowledgeDocument, type KnowledgeChunkRecord } from "./chunker.ts";
import type { OcrCacheStore } from "./ocr-cache.ts";
import {
	type FileManifestStatus,
	type KnowledgeDocType,
	type OfficeExtractOptions,
	type PdfExtractOptions,
	parseWorkspaceKnowledgeFile,
} from "./parser.ts";
import {
	buildSafeOrFtsMatchQuery,
	cosineSimilarity,
	float32ToSqliteBytes,
	openVectorCapableSqlite,
	sqliteBytesToFloat32,
	unitL2DistanceToCosine,
} from "./sqlite-vec-engine.ts";

export interface FileManifestRow {
	path: string;
	mtimeMs: number;
	size: number;
	sha256: string | null;
	status: FileManifestStatus;
	vectorStatus: "ready" | "pending";
	pendingOcrPages: number[];
	errorReason: string | null;
	totalPages: number | null;
}

export interface StoredKnowledgeChunk extends KnowledgeChunkRecord {
	totalPages: number | null;
}

export interface ScoredKnowledgeChunk {
	chunk: StoredKnowledgeChunk;
	score: number;
}

export interface KnowledgeMetadataFilter {
	docTypes?: ReadonlyArray<KnowledgeDocType>;
	/** Relative directory prefix filter (e.g. `notes/finance` or `knowledge/notes/finance`). */
	dir?: string;
	/** Tag intersection / match filter (matches if chunk carries at least one requested tag, case-insensitive). */
	tags?: ReadonlyArray<string>;
	includeDeprecatedExperience?: boolean;
}

export interface WhitelistedWorkspaceFile {
	absPath: string;
	relPath: string;
	docType: KnowledgeDocType;
	mtimeMs: number;
	size: number;
}

export interface SyncWorkspaceIndexOptions {
	mode?: "session_start" | "reindex" | "setup";
	fullRebuild?: boolean;
	/** Optional single file path (workspace-relative or absolute) for `/reindex <file>`. */
	targetPath?: string;
	/** Optional explicit OCR page allowlist from `/reindex <file> --pages 1-20`. */
	explicitAllowedOcrPages?: ReadonlySet<number>;
	/** Optional cap on files processed in one run (supports `/setup` batch checkpoint resume). */
	maxFilesToIndex?: number;
	/** Embed in background or inline during sync (default `true`). */
	runEmbeddings?: boolean;
	pdfOptions?: PdfExtractOptions;
	officeOptions?: OfficeExtractOptions;
	ocrCache?: OcrCacheStore;
	onProgress?: (done: number, total: number) => void;
}

export interface SyncWorkspaceIndexSummary {
	indexedFiles: number;
	skippedFiles: number;
	removedFiles: number;
	failedFiles: number;
	unsupportedFiles: number;
	remainingUnindexedFiles: number;
	totalChunks: number;
	embeddedChunks: number;
	scannedPdfNotices: Array<{ relPath: string; pages: number[]; status: FileManifestStatus }>;
	warnings: string[];
	signatureStaleWarning?: string;
}

export interface ExperienceBriefEntry {
	relPath: string;
	id: string;
	title: string;
	whenToUse: string;
	tags: string[];
	status: "active" | "deprecated";
	bodyCharCount: number;
}

export type KnowledgeQueryEmbedFn = (text: string) => Promise<Float32Array>;
export type KnowledgeBatchEmbedFn = (texts: readonly string[]) => Promise<Float32Array[]>;

/**
 * Scan ONLY the 3 whitelisted knowledge/evidence directories (Section 3.3.1, Data Model §19):
 * 1. `knowledge/notes/` (excluding `_index.md` and hidden `.` entries) -> `note`
 * 2. `knowledge/experience/` (`.md` files, excluding hidden `.` entries) -> `experience`
 * 3. `evidence/raw_docs/` (excluding hidden `.` entries) -> `raw_doc`
 * Explicitly excludes `knowledge/memory/`, `knowledge/skills/`, `knowledge/prompts/`, `.git/`.
 */
export function scanWhitelistedWorkspaceFiles(workspace: WorkspacePaths): WhitelistedWorkspaceFile[] {
	const results: WhitelistedWorkspaceFile[] = [];

	const walk = (dirAbs: string, docType: KnowledgeDocType) => {
		if (!existsSync(dirAbs)) return;
		const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (entry.name.startsWith(".") || entry.name.startsWith("~$")) continue;
			const fullPath = join(dirAbs, entry.name);
			if (entry.isDirectory()) {
				walk(fullPath, docType);
				continue;
			}
			if (!entry.isFile()) continue;
			if (docType === "note" && entry.name.toLowerCase() === "_index.md") continue;
			if (docType === "experience" && extname(entry.name).toLowerCase() !== ".md") continue;

			const st = statSync(fullPath);
			const relPath = relative(workspace.root, fullPath).replace(/\\/g, "/");
			results.push({
				absPath: fullPath,
				relPath,
				docType,
				mtimeMs: Math.floor(st.mtimeMs),
				size: st.size,
			});
		}
	};

	walk(workspace.notesDir, "note");
	walk(workspace.experienceDir, "experience");
	walk(workspace.rawDocsDir, "raw_doc");

	return results;
}

/** Classify whether an arbitrary path belongs to one of the 3 whitelisted knowledge index roots. */
export function classifyWhitelistedKnowledgePath(
	workspace: WorkspacePaths,
	targetPath: string,
): { absPath: string; relPath: string; docType: KnowledgeDocType } | null {
	const absPath = resolve(workspace.root, targetPath);
	const relPath = relative(workspace.root, absPath).replace(/\\/g, "/");
	if (relPath.startsWith("..") || relPath.includes(":")) return null;

	const segments = relPath.split("/");
	if (segments.some((s) => s.startsWith(".") || s.startsWith("~$"))) return null;

	const low = relPath.toLowerCase();
	if (low.startsWith("knowledge/notes/")) {
		if (basename(low) === "_index.md") return null;
		return { absPath, relPath, docType: "note" };
	}
	if (low.startsWith("knowledge/experience/")) {
		if (!low.endsWith(".md")) return null;
		return { absPath, relPath, docType: "experience" };
	}
	if (low.startsWith("evidence/raw_docs/")) {
		return { absPath, relPath, docType: "raw_doc" };
	}
	return null;
}

/** Inspect all `knowledge/experience/*.md` files on disk for `_index.md` (`<= 25` direct listing) and `/doctor` (`> 600` chars check). */
export function listWorkspaceExperienceEntries(workspace: WorkspacePaths): ExperienceBriefEntry[] {
	if (!existsSync(workspace.experienceDir)) return [];
	const out: ExperienceBriefEntry[] = [];

	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			if (entry.name.startsWith(".")) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
				try {
					const raw = readFileSync(full, "utf8").replace(/\r\n/g, "\n");
					const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(raw);
					const relPath = relative(workspace.root, full).replace(/\\/g, "/");
					const stem = basename(entry.name, extname(entry.name));
					const title =
						typeof frontmatter.title === "string" && frontmatter.title.trim() ? frontmatter.title.trim() : stem;
					const whenToUse = typeof frontmatter.when_to_use === "string" ? frontmatter.when_to_use.trim() : "";
					const tags = Array.isArray(frontmatter.tags)
						? frontmatter.tags
								.filter((t): t is string => typeof t === "string")
								.map((t) => t.trim())
								.filter(Boolean)
						: [];
					const status = frontmatter.status === "deprecated" ? "deprecated" : "active";
					out.push({
						relPath,
						id: stem,
						title,
						whenToUse,
						tags,
						status,
						bodyCharCount: body.replace(/\s+/g, "").length,
					});
				} catch {
					// Corrupted files are reported via file_manifest / doctor
				}
			}
		}
	};

	walk(workspace.experienceDir);
	return out;
}

/**
 * Pure derived single-database hybrid RAG store (`index/knowledge.sqlite`).
 */
export class KnowledgeDatabase {
	private readonly dbPath: string;
	private readonly db: DatabaseSync;
	private readonly vecAvailable: boolean;
	private readonly embeddingDim: number;
	private readonly currentSignature: IndexEmbeddingSignature;
	private queryEmbedFn?: KnowledgeQueryEmbedFn;
	private batchEmbedFn?: KnowledgeBatchEmbedFn;
	private signatureStaleReason: string | null = null;
	private backgroundEmbedChain: Promise<void> = Promise.resolve();
	private closed = false;

	constructor(
		dbPath: string,
		options: {
			embeddingModel?: string;
			embeddingDim?: number;
			rerankModel?: string;
			queryEmbedFn?: KnowledgeQueryEmbedFn;
			batchEmbedFn?: KnowledgeBatchEmbedFn;
			forceDisableVecExtension?: boolean;
		} = {},
	) {
		this.dbPath = dbPath;
		this.embeddingDim = options.embeddingDim ?? DEFAULT_EMBEDDING_DIM;
		this.queryEmbedFn = options.queryEmbedFn;
		this.batchEmbedFn = options.batchEmbedFn;
		this.currentSignature = {
			schemaVersion: CURRENT_SCHEMA_VERSIONS.index_meta,
			embedModel: options.embeddingModel ?? "bge-m3",
			embeddingDim: this.embeddingDim,
			...(options.rerankModel ? { rerankModel: options.rerankModel } : {}),
			tokenizerVersion: CURRENT_TOKENIZER_VERSION,
			chunkParamsVersion: CURRENT_CHUNK_PARAMS_VERSION,
		};

		const handle = openVectorCapableSqlite(dbPath, {
			forceDisableVecExtension: options.forceDisableVecExtension,
		});
		this.db = handle.db;
		this.vecAvailable = handle.vecAvailable;
		this.initSchemaAndVerifySignature();
	}

	setEmbedders(fns: { queryEmbedFn?: KnowledgeQueryEmbedFn; batchEmbedFn?: KnowledgeBatchEmbedFn }): void {
		if (fns.queryEmbedFn !== undefined) this.queryEmbedFn = fns.queryEmbedFn;
		if (fns.batchEmbedFn !== undefined) this.batchEmbedFn = fns.batchEmbedFn;
	}

	isSqliteVecLoaded(): boolean {
		return this.vecAvailable;
	}

	getDbPath(): string {
		return this.dbPath;
	}

	isSignatureStale(): boolean {
		return this.signatureStaleReason !== null;
	}

	getSignatureStaleReason(): string | null {
		return this.signatureStaleReason;
	}

	/** Wait for any queued post-write P4 background embedding tasks to settle (useful in tests & clean shutdown). */
	async flushBackgroundEmbeddings(): Promise<void> {
		await this.backgroundEmbedChain;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}

	checkIntegrity(): { ok: boolean; details: string[]; signatureStaleReason: string | null } {
		try {
			const rows = this.db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check?: string }>;
			const details = rows.map((r) => String(r.integrity_check ?? ""));
			return {
				ok: details.length === 1 && details[0]?.toLowerCase() === "ok",
				details,
				signatureStaleReason: this.signatureStaleReason,
			};
		} catch (error) {
			return {
				ok: false,
				details: [error instanceof Error ? error.message : String(error)],
				signatureStaleReason: this.signatureStaleReason,
			};
		}
	}

	private initSchemaAndVerifySignature(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS index_meta (
				key        TEXT PRIMARY KEY,
				value      TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS file_manifest (
				path              TEXT PRIMARY KEY,
				mtime_ms          INTEGER NOT NULL,
				size              INTEGER NOT NULL,
				sha256            TEXT,
				status            TEXT NOT NULL,
				vector_status     TEXT NOT NULL,
				pending_ocr_pages TEXT,
				error_reason      TEXT,
				total_pages       INTEGER
			);

			CREATE TABLE IF NOT EXISTS chunks (
				chunk_id          TEXT PRIMARY KEY,
				path              TEXT NOT NULL REFERENCES file_manifest(path) ON DELETE CASCADE,
				doc_type          TEXT NOT NULL,
				seq               INTEGER NOT NULL,
				title             TEXT,
				section           TEXT,
				page_range        TEXT,
				tags_json         TEXT,
				doc_date          TEXT,
				source_doc_json   TEXT,
				experience_status TEXT,
				struct_prefix     TEXT NOT NULL,
				content_raw       TEXT NOT NULL,
				content_segmented TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_chunks_path_seq ON chunks(path, seq);
			CREATE INDEX IF NOT EXISTS idx_chunks_doctype ON chunks(doc_type);

			CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
				chunk_id UNINDEXED,
				content_segmented,
				tokenize='unicode61'
			);
		`);

		if (this.vecAvailable) {
			this.db.exec(`
				CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(
					chunk_id TEXT PRIMARY KEY,
					embedding FLOAT[${this.embeddingDim}]
				);
			`);
		} else {
			this.db.exec(`
				CREATE TABLE IF NOT EXISTS chunks_vec_blob (
					chunk_id  TEXT PRIMARY KEY,
					embedding BLOB NOT NULL
				);
			`);
		}

		const metaRows = this.db.prepare("SELECT key, value FROM index_meta").all() as Array<{
			key: string;
			value: string;
		}>;
		if (metaRows.length === 0) {
			this.writeCurrentSignatureMeta();
			return;
		}

		const metaMap = new Map(metaRows.map((r) => [r.key, r.value]));
		const storedSig: Partial<IndexEmbeddingSignature> = {
			schemaVersion: metaMap.has("schema_version") ? Number.parseInt(metaMap.get("schema_version")!, 10) : undefined,
			embedModel: metaMap.get("embedding_model"),
			embeddingDim: metaMap.has("embedding_dim") ? Number.parseInt(metaMap.get("embedding_dim")!, 10) : undefined,
			rerankModel: metaMap.get("rerank_config"),
			tokenizerVersion: metaMap.get("tokenizer"),
			chunkParamsVersion: metaMap.get("chunk_params"),
		};

		// Rerank config change does not invalidate local `bge-m3` chunk vectors; check embedding/schema/tokenizer/chunk_params!
		const compat = checkIndexSignatureCompatibility(
			{ ...storedSig, rerankModel: undefined },
			{ ...this.currentSignature, rerankModel: undefined },
		);

		if (!compat.compatible) {
			this.signatureStaleReason = compat.reason;
			// Strictly forbid mixing old and new vectors: clear vector table and mark manifest rows pending!
			this.clearAllVectorsUnlocked();
		} else if (this.currentSignature.rerankModel) {
			this.setMeta("rerank_config", this.currentSignature.rerankModel);
		}
	}

	private writeCurrentSignatureMeta(): void {
		const nowIso = new Date().toISOString();
		this.setMeta("schema_version", String(this.currentSignature.schemaVersion ?? 1), nowIso);
		this.setMeta("embedding_model", this.currentSignature.embedModel, nowIso);
		this.setMeta("embedding_dim", String(this.currentSignature.embeddingDim ?? DEFAULT_EMBEDDING_DIM), nowIso);
		this.setMeta("tokenizer", this.currentSignature.tokenizerVersion, nowIso);
		this.setMeta("chunk_params", this.currentSignature.chunkParamsVersion, nowIso);
		if (this.currentSignature.rerankModel) {
			this.setMeta("rerank_config", this.currentSignature.rerankModel, nowIso);
		}
		this.signatureStaleReason = null;
	}

	private setMeta(key: string, value: string, nowIso = new Date().toISOString()): void {
		this.db
			.prepare(
				`INSERT INTO index_meta(key, value, updated_at) VALUES (?, ?, ?)
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
			)
			.run(key, value, nowIso);
	}

	private clearAllVectorsUnlocked(): void {
		if (this.vecAvailable) {
			this.db.exec("DELETE FROM chunks_vec;");
		} else {
			this.db.exec("DELETE FROM chunks_vec_blob;");
		}
		this.db.exec(
			`UPDATE file_manifest SET vector_status = 'pending' WHERE status IN ('indexed', 'partial_needs_ocr');`,
		);
	}

	// -------------------------------------------------------------------------
	// 1. Manifest & Stats Inspection
	// -------------------------------------------------------------------------

	countChunks(): number {
		const row = this.db.prepare("SELECT COUNT(*) AS cnt FROM chunks").get() as { cnt: number };
		return Number(row.cnt ?? 0);
	}

	listManifestRows(): FileManifestRow[] {
		const rows = this.db.prepare("SELECT * FROM file_manifest ORDER BY path ASC").all() as Array<
			Record<string, unknown>
		>;
		return rows.map(mapManifestRow);
	}

	getManifestRow(relPath: string): FileManifestRow | undefined {
		const norm = relPath.replace(/\\/g, "/");
		const row = this.db.prepare("SELECT * FROM file_manifest WHERE path = ?").get(norm) as
			| Record<string, unknown>
			| undefined;
		return row ? mapManifestRow(row) : undefined;
	}

	/** Return map of normalized relative PDF path -> totalPages for PA-CTX-05 citation verification. */
	getPdfPageCountsMap(): Record<string, number> {
		const rows = this.db
			.prepare("SELECT path, total_pages FROM file_manifest WHERE total_pages IS NOT NULL")
			.all() as Array<{ path: string; total_pages: number }>;
		const out: Record<string, number> = {};
		for (const r of rows) {
			out[r.path] = Number(r.total_pages);
		}
		return out;
	}

	/** Return concatenated raw chunk text per relative path for deterministic quote verification. */
	getIndexedCorpusByPath(): Record<string, string> {
		const rows = this.db.prepare("SELECT path, content_raw FROM chunks ORDER BY path ASC, seq ASC").all() as Array<{
			path: string;
			content_raw: string;
		}>;
		const out: Record<string, string[]> = {};
		for (const r of rows) {
			const bucket = out[r.path] ?? [];
			bucket.push(r.content_raw);
			out[r.path] = bucket;
		}
		const joined: Record<string, string> = {};
		for (const [k, parts] of Object.entries(out)) {
			joined[k] = parts.join("\n");
		}
		return joined;
	}

	// -------------------------------------------------------------------------
	// 2. Incremental & Resumable Workspace Sync + `_index.md` Maintenance
	// -------------------------------------------------------------------------

	async syncWorkspaceIndex(
		workspace: WorkspacePaths,
		options: SyncWorkspaceIndexOptions = {},
	): Promise<SyncWorkspaceIndexSummary> {
		const mode = options.mode ?? "reindex";
		const warnings: string[] = [];
		const scannedPdfNotices: Array<{ relPath: string; pages: number[]; status: FileManifestStatus }> = [];

		if (options.fullRebuild) {
			this.db.exec("BEGIN IMMEDIATE");
			try {
				this.db.exec("DELETE FROM chunks_fts;");
				if (this.vecAvailable) {
					this.db.exec("DELETE FROM chunks_vec;");
				} else {
					this.db.exec("DELETE FROM chunks_vec_blob;");
				}
				this.db.exec("DELETE FROM chunks;");
				this.db.exec("DELETE FROM file_manifest;");
				this.writeCurrentSignatureMeta();
				this.db.exec("COMMIT");
			} catch (error) {
				this.db.exec("ROLLBACK");
				throw error;
			}
		}

		if (this.signatureStaleReason && !options.fullRebuild) {
			warnings.push(this.signatureStaleReason);
		}

		let diskFiles: WhitelistedWorkspaceFile[];
		if (options.targetPath) {
			const classified = classifyWhitelistedKnowledgePath(workspace, options.targetPath);
			if (!classified) {
				throw new Error(
					`路径不在知识库检索白名单（knowledge/notes/、knowledge/experience/、evidence/raw_docs/）内：${options.targetPath}`,
				);
			}
			if (!existsSync(classified.absPath)) {
				this.removeFileFromIndexImmediate(workspace, classified.relPath);
				return {
					indexedFiles: 0,
					skippedFiles: 0,
					removedFiles: 1,
					failedFiles: 0,
					unsupportedFiles: 0,
					remainingUnindexedFiles: 0,
					totalChunks: this.countChunks(),
					embeddedChunks: 0,
					scannedPdfNotices: [],
					warnings,
				};
			}
			const st = statSync(classified.absPath);
			diskFiles = [
				{
					absPath: classified.absPath,
					relPath: classified.relPath,
					docType: classified.docType,
					mtimeMs: Math.floor(st.mtimeMs),
					size: st.size,
				},
			];
		} else {
			diskFiles = scanWhitelistedWorkspaceFiles(workspace);
		}

		const existingManifest = new Map(this.listManifestRows().map((r) => [r.path, r]));
		let removedFiles = 0;

		// Remove deleted files when running a full directory scan
		if (!options.targetPath) {
			const diskPathSet = new Set(diskFiles.map((f) => f.relPath));
			const toRemove = [...existingManifest.keys()].filter((p) => !diskPathSet.has(p));
			if (toRemove.length > 0) {
				this.db.exec("BEGIN IMMEDIATE");
				try {
					for (const deadPath of toRemove) {
						this.deleteFileRowsUnlocked(deadPath);
						existingManifest.delete(deadPath);
						removedFiles += 1;
					}
					this.db.exec("COMMIT");
				} catch (error) {
					this.db.exec("ROLLBACK");
					throw error;
				}
			}
		}

		let indexedFiles = 0;
		let skippedFiles = 0;
		let failedFiles = 0;
		let unsupportedFiles = 0;
		const pathsNeedingEmbedding = new Set<string>();

		// Determine which files actually need work
		const workQueue: WhitelistedWorkspaceFile[] = [];
		for (const file of diskFiles) {
			const prev = existingManifest.get(file.relPath);
			const fastUnchanged = prev !== undefined && prev.mtimeMs === file.mtimeMs && prev.size === file.size;

			if (fastUnchanged && !options.targetPath) {
				if (mode === "session_start" || mode === "setup") {
					// On startup / setup resume: skip unchanged files (including previously skipped/failed/unsupported) to prevent idle spin!
					skippedFiles += 1;
					if (
						prev.vectorStatus === "pending" &&
						(prev.status === "indexed" || prev.status === "partial_needs_ocr")
					) {
						pathsNeedingEmbedding.add(file.relPath);
					}
					continue;
				}
				// mode === "reindex": re-attempt recoverable statuses (`unsupported`, `skipped_needs_ocr`, `partial_needs_ocr`, `skipped_missing_parser`)
				const shouldRetryOnReindex =
					prev.status === "unsupported" ||
					prev.status === "skipped_needs_ocr" ||
					prev.status === "partial_needs_ocr" ||
					prev.status === "skipped_missing_parser";
				if (!shouldRetryOnReindex) {
					skippedFiles += 1;
					if (prev.vectorStatus === "pending" && prev.status === "indexed") {
						pathsNeedingEmbedding.add(file.relPath);
					}
					continue;
				}
			}

			workQueue.push(file);
		}

		const cap = options.maxFilesToIndex !== undefined ? Math.max(1, options.maxFilesToIndex) : workQueue.length;
		const sliceToProcess = workQueue.slice(0, cap);
		const remainingUnindexedFiles = Math.max(0, workQueue.length - sliceToProcess.length);

		for (let idx = 0; idx < sliceToProcess.length; idx++) {
			const file = sliceToProcess[idx]!;
			const prev = existingManifest.get(file.relPath);

			let rawBuf: Buffer;
			try {
				rawBuf = readFileSync(file.absPath);
			} catch (error) {
				failedFiles += 1;
				warnings.push(`读取失败 ${file.relPath}: ${error instanceof Error ? error.message : String(error)}`);
				continue;
			}
			const fileSha256 = createHash("sha256").update(rawBuf).digest("hex");

			// Secondary hash check: if content sha256 is identical and already cleanly indexed (without explicit OCR override), just bump mtime/size!
			if (prev && prev.sha256 === fileSha256 && prev.status === "indexed" && !options.explicitAllowedOcrPages) {
				this.db
					.prepare("UPDATE file_manifest SET mtime_ms = ?, size = ? WHERE path = ?")
					.run(file.mtimeMs, file.size, file.relPath);
				skippedFiles += 1;
				if (prev.vectorStatus === "pending") {
					pathsNeedingEmbedding.add(file.relPath);
				}
				options.onProgress?.(idx + 1, sliceToProcess.length);
				continue;
			}

			const outcome = await parseWorkspaceKnowledgeFile({
				absPath: file.absPath,
				relPath: file.relPath,
				docType: file.docType,
				fileSha256,
				pdfOptions: {
					...options.pdfOptions,
					ocrCache: options.ocrCache ?? options.pdfOptions?.ocrCache,
					explicitAllowedOcrPages: options.explicitAllowedOcrPages ?? options.pdfOptions?.explicitAllowedOcrPages,
				},
				officeOptions: options.officeOptions,
			});

			const chunks = outcome.document ? chunkKnowledgeDocument(outcome.document) : [];
			this.persistSingleFileOutcomeTransaction({
				relPath: file.relPath,
				mtimeMs: file.mtimeMs,
				size: file.size,
				sha256: outcome.fileSha256,
				status: outcome.status,
				pendingOcrPages: outcome.pendingOcrPages ?? [],
				errorReason: outcome.errorReason ?? null,
				totalPages: outcome.document?.totalPages ?? null,
				chunks,
			});

			if (outcome.status === "indexed" || outcome.status === "partial_needs_ocr") {
				indexedFiles += 1;
				if (chunks.length > 0) {
					pathsNeedingEmbedding.add(file.relPath);
				}
				if (outcome.status === "partial_needs_ocr" && outcome.pendingOcrPages?.length) {
					scannedPdfNotices.push({
						relPath: file.relPath,
						pages: outcome.pendingOcrPages,
						status: outcome.status,
					});
				}
			} else if (outcome.status === "skipped_needs_ocr") {
				skippedFiles += 1;
				scannedPdfNotices.push({
					relPath: file.relPath,
					pages: outcome.pendingOcrPages ?? [],
					status: outcome.status,
				});
			} else if (outcome.status === "unsupported") {
				unsupportedFiles += 1;
			} else if (outcome.status === "failed_corrupted") {
				failedFiles += 1;
				warnings.push(`解析失败 ${file.relPath}: ${outcome.errorReason ?? "corrupted"}`);
			} else {
				skippedFiles += 1;
				if (outcome.errorReason) {
					warnings.push(`跳过 ${file.relPath} (${outcome.status}): ${outcome.errorReason}`);
				}
			}

			options.onProgress?.(idx + 1, sliceToProcess.length);
		}

		// Auto-refresh `knowledge/notes/_index.md` marker region whenever files were indexed or removed
		if (indexedFiles > 0 || removedFiles > 0) {
			refreshNotesIndexMarkdown(workspace);
		}

		let embeddedChunks = 0;
		const shouldRunEmbeddings = (options.runEmbeddings ?? true) && !this.signatureStaleReason;
		if (shouldRunEmbeddings && pathsNeedingEmbedding.size > 0) {
			embeddedChunks = await this.embedPendingChunksForPaths([...pathsNeedingEmbedding]);
		}

		return {
			indexedFiles,
			skippedFiles,
			removedFiles,
			failedFiles,
			unsupportedFiles,
			remainingUnindexedFiles,
			totalChunks: this.countChunks(),
			embeddedChunks,
			scannedPdfNotices,
			warnings,
			...(this.signatureStaleReason ? { signatureStaleWarning: this.signatureStaleReason } : {}),
		};
	}

	/**
	 * Immediate post-write single-file FTS5 sync (Section 3.3.3, Data Model §19):
	 * - Executes synchronously for MD/TXT (`notes/` & `experience/`) in ONE SQLite transaction:
	 *   updates `file_manifest` + `chunks` + `chunks_fts`, **immediately deletes all old `chunks_vec` rows**,
	 *   and sets `vector_status = 'pending'` so subsequent `search_knowledge` finds the edited note via FTS5
	 *   with ZERO stale vector leakage!
	 * - Refreshes `knowledge/notes/_index.md` marker block.
	 * - Queues low-priority P4 `bge-m3` micro-batch embedding in the background.
	 */
	async syncSingleWrittenFileImmediate(
		workspace: WorkspacePaths,
		targetPath: string,
		options: { awaitEmbedding?: boolean; pdfOptions?: PdfExtractOptions; ocrCache?: OcrCacheStore } = {},
	): Promise<{ synced: boolean; relPath?: string; chunkCount: number }> {
		const classified = classifyWhitelistedKnowledgePath(workspace, targetPath);
		if (!classified) {
			return { synced: false, chunkCount: 0 };
		}

		if (!existsSync(classified.absPath)) {
			this.removeFileFromIndexImmediate(workspace, classified.relPath);
			return { synced: true, relPath: classified.relPath, chunkCount: 0 };
		}

		const st = statSync(classified.absPath);
		const outcome = await parseWorkspaceKnowledgeFile({
			absPath: classified.absPath,
			relPath: classified.relPath,
			docType: classified.docType,
			pdfOptions: {
				...options.pdfOptions,
				ocrCache: options.ocrCache ?? options.pdfOptions?.ocrCache,
			},
		});
		const chunks = outcome.document ? chunkKnowledgeDocument(outcome.document) : [];

		this.persistSingleFileOutcomeTransaction({
			relPath: classified.relPath,
			mtimeMs: Math.floor(st.mtimeMs),
			size: st.size,
			sha256: outcome.fileSha256,
			status: outcome.status,
			pendingOcrPages: outcome.pendingOcrPages ?? [],
			errorReason: outcome.errorReason ?? null,
			totalPages: outcome.document?.totalPages ?? null,
			chunks,
		});

		refreshNotesIndexMarkdown(workspace);

		if (chunks.length > 0 && !this.signatureStaleReason) {
			const job = async () => {
				await this.embedPendingChunksForPaths([classified.relPath]);
			};
			this.backgroundEmbedChain = this.backgroundEmbedChain.then(job, job);
			if (options.awaitEmbedding) {
				await this.backgroundEmbedChain;
			}
		}

		return {
			synced: true,
			relPath: classified.relPath,
			chunkCount: chunks.length,
		};
	}

	/** Immediately remove a deleted/renamed-from whitelisted file and its chunks/vectors in a single transaction. */
	removeFileFromIndexImmediate(workspace: WorkspacePaths, targetPath: string): boolean {
		const classified = classifyWhitelistedKnowledgePath(workspace, targetPath);
		const relPath = classified ? classified.relPath : targetPath.replace(/\\/g, "/");
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const deleted = this.deleteFileRowsUnlocked(relPath);
			this.db.exec("COMMIT");
			if (deleted) {
				refreshNotesIndexMarkdown(workspace);
			}
			return deleted;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private persistSingleFileOutcomeTransaction(params: {
		relPath: string;
		mtimeMs: number;
		size: number;
		sha256: string;
		status: FileManifestStatus;
		pendingOcrPages: readonly number[];
		errorReason: string | null;
		totalPages: number | null;
		chunks: readonly KnowledgeChunkRecord[];
	}): void {
		const vectorStatus: "ready" | "pending" = params.chunks.length > 0 ? "pending" : "ready";
		const pendingJson = params.pendingOcrPages.length > 0 ? JSON.stringify(params.pendingOcrPages) : null;

		this.db.exec("BEGIN IMMEDIATE");
		try {
			// Delete any previous chunks, FTS rows, and vectors for `relPath` FIRST so zero stale vectors survive!
			this.deleteChunksAndVectorsForPathUnlocked(params.relPath);

			this.db
				.prepare(
					`INSERT INTO file_manifest(
						path, mtime_ms, size, sha256, status, vector_status, pending_ocr_pages, error_reason, total_pages
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(path) DO UPDATE SET
						mtime_ms = excluded.mtime_ms,
						size = excluded.size,
						sha256 = excluded.sha256,
						status = excluded.status,
						vector_status = excluded.vector_status,
						pending_ocr_pages = excluded.pending_ocr_pages,
						error_reason = excluded.error_reason,
						total_pages = excluded.total_pages`,
				)
				.run(
					params.relPath,
					params.mtimeMs,
					params.size,
					params.sha256,
					params.status,
					vectorStatus,
					pendingJson,
					params.errorReason,
					params.totalPages,
				);

			const insertChunkStmt = this.db.prepare(
				`INSERT INTO chunks(
					chunk_id, path, doc_type, seq, title, section, page_range,
					tags_json, doc_date, source_doc_json, experience_status,
					struct_prefix, content_raw, content_segmented
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			);
			const insertFtsStmt = this.db.prepare(`INSERT INTO chunks_fts(chunk_id, content_segmented) VALUES (?, ?)`);

			for (const chunk of params.chunks) {
				// Defensive clear of `chunk_id` in vector table as well in case deterministic IDs match previous seq
				this.deleteChunkVectorByIdUnlocked(chunk.chunkId);
				insertChunkStmt.run(
					chunk.chunkId,
					chunk.path,
					chunk.docType,
					chunk.seq,
					chunk.title,
					chunk.section,
					chunk.pageRange,
					JSON.stringify(chunk.tags),
					chunk.docDate,
					JSON.stringify(chunk.sourceDocs),
					chunk.experienceStatus,
					chunk.structPrefix,
					chunk.contentRaw,
					chunk.contentSegmented,
				);
				insertFtsStmt.run(chunk.chunkId, chunk.contentSegmented);
			}

			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	private deleteFileRowsUnlocked(relPath: string): boolean {
		this.deleteChunksAndVectorsForPathUnlocked(relPath);
		const res = this.db.prepare("DELETE FROM file_manifest WHERE path = ?").run(relPath);
		return Number(res.changes ?? 0) > 0;
	}

	private deleteChunksAndVectorsForPathUnlocked(relPath: string): void {
		const oldChunkRows = this.db.prepare("SELECT chunk_id FROM chunks WHERE path = ?").all(relPath) as Array<{
			chunk_id: string;
		}>;
		for (const row of oldChunkRows) {
			this.db.prepare("DELETE FROM chunks_fts WHERE chunk_id = ?").run(row.chunk_id);
			this.deleteChunkVectorByIdUnlocked(row.chunk_id);
		}
		this.db.prepare("DELETE FROM chunks WHERE path = ?").run(relPath);
	}

	private deleteChunkVectorByIdUnlocked(chunkId: string): void {
		if (this.vecAvailable) {
			this.db.prepare("DELETE FROM chunks_vec WHERE chunk_id = ?").run(chunkId);
		} else {
			this.db.prepare("DELETE FROM chunks_vec_blob WHERE chunk_id = ?").run(chunkId);
		}
	}

	/** Embed pending chunks for the specified paths using `batchEmbedFn` (or `queryEmbedFn`). */
	async embedPendingChunksForPaths(relPaths: readonly string[]): Promise<number> {
		if (relPaths.length === 0 || this.closed || this.signatureStaleReason) return 0;
		if (!this.batchEmbedFn && !this.queryEmbedFn) return 0;

		let totalEmbedded = 0;
		for (const relPath of relPaths) {
			if (this.closed) break;
			const manifest = this.getManifestRow(relPath);
			if (!manifest || manifest.vectorStatus === "ready") continue;

			const chunkRows = this.db
				.prepare(
					"SELECT chunk_id, struct_prefix, content_raw, sha256 FROM chunks JOIN file_manifest USING(path) WHERE path = ? ORDER BY seq ASC",
				)
				.all(relPath) as Array<{
				chunk_id: string;
				struct_prefix: string;
				content_raw: string;
				sha256: string | null;
			}>;

			if (chunkRows.length === 0) {
				this.db.prepare("UPDATE file_manifest SET vector_status = 'ready' WHERE path = ?").run(relPath);
				continue;
			}

			const snapshotSha = chunkRows[0]?.sha256 ?? null;
			const textsToEmbed = chunkRows.map((c) => `${c.struct_prefix}\n${c.content_raw}`);

			try {
				let vectors: Float32Array[];
				if (this.batchEmbedFn) {
					vectors = await this.batchEmbedFn(textsToEmbed);
				} else {
					vectors = [];
					for (const t of textsToEmbed) {
						vectors.push(await this.queryEmbedFn!(t));
					}
				}
				if (vectors.length !== chunkRows.length || this.closed) continue;

				this.db.exec("BEGIN IMMEDIATE");
				try {
					// Verify the file was not modified again while background embedding was running!
					const current = this.getManifestRow(relPath);
					if (!current || current.sha256 !== snapshotSha) {
						this.db.exec("ROLLBACK");
						continue;
					}
					for (let i = 0; i < chunkRows.length; i++) {
						this.upsertChunkVectorUnlocked(chunkRows[i]!.chunk_id, vectors[i]!);
					}
					this.db.prepare("UPDATE file_manifest SET vector_status = 'ready' WHERE path = ?").run(relPath);
					this.db.exec("COMMIT");
					totalEmbedded += chunkRows.length;
				} catch (err) {
					this.db.exec("ROLLBACK");
					throw err;
				}
			} catch {
				// Offline Ollama leaves `vector_status = 'pending'` and FTS5 intact!
			}
		}
		return totalEmbedded;
	}

	private upsertChunkVectorUnlocked(chunkId: string, vec: Float32Array): void {
		const bytes = float32ToSqliteBytes(vec);
		if (this.vecAvailable) {
			this.db.prepare("DELETE FROM chunks_vec WHERE chunk_id = ?").run(chunkId);
			this.db.prepare("INSERT INTO chunks_vec(chunk_id, embedding) VALUES (?, ?)").run(chunkId, bytes);
		} else {
			this.db
				.prepare(
					`INSERT INTO chunks_vec_blob(chunk_id, embedding) VALUES (?, ?)
					 ON CONFLICT(chunk_id) DO UPDATE SET embedding = excluded.embedding`,
				)
				.run(chunkId, bytes);
		}
	}

	// -------------------------------------------------------------------------
	// 3. Dual-Lane Search Primitives (FTS5 OR+BM25 & sqlite-vec oversampling)
	// -------------------------------------------------------------------------

	/** Sparse FTS5 lane using stopword-filtered `OR` + `bm25(chunks_fts)` ranking. */
	searchFtsBm25(rawQuery: string, limit = 30, filter?: KnowledgeMetadataFilter): ScoredKnowledgeChunk[] {
		const plan = buildSafeOrFtsMatchQuery(rawQuery);
		if (!plan.ftsMatchExpr) return [];

		// Oversample 4x when metadata filters are active so post-filtering preserves Top-30 recall
		const hasFilter = hasActiveMetadataFilter(filter);
		const sqlLimit = hasFilter ? Math.max(120, limit * 4) : Math.max(limit * 2, 30);

		let ftsRows: Array<{ chunk_id: string; rank: number }>;
		try {
			ftsRows = this.db
				.prepare(
					`SELECT chunk_id, bm25(chunks_fts) AS rank
					 FROM chunks_fts
					 WHERE chunks_fts MATCH ?
					 ORDER BY rank ASC
					 LIMIT ?`,
				)
				.all(plan.ftsMatchExpr, sqlLimit) as Array<{ chunk_id: string; rank: number }>;
		} catch {
			return [];
		}

		const out: ScoredKnowledgeChunk[] = [];
		for (const row of ftsRows) {
			const chunk = this.getChunkById(row.chunk_id);
			if (!chunk) continue;
			if (!matchesKnowledgeFilter(chunk, filter)) continue;
			// SQLite FTS5 `bm25()` returns negative numbers (more negative = better match)
			out.push({
				chunk,
				score: Math.abs(Number(row.rank ?? 0)),
			});
			if (out.length >= limit) break;
		}
		return out;
	}

	/**
	 * Dense `bge-m3` lane via `sqlite-vec` (or Float32 BLOB fallback):
	 * Automatically oversamples `30 -> 120` when metadata filter (`type`/`dir`/`tags`) or deprecated-experience filter applies!
	 */
	searchDenseVector(queryVector: Float32Array, limit = 30, filter?: KnowledgeMetadataFilter): ScoredKnowledgeChunk[] {
		if (this.signatureStaleReason) {
			return [];
		}
		const oversampleK = hasActiveMetadataFilter(filter) ? Math.max(120, limit * 4) : Math.max(60, limit * 2);

		let rawHits: Array<{ chunkId: string; cosine: number }>;
		if (this.vecAvailable) {
			const totalRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM chunks_vec").get() as { cnt: number };
			const totalCount = Number(totalRow.cnt ?? 0);
			if (totalCount === 0) return [];
			const k = Math.min(totalCount, oversampleK);
			const qBytes = float32ToSqliteBytes(queryVector);
			const rows = this.db
				.prepare(
					`SELECT chunk_id, distance
					 FROM chunks_vec
					 WHERE embedding MATCH ? AND k = ?
					 ORDER BY distance ASC`,
				)
				.all(qBytes, k) as Array<{ chunk_id: string; distance: number }>;
			rawHits = rows.map((r) => ({
				chunkId: r.chunk_id,
				cosine: unitL2DistanceToCosine(Number(r.distance)),
			}));
		} else {
			const rows = this.db.prepare("SELECT chunk_id, embedding FROM chunks_vec_blob").all() as Array<{
				chunk_id: string;
				embedding: Uint8Array;
			}>;
			rawHits = rows
				.map((r) => ({
					chunkId: r.chunk_id,
					cosine: cosineSimilarity(queryVector, sqliteBytesToFloat32(r.embedding)),
				}))
				.sort((a, b) => b.cosine - a.cosine)
				.slice(0, oversampleK);
		}

		const out: ScoredKnowledgeChunk[] = [];
		for (const hit of rawHits) {
			const chunk = this.getChunkById(hit.chunkId);
			if (!chunk) continue;
			if (!matchesKnowledgeFilter(chunk, filter)) continue;
			out.push({
				chunk,
				score: hit.cosine,
			});
			if (out.length >= limit) break;
		}
		return out;
	}

	getChunkById(chunkId: string): StoredKnowledgeChunk | undefined {
		const row = this.db
			.prepare(
				`SELECT c.*, m.total_pages
				 FROM chunks c
				 JOIN file_manifest m ON m.path = c.path
				 WHERE c.chunk_id = ?`,
			)
			.get(chunkId) as Record<string, unknown> | undefined;
		return row ? mapStoredChunkRow(row) : undefined;
	}
}

/**
 * Maintain the `<!-- auto-index:start --> ... <!-- auto-index:end -->` region of `knowledge/notes/_index.md`
 * without ever overwriting user-handwritten prose outside the markers!
 * Also directly lists active `knowledge/experience/*.md` entries (`id + title + when_to_use`) when active count `<= 25`!
 */
export function refreshNotesIndexMarkdown(workspace: WorkspacePaths): void {
	const indexFile = workspace.notesIndexFile;
	const noteEntries: Array<{ relToNotes: string; title: string; tags: string[]; updated: string }> = [];

	const walkNotes = (dirAbs: string) => {
		if (!existsSync(dirAbs)) return;
		for (const entry of readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			if (entry.name.startsWith(".") || entry.name.startsWith("~$")) continue;
			const full = join(dirAbs, entry.name);
			if (entry.isDirectory()) {
				walkNotes(full);
			} else if (entry.isFile() && entry.name.toLowerCase() !== "_index.md") {
				const ext = extname(entry.name).toLowerCase();
				if (ext !== ".md" && ext !== ".txt") continue;
				const relToNotes = relative(workspace.notesDir, full).replace(/\\/g, "/");
				const st = statSync(full);
				let title = basename(entry.name, ext);
				let tags: string[] = [];
				let updated = new Date(st.mtimeMs).toISOString().slice(0, 10);
				if (ext === ".md") {
					try {
						const raw = readFileSync(full, "utf8").replace(/\r\n/g, "\n");
						const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(raw);
						if (typeof frontmatter.title === "string" && frontmatter.title.trim()) {
							title = frontmatter.title.trim();
						} else {
							const h1 = /^#\s+(.+?)\s*$/m.exec(body);
							if (h1?.[1]) title = h1[1].trim();
						}
						if (Array.isArray(frontmatter.tags)) {
							tags = frontmatter.tags
								.filter((t): t is string => typeof t === "string")
								.map((t) => t.trim())
								.filter(Boolean);
						}
						if (typeof frontmatter.updated === "string" && frontmatter.updated.trim()) {
							updated = frontmatter.updated.trim().slice(0, 10);
						} else if (typeof frontmatter.date === "string" && frontmatter.date.trim()) {
							updated = frontmatter.date.trim().slice(0, 10);
						}
					} catch {
						// Keep filename fallback
					}
				}
				noteEntries.push({ relToNotes, title, tags, updated });
			}
		}
	};
	walkNotes(workspace.notesDir);

	const activeExperiences = listWorkspaceExperienceEntries(workspace).filter((e) => e.status === "active");

	const autoLines: string[] = ["## 自动索引目录（勿手动编辑标记块内部）", ""];
	if (noteEntries.length === 0) {
		autoLines.push("<!-- 暂无已索引笔记 -->");
	} else {
		for (const item of noteEntries) {
			const tagStr = item.tags.length > 0 ? ` [${item.tags.join(", ")}]` : "";
			autoLines.push(`- \`notes/${item.relToNotes}\` — **${item.title}**${tagStr} (${item.updated})`);
		}
	}

	if (activeExperiences.length > 0 && activeExperiences.length <= 25) {
		autoLines.push("", "### 行动经验（程序记忆 <= 25 篇直显）", "");
		for (const exp of activeExperiences) {
			autoLines.push(`- \`${exp.id}\` (\`${exp.relPath}\`) — **${exp.title}**：适用条件：${exp.whenToUse}`);
		}
	}

	const replacementBlock = `${AUTO_INDEX_START_MARKER}\n${autoLines.join("\n")}\n${AUTO_INDEX_END_MARKER}`;

	let existingText = "";
	if (existsSync(indexFile)) {
		existingText = readFileSync(indexFile, "utf8").replace(/\r\n/g, "\n");
	}

	const startIdx = existingText.indexOf(AUTO_INDEX_START_MARKER);
	const endIdx = existingText.indexOf(AUTO_INDEX_END_MARKER);

	let nextContent: string;
	if (startIdx >= 0 && endIdx > startIdx) {
		const before = existingText.slice(0, startIdx);
		const after = existingText.slice(endIdx + AUTO_INDEX_END_MARKER.length);
		nextContent = `${before}${replacementBlock}${after}`;
	} else if (existingText.trim().length > 0) {
		nextContent = `${existingText.trimEnd()}\n\n${replacementBlock}\n`;
	} else {
		nextContent = `# 个人知识库目录说明\n\n> 本区为手写说明，自动维护不会覆盖。\n\n${replacementBlock}\n`;
	}

	writeFileSync(indexFile, nextContent, "utf8");
}

function hasActiveMetadataFilter(filter?: KnowledgeMetadataFilter): boolean {
	if (!filter) return false;
	return Boolean(
		(filter.docTypes && filter.docTypes.length > 0 && filter.docTypes.length < 3) ||
			(filter.dir && filter.dir.trim().length > 0) ||
			(filter.tags && filter.tags.length > 0),
	);
}

function normalizeDirPrefixFilter(rawDir: string): string {
	let d = rawDir
		.trim()
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "")
		.toLowerCase();
	if (!d) return "";
	if (d === "notes" || d.startsWith("notes/")) {
		d = `knowledge/${d}`;
	} else if (d === "experience" || d.startsWith("experience/")) {
		d = `knowledge/${d}`;
	} else if (d === "raw_docs" || d.startsWith("raw_docs/")) {
		d = `evidence/${d}`;
	}
	return d;
}

function matchesKnowledgeFilter(chunk: StoredKnowledgeChunk, filter?: KnowledgeMetadataFilter): boolean {
	if (
		!filter?.includeDeprecatedExperience &&
		chunk.docType === "experience" &&
		chunk.experienceStatus === "deprecated"
	) {
		return false;
	}
	if (!filter) return true;

	if (filter.docTypes && filter.docTypes.length > 0 && !filter.docTypes.includes(chunk.docType)) {
		return false;
	}

	if (filter.dir?.trim()) {
		const normDir = normalizeDirPrefixFilter(filter.dir);
		const chunkPathLow = chunk.path.toLowerCase();
		if (normDir && chunkPathLow !== normDir && !chunkPathLow.startsWith(`${normDir}/`)) {
			return false;
		}
	}

	if (filter.tags && filter.tags.length > 0) {
		const chunkTagSet = new Set(chunk.tags.map((t) => t.toLowerCase()));
		const anyMatch = filter.tags.some((reqTag) => chunkTagSet.has(reqTag.trim().toLowerCase()));
		if (!anyMatch) return false;
	}

	return true;
}

function mapManifestRow(row: Record<string, unknown>): FileManifestRow {
	let pendingOcrPages: number[] = [];
	if (typeof row.pending_ocr_pages === "string" && row.pending_ocr_pages) {
		try {
			const parsed = JSON.parse(row.pending_ocr_pages) as unknown;
			if (Array.isArray(parsed)) {
				pendingOcrPages = parsed.filter((x): x is number => typeof x === "number");
			}
		} catch {
			pendingOcrPages = [];
		}
	}
	return {
		path: String(row.path),
		mtimeMs: Number(row.mtime_ms),
		size: Number(row.size),
		sha256: row.sha256 === null || row.sha256 === undefined ? null : String(row.sha256),
		status: String(row.status) as FileManifestStatus,
		vectorStatus: row.vector_status === "ready" ? "ready" : "pending",
		pendingOcrPages,
		errorReason: row.error_reason === null || row.error_reason === undefined ? null : String(row.error_reason),
		totalPages: row.total_pages === null || row.total_pages === undefined ? null : Number(row.total_pages),
	};
}

function mapStoredChunkRow(row: Record<string, unknown>): StoredKnowledgeChunk {
	const parseStrArr = (raw: unknown): string[] => {
		if (typeof raw !== "string" || !raw) return [];
		try {
			const parsed = JSON.parse(raw) as unknown;
			return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
		} catch {
			return [];
		}
	};
	return {
		chunkId: String(row.chunk_id),
		path: String(row.path),
		docType: String(row.doc_type) as KnowledgeDocType,
		seq: Number(row.seq),
		title: row.title ? String(row.title) : "",
		section: row.section ? String(row.section) : "",
		pageRange: row.page_range ? String(row.page_range) : null,
		tags: parseStrArr(row.tags_json),
		docDate: row.doc_date ? String(row.doc_date) : "",
		sourceDocs: parseStrArr(row.source_doc_json),
		experienceStatus:
			row.experience_status === "deprecated" ? "deprecated" : row.experience_status === "active" ? "active" : null,
		structPrefix: String(row.struct_prefix),
		contentRaw: String(row.content_raw),
		contentSegmented: String(row.content_segmented),
		totalPages: row.total_pages === null || row.total_pages === undefined ? null : Number(row.total_pages),
	};
}
