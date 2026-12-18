// Shared SQLite FTS5 + sqlite-vec engine (`node:sqlite` + `vec0.dll` with automatic Float32 BLOB fallback)
// and `Intl.Segmenter("zh-CN")` word segmentation + stopword-filtered `OR` FTS5 query builder.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";

export interface VectorSqliteHandle {
	db: DatabaseSync;
	vecAvailable: boolean;
	vecVersion: string | null;
	vecLoadError?: string;
}

const ZH_SEGMENTER = new Intl.Segmenter("zh-CN", { granularity: "word" });

const STOPWORDS = new Set([
	"的",
	"了",
	"和",
	"是",
	"在",
	"我",
	"有",
	"就",
	"不",
	"人",
	"都",
	"一",
	"一个",
	"上",
	"也",
	"很",
	"到",
	"说",
	"要",
	"去",
	"你",
	"会",
	"着",
	"没有",
	"看",
	"好",
	"自己",
	"这",
	"那",
	"这个",
	"那个",
	"什么",
	"怎么",
	"如何",
	"请问",
	"帮我",
	"一下",
	"关于",
	"以及",
	"或者",
	"the",
	"a",
	"an",
	"and",
	"or",
	"of",
	"to",
	"in",
	"on",
	"for",
	"with",
	"is",
	"are",
	"was",
	"were",
	"be",
	"by",
	"at",
	"from",
	"as",
	"it",
	"this",
	"that",
]);

const CODE_OR_PATH_IDENTIFIER_REGEX = /[A-Za-z0-9]+(?:[_./-][A-Za-z0-9]+)+/g;

/**
 * Segment mixed Chinese/English/code text into space-delimited FTS5 shadow tokens using `Intl.Segmenter("zh-CN")`,
 * preserving intact code/path identifiers (like `UTF-8-BOM`, `export_csv.py`, `q4-report.pdf`) alongside word tokens.
 */
export function segmentTextForFts(text: string): string {
	if (!text) return "";
	const tokens: string[] = [];

	// Preserve compound code/path identifiers intact as searchable tokens
	const identifiers = text.match(CODE_OR_PATH_IDENTIFIER_REGEX) ?? [];
	for (const id of identifiers) {
		tokens.push(id.toLowerCase());
	}

	for (const seg of ZH_SEGMENTER.segment(text)) {
		if (!seg.isWordLike) continue;
		const word = seg.segment.trim().toLowerCase();
		if (word.length > 0) {
			tokens.push(word);
		}
	}

	return tokens.join(" ");
}

export interface SafeFtsQueryPlan {
	/** Safe FTS5 `MATCH` expression using double-quoted tokens joined with `OR` (empty if query had only stopwords/punctuation). */
	ftsMatchExpr: string;
	/** Non-stopword terms extracted from query. */
	terms: string[];
	/** Explicit `"..."` double-quoted phrases requested by the user. */
	quotedPhrases: string[];
	/** High-specificity code/path identifiers (`foo_bar`, `a/b.md`, `UTF-8-BOM`) present in the query. */
	codeOrPathIdentifiers: string[];
	/** Whether query carries high-specificity lexical anchors eligible to boost BM25 or bypass M2 cosine floor. */
	hasHighSpecificityLexicalAnchor: boolean;
}

/**
 * Build a safe FTS5 `MATCH` query (Section 3.3):
 * - Extracts `"..."` double-quoted phrases and `_`/`-`/`.`/`/` code/path identifiers
 * - Segments remaining text via `Intl.Segmenter("zh-CN")` and strips Chinese/English stopwords
 * - Wraps every token in `"..."` (escaping internal `"` as `""`) and joins with **`OR`** so `bm25()` ranks naturally
 *   without implicit `AND` causing 0-recall on natural language questions!
 */
export function buildSafeOrFtsMatchQuery(rawQuery: string): SafeFtsQueryPlan {
	const trimmed = rawQuery.trim();
	if (!trimmed) {
		return {
			ftsMatchExpr: "",
			terms: [],
			quotedPhrases: [],
			codeOrPathIdentifiers: [],
			hasHighSpecificityLexicalAnchor: false,
		};
	}

	const quotedPhrases: string[] = [];
	const quoteRegex = /"([^"]+)"/g;
	let qm: RegExpExecArray | null = quoteRegex.exec(trimmed);
	while (qm !== null) {
		const phrase = (qm[1] ?? "").trim();
		if (phrase.length > 0) {
			quotedPhrases.push(phrase);
		}
		qm = quoteRegex.exec(trimmed);
	}

	const codeOrPathIdentifiers = [
		...new Set((trimmed.match(CODE_OR_PATH_IDENTIFIER_REGEX) ?? []).map((s) => s.toLowerCase())),
	];

	const termsSet = new Set<string>();
	for (const id of codeOrPathIdentifiers) {
		termsSet.add(id);
	}
	for (const seg of ZH_SEGMENTER.segment(trimmed)) {
		if (!seg.isWordLike) continue;
		const w = seg.segment.trim().toLowerCase();
		if (!w || STOPWORDS.has(w)) continue;
		termsSet.add(w);
	}
	// Fallback if query consisted solely of stopwords (e.g. "这是什么"): keep raw word segments so query isn't empty unless truly blank
	if (termsSet.size === 0 && quotedPhrases.length === 0) {
		for (const seg of ZH_SEGMENTER.segment(trimmed)) {
			if (seg.isWordLike && seg.segment.trim()) {
				termsSet.add(seg.segment.trim().toLowerCase());
			}
		}
	}

	const matchClauses: string[] = [];
	for (const phrase of quotedPhrases) {
		const segPhrase = segmentTextForFts(phrase);
		if (segPhrase) {
			matchClauses.push(escapeFtsPhrase(segPhrase));
		}
	}
	for (const term of termsSet) {
		matchClauses.push(escapeFtsPhrase(term));
	}

	const uniqueClauses = [...new Set(matchClauses)];
	return {
		ftsMatchExpr: uniqueClauses.join(" OR "),
		terms: [...termsSet],
		quotedPhrases,
		codeOrPathIdentifiers,
		hasHighSpecificityLexicalAnchor: quotedPhrases.length > 0 || codeOrPathIdentifiers.length > 0,
	};
}

function escapeFtsPhrase(tokenOrPhrase: string): string {
	return `"${tokenOrPhrase.replace(/"/g, '""')}"`;
}

/**
 * Open a WAL-configured `node:sqlite` database and attempt to load the prebuilt `sqlite-vec` extension (`vec0.dll`).
 * If `vec0` cannot be loaded in a constrained environment, sets `vecAvailable = false` so callers transparently
 * fall back to `node:sqlite` Float32 BLOB exact cosine scoring!
 */
export function openVectorCapableSqlite(
	dbPath: string,
	options: { forceDisableVecExtension?: boolean } = {},
): VectorSqliteHandle {
	if (dbPath !== ":memory:") {
		mkdirSync(dirname(dbPath), { recursive: true });
	}
	const db = new DatabaseSync(dbPath, { allowExtension: !options.forceDisableVecExtension });
	db.exec("PRAGMA journal_mode = WAL;");
	db.exec("PRAGMA busy_timeout = 5000;");
	db.exec("PRAGMA synchronous = NORMAL;");
	db.exec("PRAGMA foreign_keys = ON;");

	if (options.forceDisableVecExtension) {
		return { db, vecAvailable: false, vecVersion: null };
	}

	try {
		const loadablePath = sqliteVec.getLoadablePath();
		db.enableLoadExtension(true);
		db.loadExtension(loadablePath);
		const row = db.prepare("SELECT vec_version() AS version").get() as { version?: string } | undefined;
		return {
			db,
			vecAvailable: Boolean(row?.version),
			vecVersion: row?.version ?? null,
		};
	} catch (error) {
		return {
			db,
			vecAvailable: false,
			vecVersion: null,
			vecLoadError: error instanceof Error ? error.message : String(error),
		};
	}
}

/** L2-normalize a vector in-place / copy so L2 distance in `sqlite-vec` maps monotonically to cosine similarity: `cos = 1 - d^2 / 2`. */
export function l2NormalizeVector(vec: Float32Array | readonly number[]): Float32Array {
	const out = vec instanceof Float32Array ? new Float32Array(vec) : Float32Array.from(vec);
	let normSq = 0;
	for (let i = 0; i < out.length; i++) {
		const v = out[i] ?? 0;
		normSq += v * v;
	}
	const norm = Math.sqrt(normSq);
	if (norm > 1e-12) {
		for (let i = 0; i < out.length; i++) {
			out[i] = (out[i] ?? 0) / norm;
		}
	}
	return out;
}

/** Convert L2-normalized Float32Array into Uint8Array buffer accepted by `node:sqlite` and `sqlite-vec`. */
export function float32ToSqliteBytes(vec: Float32Array | readonly number[]): Uint8Array {
	const norm = l2NormalizeVector(vec);
	return new Uint8Array(norm.buffer, norm.byteOffset, norm.byteLength);
}

/** Decode Uint8Array BLOB from `node:sqlite` back into Float32Array. */
export function sqliteBytesToFloat32(bytes: Uint8Array): Float32Array {
	const aligned = new Uint8Array(bytes.byteLength);
	aligned.set(bytes);
	return new Float32Array(aligned.buffer);
}

/** Exact cosine similarity between two vectors (handles arbitrary dimensions safely). */
export function cosineSimilarity(a: Float32Array | readonly number[], b: Float32Array | readonly number[]): number {
	const len = Math.min(a.length, b.length);
	if (len === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < len; i++) {
		const va = a[i] ?? 0;
		const vb = b[i] ?? 0;
		dot += va * vb;
		normA += va * va;
		normB += vb * vb;
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB);
	return denom > 1e-12 ? dot / denom : 0;
}

/** Convert `sqlite-vec` L2 distance between two unit-normalized vectors into cosine similarity `[-1, 1]`. */
export function unitL2DistanceToCosine(l2Distance: number): number {
	return Math.max(-1, Math.min(1, 1 - (l2Distance * l2Distance) / 2));
}
