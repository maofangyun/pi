// [1B] Content-addressed Cloud OCR & Image Transcription Cache (`evidence/parsed_cache/<file_sha256>.json`)
// with <= 10-page automatic OCR cost gate (`OCR_PAGE_LIMIT_EXCEEDED`) and zero-cost `/reindex` cache hits (PA-MEM-05, PA-SEC-07).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AssistantError } from "../errors.ts";
import { CURRENT_SCHEMA_VERSIONS, checkSchemaVersion } from "../runtime/schema-version.ts";

export interface CachedOcrPageEntry {
	pageNum: number;
	source: "cloud_ocr";
	text: string;
	charCount: number;
}

export interface ParsedOcrCachePayload {
	schemaVersion: number;
	fileSha256: string;
	sourceRelPath: string;
	mimeType: string;
	ocrProvider: string;
	createdAt: string;
	pages: CachedOcrPageEntry[];
}

export type CloudOcrPageInvoker = (params: {
	absFilePath: string;
	sourceRelPath: string;
	pageNumbers: readonly number[];
	mimeType: string;
}) => Promise<Array<{ pageNum: number; text: string }>>;

/** Parse `--pages 1-20` or `1,3,5-8` CLI range string into a sorted unique set of 1-based page numbers. */
export function parseExplicitPageRangeSpec(spec: string): Set<number> {
	const result = new Set<number>();
	for (const part of spec.split(",")) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(trimmed);
		if (rangeMatch) {
			const start = Number.parseInt(rangeMatch[1] ?? "1", 10);
			const end = Number.parseInt(rangeMatch[2] ?? "1", 10);
			const lo = Math.max(1, Math.min(start, end));
			const hi = Math.max(start, end);
			for (let p = lo; p <= hi; p++) result.add(p);
		} else if (/^\d+$/.test(trimmed)) {
			const p = Number.parseInt(trimmed, 10);
			if (p >= 1) result.add(p);
		}
	}
	return result;
}

/**
 * Content-addressed OCR cache under `evidence/parsed_cache/<file_sha256>.json`:
 * - Lives in `evidence/` (outside `index/`), so `rm -rf index/` + `/reindex` hits cache at 100% with ZERO repeat cloud OCR charges!
 * - Preserved across `/sessions delete`.
 * - Enforces `ocrAutoPageLimit` (default `10` pages) throwing `OCR_PAGE_LIMIT_EXCEEDED` unless `allowedPages` explicitly permits them!
 */
export class OcrCacheStore {
	private readonly cacheDir: string;
	private readonly autoPageLimit: number;

	constructor(cacheDir: string, options: { autoPageLimit?: number } = {}) {
		this.cacheDir = cacheDir;
		this.autoPageLimit = options.autoPageLimit ?? 10;
	}

	getCacheFilePath(fileSha256: string): string {
		return join(this.cacheDir, `${fileSha256.toLowerCase()}.json`);
	}

	readCache(fileSha256: string): ParsedOcrCachePayload | undefined {
		const filePath = this.getCacheFilePath(fileSha256);
		if (!existsSync(filePath)) return undefined;
		try {
			const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ParsedOcrCachePayload>;
			if (parsed.schemaVersion !== undefined) {
				checkSchemaVersion("parsed_cache", parsed.schemaVersion);
			}
			if (parsed.fileSha256 !== fileSha256 || !Array.isArray(parsed.pages)) {
				return undefined;
			}
			return {
				schemaVersion: CURRENT_SCHEMA_VERSIONS.parsed_cache,
				fileSha256: parsed.fileSha256,
				sourceRelPath: typeof parsed.sourceRelPath === "string" ? parsed.sourceRelPath : "",
				mimeType: typeof parsed.mimeType === "string" ? parsed.mimeType : "application/pdf",
				ocrProvider: typeof parsed.ocrProvider === "string" ? parsed.ocrProvider : "cloud-vision",
				createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
				pages: parsed.pages.filter(
					(p): p is CachedOcrPageEntry =>
						typeof p === "object" && p !== null && typeof p.pageNum === "number" && typeof p.text === "string",
				),
			};
		} catch {
			return undefined;
		}
	}

	writeMergedPages(params: {
		fileSha256: string;
		sourceRelPath: string;
		mimeType: string;
		ocrProvider?: string;
		newPages: ReadonlyArray<{ pageNum: number; text: string }>;
	}): ParsedOcrCachePayload {
		mkdirSync(this.cacheDir, { recursive: true });
		const existing = this.readCache(params.fileSha256);
		const pageMap = new Map<number, CachedOcrPageEntry>();
		for (const p of existing?.pages ?? []) {
			pageMap.set(p.pageNum, p);
		}
		for (const np of params.newPages) {
			const cleanText = np.text.trim();
			pageMap.set(np.pageNum, {
				pageNum: np.pageNum,
				source: "cloud_ocr",
				text: cleanText,
				charCount: cleanText.replace(/\s+/g, "").length,
			});
		}

		const payload: ParsedOcrCachePayload = {
			schemaVersion: CURRENT_SCHEMA_VERSIONS.parsed_cache,
			fileSha256: params.fileSha256,
			sourceRelPath: params.sourceRelPath,
			mimeType: params.mimeType,
			ocrProvider: params.ocrProvider ?? existing?.ocrProvider ?? "cloud-vision",
			createdAt: existing?.createdAt ?? new Date().toISOString(),
			pages: [...pageMap.values()].sort((a, b) => a.pageNum - b.pageNum),
		};

		writeFileSync(this.getCacheFilePath(params.fileSha256), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
		return payload;
	}

	/**
	 * Resolve scanned pages via `parsed_cache` first, invoking `ocrInvoker` ONLY for uncached pages
	 * after enforcing the `<= 10` page cost gate (`OCR_PAGE_LIMIT_EXCEEDED`).
	 */
	async resolveOrTranscribePages(params: {
		fileSha256: string;
		absFilePath: string;
		sourceRelPath: string;
		mimeType: string;
		neededPageNumbers: readonly number[];
		ocrInvoker?: CloudOcrPageInvoker;
		explicitAllowedPages?: ReadonlySet<number>;
		ocrProviderName?: string;
	}): Promise<{
		resolvedTextsByPage: Map<number, string>;
		remainingUncachedPages: number[];
		fromCacheCount: number;
		newlyTranscribedCount: number;
	}> {
		const cached = this.readCache(params.fileSha256);
		const resolved = new Map<number, string>();
		for (const p of cached?.pages ?? []) {
			resolved.set(p.pageNum, p.text);
		}

		const uncached = params.neededPageNumbers.filter((p) => !resolved.has(p));
		const fromCacheCount = params.neededPageNumbers.length - uncached.length;

		if (uncached.length === 0 || !params.ocrInvoker) {
			return {
				resolvedTextsByPage: resolved,
				remainingUncachedPages: uncached,
				fromCacheCount,
				newlyTranscribedCount: 0,
			};
		}

		const pagesToInvoke = params.explicitAllowedPages
			? uncached.filter((p) => params.explicitAllowedPages!.has(p))
			: uncached;

		if (pagesToInvoke.length === 0) {
			return {
				resolvedTextsByPage: resolved,
				remainingUncachedPages: uncached,
				fromCacheCount,
				newlyTranscribedCount: 0,
			};
		}

		// Hard automatic cloud OCR cost gate (`<= 10` pages unless user explicitly passed `--pages`!)
		if (!params.explicitAllowedPages && pagesToInvoke.length > this.autoPageLimit) {
			throw new AssistantError(
				"OCR_PAGE_LIMIT_EXCEEDED",
				`文件 ${params.sourceRelPath} 共有 ${pagesToInvoke.length} 页未缓存扫描页，超过单次自动云端 OCR 硬上限（${this.autoPageLimit} 页）。请使用 /reindex ${params.sourceRelPath} --pages 1-${pagesToInvoke.length} 显式确认放行。`,
				{
					details: {
						sourceRelPath: params.sourceRelPath,
						pendingPageCount: pagesToInvoke.length,
						limit: this.autoPageLimit,
						pendingPages: pagesToInvoke,
					},
				},
			);
		}

		const transcribed = await params.ocrInvoker({
			absFilePath: params.absFilePath,
			sourceRelPath: params.sourceRelPath,
			pageNumbers: pagesToInvoke,
			mimeType: params.mimeType,
		});

		this.writeMergedPages({
			fileSha256: params.fileSha256,
			sourceRelPath: params.sourceRelPath,
			mimeType: params.mimeType,
			ocrProvider: params.ocrProviderName,
			newPages: transcribed,
		});

		for (const tp of transcribed) {
			resolved.set(tp.pageNum, tp.text.trim());
		}

		const stillRemaining = params.neededPageNumbers.filter((p) => !resolved.has(p));
		return {
			resolvedTextsByPage: resolved,
			remainingUncachedPages: stillRemaining,
			fromCacheCount,
			newlyTranscribedCount: transcribed.length,
		};
	}
}
