// 1A + [1B] Deterministic multi-format document parser:
// - Zero-dependency encoding decoder (BOM -> strict UTF-8 -> strict GB18030; binary/invalid -> ENCODING_ERROR)
// - 1A Markdown/TXT (`parseFrontmatter`, `source_doc: string | string[]`, H1-H3 tree, `[[wikilinks]]`, `experience/*.md` frontmatter)
// - 1A Pure-text PDF (`python3` + `pymupdf` via `scripts/parse_pdf.py`, missing parser -> `skipped_missing_parser`,
//   encrypted -> `skipped_encrypted`, `< 30` chars/page -> `skipped_needs_ocr` / mixed `partial_needs_ocr`)
// - [1B] `.docx`, `.pptx` (`slide_range`), `.html` (`source_url`), `.epub`, standalone images, and `OcrCacheStore` integration (PA-MEM-03, PA-MEM-05).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { AssistantError } from "../errors.ts";
import { stripCredentialsFromEnv } from "../secrets/credential-store.ts";
import type { CloudOcrPageInvoker, OcrCacheStore } from "./ocr-cache.ts";

export type KnowledgeDocType = "note" | "raw_doc" | "experience";

export type FileManifestStatus =
	| "indexed"
	| "partial_needs_ocr"
	| "skipped_needs_ocr"
	| "skipped_encrypted"
	| "skipped_missing_parser"
	| "failed_corrupted"
	| "unsupported";

export interface ParsedSection {
	headings: string[];
	text: string;
	pageStart?: number;
	pageEnd?: number;
}

export interface ExperienceFrontmatterMeta {
	whenToUse: string;
	symptoms: string[];
	status: "active" | "deprecated";
	totalCharCount: number;
}

export interface ParsedKnowledgeDocument {
	relPath: string;
	docType: KnowledgeDocType;
	title: string;
	tags: string[];
	docDate: string;
	aliases: string[];
	/** Canonical workspace-relative `evidence/raw_docs/...` paths referenced by frontmatter `source_doc` (plus self for raw_docs). */
	sourceDocs: string[];
	wikilinks: string[];
	sourceUrl?: string;
	totalPages?: number;
	experienceMeta?: ExperienceFrontmatterMeta;
	sections: ParsedSection[];
}

export interface ParseWorkspaceFileOutcome {
	status: FileManifestStatus;
	fileSha256: string;
	document?: ParsedKnowledgeDocument;
	pendingOcrPages?: number[];
	errorReason?: string;
}

export interface RawPdfPage {
	page: number;
	text: string;
	tables_markdown?: string[];
	effective_chars?: number;
	image_count?: number;
	needs_visual_ocr?: boolean;
}

export interface RawPdfPayload {
	title?: string;
	encrypted?: boolean;
	page_count?: number;
	pages: RawPdfPage[];
	error?: string;
}

export interface PdfExtractOptions {
	pythonBin?: string;
	timeoutMs?: number;
	/** Injectable mock extractor for fast deterministic unit tests without invoking Python. */
	extractor?: (pdfPath: string) => RawPdfPayload;
	ocrCache?: OcrCacheStore;
	ocrInvoker?: CloudOcrPageInvoker;
	explicitAllowedOcrPages?: ReadonlySet<number>;
}

export interface RawOfficePayload {
	source_type: "docx" | "pptx" | "html" | "epub";
	title?: string;
	source_url?: string | null;
	sections: Array<{
		headings?: string[];
		text: string;
		slide_range?: [number, number];
	}>;
}

export interface OfficeExtractOptions {
	pythonBin?: string;
	timeoutMs?: number;
	extractor?: (filePath: string) => RawOfficePayload;
	enableMultiFormat1B?: boolean;
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const OFFICE_1B_EXTENSIONS = new Set([".docx", ".pptx", ".html", ".htm", ".epub"]);
const PDF_SCAN_CHAR_THRESHOLD = 30;

function resolveBundledScript(scriptFileName: string): string {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 4; i++) {
		const candidate = join(dir, "scripts", scriptFileName);
		if (existsSync(candidate)) return candidate;
		dir = dirname(dir);
	}
	return fileURLToPath(new URL(`../../scripts/${scriptFileName}`, import.meta.url));
}

/**
 * Zero-dependency deterministic text buffer decoder (Section 3.3.1):
 * 1. BOM detection (`UTF-8 BOM`, `UTF-16 LE`, `UTF-16 BE`)
 * 2. Strict `TextDecoder('utf-8', { fatal: true })`
 * 3. Strict `TextDecoder('gb18030', { fatal: true })` (covers GBK / GB2312)
 * 4. Binary control-byte check (`\0` NUL byte) -> throws `AssistantError("ENCODING_ERROR")`.
 */
export function decodeTextBufferDeterministic(
	buf: Buffer,
	fileLabel = "<buffer>",
): {
	text: string;
	encoding: "utf-8-bom" | "utf-16le" | "utf-16be" | "utf-8" | "gb18030";
} {
	if (buf.length === 0) {
		return { text: "", encoding: "utf-8" };
	}

	// 1. UTF-8 BOM (EF BB BF)
	if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
		const slice = buf.subarray(3);
		if (slice.includes(0x00)) {
			throw new AssistantError("ENCODING_ERROR", `文件包含二进制 NUL 字节（${fileLabel}）。`);
		}
		try {
			const text = new TextDecoder("utf-8", { fatal: true }).decode(slice);
			return { text, encoding: "utf-8-bom" };
		} catch (error) {
			throw new AssistantError("ENCODING_ERROR", `UTF-8 BOM 文件包含非法字节序列（${fileLabel}）。`, {
				cause: error,
			});
		}
	}

	// 2. UTF-16 LE BOM (FF FE) / UTF-16 BE BOM (FE FF)
	if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
		try {
			const text = new TextDecoder("utf-16le", { fatal: true }).decode(buf.subarray(2));
			if (text.includes("\u0000")) {
				throw new AssistantError("ENCODING_ERROR", `UTF-16LE 文件包含非法 NUL 字符（${fileLabel}）。`);
			}
			return { text, encoding: "utf-16le" };
		} catch (error) {
			if (error instanceof AssistantError) throw error;
			throw new AssistantError("ENCODING_ERROR", `UTF-16LE 解码失败（${fileLabel}）。`, { cause: error });
		}
	}
	if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
		try {
			const text = new TextDecoder("utf-16be", { fatal: true }).decode(buf.subarray(2));
			if (text.includes("\u0000")) {
				throw new AssistantError("ENCODING_ERROR", `UTF-16BE 文件包含非法 NUL 字符（${fileLabel}）。`);
			}
			return { text, encoding: "utf-16be" };
		} catch (error) {
			if (error instanceof AssistantError) throw error;
			throw new AssistantError("ENCODING_ERROR", `UTF-16BE 解码失败（${fileLabel}）。`, { cause: error });
		}
	}

	// Non-UTF-16 text files MUST NOT contain NUL bytes (0x00)
	if (buf.includes(0x00)) {
		throw new AssistantError("ENCODING_ERROR", `检测到二进制文件或损坏的控制字节 \\0（${fileLabel}）。`);
	}

	// 3. Strict UTF-8
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
		return { text, encoding: "utf-8" };
	} catch {
		// Fall through to strict GB18030
	}

	// 4. Strict GB18030 (superset of GBK / GB2312)
	try {
		const text = new TextDecoder("gb18030", { fatal: true }).decode(buf);
		return { text, encoding: "gb18030" };
	} catch (error) {
		throw new AssistantError(
			"ENCODING_ERROR",
			`文件既不是合法的 UTF-8 也不是合法的 GB18030/GBK 编码（${fileLabel}）。`,
			{ cause: error },
		);
	}
}

/** Normalize frontmatter `source_doc: string | string[]` into canonical workspace-relative paths (`evidence/raw_docs/...`). */
export function normalizeSourceDocPaths(rawSourceDoc: unknown): string[] {
	const rawList: string[] =
		typeof rawSourceDoc === "string"
			? [rawSourceDoc]
			: Array.isArray(rawSourceDoc)
				? rawSourceDoc.filter((x): x is string => typeof x === "string")
				: [];

	const normalized: string[] = [];
	for (const item of rawList) {
		let p = item.trim().replace(/\\/g, "/").replace(/^\/+/, "");
		// Strip trailing `#p12-14` anchor if user included a page ref inside `source_doc`
		const hashIdx = p.indexOf("#");
		if (hashIdx >= 0) p = p.slice(0, hashIdx);
		if (!p) continue;
		if (p.startsWith("raw_docs/")) {
			p = `evidence/${p}`;
		} else if (p.startsWith("notes/")) {
			p = `knowledge/${p}`;
		}
		const low = p.toLowerCase();
		if (!normalized.includes(low)) {
			normalized.push(low);
		}
	}
	return normalized;
}

/** Extract Obsidian-style `[[target]]` or `[[target|alias]]` wikilinks outside fenced code blocks. */
export function extractMarkdownWikilinks(markdownBody: string): string[] {
	const withoutCode = markdownBody.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]+`/g, "");
	const links = new Set<string>();
	const regex = /\[\[([^[\]|#]+)(?:#[^[\]|]*)?(?:\|[^[\]]+)?\]\]/g;
	let m: RegExpExecArray | null = regex.exec(withoutCode);
	while (m !== null) {
		const target = (m[1] ?? "").trim().replace(/\\/g, "/");
		if (target) links.add(target);
		m = regex.exec(withoutCode);
	}
	return [...links];
}

/**
 * Parse a Markdown / TXT / `experience/*.md` document into a heading-structured `ParsedKnowledgeDocument`.
 */
export function parseMarkdownOrTextContent(params: {
	rawText: string;
	relPath: string;
	docType: KnowledgeDocType;
	fallbackDateIso: string;
}): ParsedKnowledgeDocument {
	const normalizedText = params.rawText.replace(/\r\n/g, "\n");
	const isMd = params.relPath.toLowerCase().endsWith(".md");
	const parsedFm = isMd
		? parseFrontmatter<Record<string, unknown>>(normalizedText)
		: { frontmatter: {} as Record<string, unknown>, body: normalizedText };

	const fm = parsedFm.frontmatter;
	const body = parsedFm.body;
	const fileStem = basename(params.relPath, extname(params.relPath));

	let title = typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : "";
	const tags = normalizeStringList(fm.tags);
	const aliases = normalizeStringList(fm.aliases);
	const docDate =
		typeof fm.date === "string" && fm.date.trim()
			? fm.date.trim().slice(0, 10)
			: typeof fm.updated === "string" && fm.updated.trim()
				? fm.updated.trim().slice(0, 10)
				: params.fallbackDateIso.slice(0, 10);

	const sourceDocs = normalizeSourceDocPaths(fm.source_doc ?? fm.sources);
	if (params.docType === "raw_doc") {
		const selfNorm = params.relPath.replace(/\\/g, "/").toLowerCase();
		if (!sourceDocs.includes(selfNorm)) sourceDocs.unshift(selfNorm);
	}

	let experienceMeta: ExperienceFrontmatterMeta | undefined;
	if (params.docType === "experience") {
		const whenToUse = typeof fm.when_to_use === "string" ? fm.when_to_use.trim() : "";
		if (!title || !whenToUse || tags.length === 0) {
			throw new AssistantError(
				"CONFIG_INVALID",
				`程序记忆文档 ${params.relPath} 缺少必填 frontmatter 字段（需同时具备 title、when_to_use 与非空 tags）。`,
			);
		}
		const expStatus = fm.status === "deprecated" ? "deprecated" : "active";
		experienceMeta = {
			whenToUse,
			symptoms: normalizeStringList(fm.symptoms),
			status: expStatus,
			totalCharCount: body.replace(/\s+/g, "").length,
		};
	}

	const wikilinks = isMd ? extractMarkdownWikilinks(body) : [];

	// For `experience/*.md`, keep the ENTIRE body as a single atomic section!
	if (params.docType === "experience") {
		return {
			relPath: params.relPath.replace(/\\/g, "/"),
			docType: "experience",
			title: title || fileStem,
			tags,
			docDate,
			aliases,
			sourceDocs,
			wikilinks,
			experienceMeta,
			sections: [
				{
					headings: [title || fileStem],
					text: body.trim(),
				},
			],
		};
	}

	// Parse H1 -> H2 -> H3 hierarchy (ignoring `#` inside fenced code blocks!)
	const sections: ParsedSection[] = [];
	const headingStack: Array<{ level: number; text: string }> = [];
	let currentLines: string[] = [];
	let insideCodeFence = false;

	const flushSection = () => {
		const text = currentLines.join("\n").trim();
		currentLines = [];
		if (!text) return;
		const headings = headingStack.length > 0 ? headingStack.map((h) => h.text) : [title || fileStem];
		sections.push({ headings, text });
	};

	for (const line of body.split("\n")) {
		if (/^\s*```/.test(line)) {
			insideCodeFence = !insideCodeFence;
			currentLines.push(line);
			continue;
		}
		if (!insideCodeFence) {
			const hMatch = /^(#{1,3})\s+(.+?)\s*$/.exec(line);
			if (hMatch) {
				flushSection();
				const level = (hMatch[1] ?? "#").length;
				const hText = (hMatch[2] ?? "").trim();
				if (level === 1 && !title) {
					title = hText;
				}
				while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
					headingStack.pop();
				}
				headingStack.push({ level, text: hText });
				continue;
			}
		}
		currentLines.push(line);
	}
	flushSection();

	if (sections.length === 0 && body.trim().length > 0) {
		sections.push({
			headings: [title || fileStem],
			text: body.trim(),
		});
	}

	return {
		relPath: params.relPath.replace(/\\/g, "/"),
		docType: params.docType,
		title: title || fileStem,
		tags,
		docDate,
		aliases,
		sourceDocs,
		wikilinks,
		sections,
	};
}

/** Check whether local `python3` (or `python`) + `pymupdf` (`import fitz`) is available on this Windows host. */
export function detectPythonPymupdfRuntime(): { available: boolean; pythonBin: string | null; versionInfo?: string } {
	for (const bin of ["python3", "python"]) {
		try {
			const out = execFileSync(bin, ["-c", "import fitz; print(fitz.__doc__ or 'pymupdf-ok')"], {
				encoding: "utf8",
				timeout: 5000,
				env: stripCredentialsFromEnv(process.env),
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
			return { available: true, pythonBin: bin, versionInfo: out.split(/\r?\n/)[0] };
		} catch {
			// Try next candidate
		}
	}
	return { available: false, pythonBin: null };
}

/**
 * Parse a workspace file into `ParseWorkspaceFileOutcome` handling 1A MD/TXT/PDF and `[1B]` DOCX/PPTX/HTML/EPUB/Images + OCR cache!
 */
export async function parseWorkspaceKnowledgeFile(params: {
	absPath: string;
	relPath: string;
	docType: KnowledgeDocType;
	fileSha256?: string;
	pdfOptions?: PdfExtractOptions;
	officeOptions?: OfficeExtractOptions;
}): Promise<ParseWorkspaceFileOutcome> {
	const relNorm = params.relPath.replace(/\\/g, "/");
	const ext = extname(params.absPath).toLowerCase();
	const rawBuf = readFileSync(params.absPath);
	const fileSha256 = params.fileSha256 ?? createHash("sha256").update(rawBuf).digest("hex");
	const mtimeIso = new Date(statSync(params.absPath).mtimeMs).toISOString();

	// 1. 1A Markdown & TXT
	if (ext === ".md" || ext === ".txt") {
		try {
			const decoded = decodeTextBufferDeterministic(rawBuf, relNorm);
			const doc = parseMarkdownOrTextContent({
				rawText: decoded.text,
				relPath: relNorm,
				docType: params.docType,
				fallbackDateIso: mtimeIso,
			});
			return {
				status: "indexed",
				fileSha256,
				document: doc,
			};
		} catch (error) {
			if (error instanceof AssistantError && error.code === "ENCODING_ERROR") {
				return {
					status: "failed_corrupted",
					fileSha256,
					errorReason: "ENCODING_ERROR",
				};
			}
			return {
				status: "failed_corrupted",
				fileSha256,
				errorReason: error instanceof Error ? error.message : String(error),
			};
		}
	}

	// 2. 1A Pure-text / Mixed / Scanned / Encrypted PDF (+ [1B] OCR Cache)
	if (ext === ".pdf") {
		return parsePdfWithGradingAndOcr({
			absPath: params.absPath,
			relPath: relNorm,
			fileSha256,
			fallbackDateIso: mtimeIso,
			pdfOptions: params.pdfOptions,
		});
	}

	// 3. [1B] Multi-format Office / HTML / EPUB (`evidence/raw_docs/`)
	const enable1B = params.officeOptions?.enableMultiFormat1B ?? true;
	if (OFFICE_1B_EXTENSIONS.has(ext)) {
		if (!enable1B) {
			return { status: "unsupported", fileSha256, errorReason: "1b_multiformat_disabled" };
		}
		if (ext === ".html" || ext === ".htm") {
			return parseLocalHtmlClip({
				rawBuf,
				relPath: relNorm,
				fileSha256,
				fallbackDateIso: mtimeIso,
			});
		}
		return parseOfficeOrEpubFile({
			absPath: params.absPath,
			relPath: relNorm,
			fileSha256,
			fallbackDateIso: mtimeIso,
			officeOptions: params.officeOptions,
		});
	}

	// 4. [1B] Standalone Image Notes (`evidence/raw_docs/`) via `OcrCacheStore` + Cloud OCR/Vision
	if (IMAGE_EXTENSIONS.has(ext)) {
		if (!enable1B) {
			return { status: "unsupported", fileSha256, errorReason: "1b_image_ocr_disabled" };
		}
		const ocrCache = params.pdfOptions?.ocrCache;
		if (!ocrCache) {
			return { status: "skipped_needs_ocr", fileSha256, pendingOcrPages: [1] };
		}
		const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
		const ocrRes = await ocrCache.resolveOrTranscribePages({
			fileSha256,
			absFilePath: params.absPath,
			sourceRelPath: relNorm,
			mimeType: mime,
			neededPageNumbers: [1],
			ocrInvoker: params.pdfOptions?.ocrInvoker,
			explicitAllowedPages: params.pdfOptions?.explicitAllowedOcrPages,
		});
		const page1Text = ocrRes.resolvedTextsByPage.get(1)?.trim();
		if (!page1Text) {
			return { status: "skipped_needs_ocr", fileSha256, pendingOcrPages: [1] };
		}
		const title = basename(relNorm, ext);
		return {
			status: "indexed",
			fileSha256,
			document: {
				relPath: relNorm,
				docType: "raw_doc",
				title,
				tags: [],
				docDate: mtimeIso.slice(0, 10),
				aliases: [],
				sourceDocs: [relNorm.toLowerCase()],
				wikilinks: [],
				totalPages: 1,
				sections: [{ headings: [title], text: page1Text, pageStart: 1, pageEnd: 1 }],
			},
		};
	}

	return {
		status: "unsupported",
		fileSha256,
		errorReason: `unsupported_extension:${ext || "none"}`,
	};
}

async function parsePdfWithGradingAndOcr(params: {
	absPath: string;
	relPath: string;
	fileSha256: string;
	fallbackDateIso: string;
	pdfOptions?: PdfExtractOptions;
}): Promise<ParseWorkspaceFileOutcome> {
	let payload: RawPdfPayload;
	try {
		if (params.pdfOptions?.extractor) {
			payload = params.pdfOptions.extractor(params.absPath);
		} else {
			payload = invokePythonPdfScript(params.absPath, params.pdfOptions);
		}
	} catch (error) {
		if (error instanceof AssistantError && error.details?.missingParser === true) {
			return {
				status: "skipped_missing_parser",
				fileSha256: params.fileSha256,
				errorReason: "missing_pymupdf",
			};
		}
		return {
			status: "failed_corrupted",
			fileSha256: params.fileSha256,
			errorReason: error instanceof Error ? error.message : String(error),
		};
	}

	if (payload.encrypted) {
		return {
			status: "skipped_encrypted",
			fileSha256: params.fileSha256,
			errorReason: "pdf_encrypted",
		};
	}

	const pages = payload.pages ?? [];
	const totalPages = payload.page_count ?? pages.length;
	const initialScannedPages: number[] = [];

	for (const p of pages) {
		const combinedPageText = [p.text ?? "", ...(p.tables_markdown ?? [])].join("\n").trim();
		const effectiveChars =
			typeof p.effective_chars === "number" ? p.effective_chars : combinedPageText.replace(/\s+/g, "").length;
		if (effectiveChars < PDF_SCAN_CHAR_THRESHOLD || p.needs_visual_ocr === true) {
			initialScannedPages.push(p.page);
		}
	}

	// [1B] Consult `evidence/parsed_cache/<sha256>.json` (and invoke cloud OCR if configured & within <= 10-page cost gate!)
	let ocrTextsByPage = new Map<number, string>();
	let remainingScannedPages = [...initialScannedPages];

	if (initialScannedPages.length > 0 && params.pdfOptions?.ocrCache) {
		const ocrRes = await params.pdfOptions.ocrCache.resolveOrTranscribePages({
			fileSha256: params.fileSha256,
			absFilePath: params.absPath,
			sourceRelPath: params.relPath,
			mimeType: "application/pdf",
			neededPageNumbers: initialScannedPages,
			ocrInvoker: params.pdfOptions.ocrInvoker,
			explicitAllowedPages: params.pdfOptions.explicitAllowedOcrPages,
		});
		ocrTextsByPage = ocrRes.resolvedTextsByPage;
		remainingScannedPages = ocrRes.remainingUncachedPages;
	}

	const title = payload.title?.trim() || basename(params.relPath, ".pdf");
	const sections: ParsedSection[] = [];
	const remainingSet = new Set<number>(remainingScannedPages);
	let indexedTextPagesCount = 0;

	for (const p of pages) {
		if (remainingSet.has(p.page)) {
			// Retain explicit page placeholder for mixed PDFs without indexing garbage noise
			continue;
		}
		const fromOcr = ocrTextsByPage.get(p.page);
		const parts: string[] = [];
		if (fromOcr) {
			parts.push(fromOcr);
		} else {
			if (p.text?.trim()) parts.push(p.text.trim());
			for (const tbl of p.tables_markdown ?? []) {
				if (tbl.trim() && !parts[0]?.includes(tbl.trim())) {
					parts.push(tbl.trim());
				}
			}
		}
		const pageBody = parts.join("\n\n").trim();
		if (!pageBody) continue;
		indexedTextPagesCount += 1;
		sections.push({
			headings: [title, `Page ${p.page}`],
			text: pageBody,
			pageStart: p.page,
			pageEnd: p.page,
		});
	}

	// All pages scanned & unresolved -> `skipped_needs_ocr`
	if (indexedTextPagesCount === 0 && remainingScannedPages.length > 0) {
		return {
			status: "skipped_needs_ocr",
			fileSha256: params.fileSha256,
			pendingOcrPages: remainingScannedPages,
		};
	}

	// Mixed PDF: text pages indexed + remaining scanned pages recorded -> `partial_needs_ocr`
	if (remainingScannedPages.length > 0) {
		return {
			status: "partial_needs_ocr",
			fileSha256: params.fileSha256,
			pendingOcrPages: remainingScannedPages,
			document: {
				relPath: params.relPath,
				docType: "raw_doc",
				title,
				tags: [],
				docDate: params.fallbackDateIso.slice(0, 10),
				aliases: [],
				sourceDocs: [params.relPath.toLowerCase()],
				wikilinks: [],
				totalPages,
				sections,
			},
		};
	}

	return {
		status: "indexed",
		fileSha256: params.fileSha256,
		document: {
			relPath: params.relPath,
			docType: "raw_doc",
			title,
			tags: [],
			docDate: params.fallbackDateIso.slice(0, 10),
			aliases: [],
			sourceDocs: [params.relPath.toLowerCase()],
			wikilinks: [],
			totalPages,
			sections,
		},
	};
}

function invokePythonPdfScript(pdfPath: string, options?: PdfExtractOptions): RawPdfPayload {
	const scriptPath = resolveBundledScript("parse_pdf.py");
	const bins = options?.pythonBin ? [options.pythonBin] : ["python3", "python"];
	let lastErr: unknown;

	for (const bin of bins) {
		try {
			const stdout = execFileSync(bin, [scriptPath, pdfPath], {
				encoding: "utf8",
				timeout: options?.timeoutMs ?? 60_000,
				maxBuffer: 32 * 1024 * 1024,
				env: stripCredentialsFromEnv(process.env),
				stdio: ["ignore", "pipe", "pipe"],
			});
			const parsed = JSON.parse(stdout) as RawPdfPayload;
			if (parsed.error) {
				if (/pymupdf|fitz|No module named/i.test(parsed.error)) {
					throw new AssistantError("TOOL_DISABLED", parsed.error, { details: { missingParser: true } });
				}
				throw new Error(parsed.error);
			}
			return parsed;
		} catch (error) {
			lastErr = error;
			const msg = error instanceof Error ? error.message : String(error);
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || /pymupdf|fitz|No module named|not found/i.test(msg)) {
				continue;
			}
			throw error;
		}
	}

	const errMsg = lastErr instanceof Error ? lastErr.message : String(lastErr ?? "missing python3 + pymupdf");
	if (/pymupdf|fitz|No module named|ENOENT|not found|python/i.test(errMsg)) {
		throw new AssistantError(
			"TOOL_DISABLED",
			"本机缺少 python3 或 pymupdf 依赖（请运行 pip install pymupdf），已跳过 PDF 解析。",
			{ details: { missingParser: true } },
		);
	}
	throw new AssistantError("IO_ERROR", `PDF 解析失败：${errMsg}`);
}

function parseLocalHtmlClip(params: {
	rawBuf: Buffer;
	relPath: string;
	fileSha256: string;
	fallbackDateIso: string;
}): ParseWorkspaceFileOutcome {
	let htmlText: string;
	try {
		htmlText = decodeTextBufferDeterministic(params.rawBuf, params.relPath).text;
	} catch {
		return { status: "failed_corrupted", fileSha256: params.fileSha256, errorReason: "ENCODING_ERROR" };
	}

	const stem = basename(params.relPath, extname(params.relPath));
	const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(htmlText);
	const title = titleMatch ? (titleMatch[1] ?? "").replace(/\s+/g, " ").trim() || stem : stem;
	const urlMatch =
		/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i.exec(htmlText) ??
		/<!--\s*saved from url=\(\d+\)(https?:\/\/[^\s>]+)\s*-->/i.exec(htmlText);
	const sourceUrl = urlMatch?.[1]?.trim();

	const bodyText = htmlText
		.replace(/<(script|style|noscript|svg|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<\/(p|div|section|article|li|tr|h[1-6])>/gi, "\n")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/[ \t]+/g, " ")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	return {
		status: "indexed",
		fileSha256: params.fileSha256,
		document: {
			relPath: params.relPath,
			docType: "raw_doc",
			title,
			tags: [],
			docDate: params.fallbackDateIso.slice(0, 10),
			aliases: [],
			sourceDocs: [params.relPath.toLowerCase()],
			wikilinks: [],
			...(sourceUrl ? { sourceUrl } : {}),
			sections: bodyText ? [{ headings: [title], text: bodyText }] : [],
		},
	};
}

function parseOfficeOrEpubFile(params: {
	absPath: string;
	relPath: string;
	fileSha256: string;
	fallbackDateIso: string;
	officeOptions?: OfficeExtractOptions;
}): ParseWorkspaceFileOutcome {
	let payload: RawOfficePayload;
	try {
		if (params.officeOptions?.extractor) {
			payload = params.officeOptions.extractor(params.absPath);
		} else {
			const scriptPath = resolveBundledScript("parse_office.py");
			const bins = params.officeOptions?.pythonBin ? [params.officeOptions.pythonBin] : ["python3", "python"];
			let rawOut: string | undefined;
			for (const bin of bins) {
				try {
					rawOut = execFileSync(bin, [scriptPath, params.absPath], {
						encoding: "utf8",
						timeout: params.officeOptions?.timeoutMs ?? 60_000,
						maxBuffer: 32 * 1024 * 1024,
						env: stripCredentialsFromEnv(process.env),
						stdio: ["ignore", "pipe", "pipe"],
					});
					break;
				} catch {
					// Try fallback bin
				}
			}
			if (!rawOut) {
				return {
					status: "skipped_missing_parser",
					fileSha256: params.fileSha256,
					errorReason: "missing_python_office_parser",
				};
			}
			payload = JSON.parse(rawOut) as RawOfficePayload;
		}
	} catch (error) {
		return {
			status: "failed_corrupted",
			fileSha256: params.fileSha256,
			errorReason: error instanceof Error ? error.message : String(error),
		};
	}

	const title = payload.title?.trim() || basename(params.relPath, extname(params.relPath));
	const sections: ParsedSection[] = (payload.sections ?? [])
		.filter((s) => typeof s.text === "string" && s.text.trim().length > 0)
		.map((s) => ({
			headings: s.headings && s.headings.length > 0 ? s.headings : [title],
			text: s.text.trim(),
			...(s.slide_range ? { pageStart: s.slide_range[0], pageEnd: s.slide_range[1] } : {}),
		}));

	return {
		status: "indexed",
		fileSha256: params.fileSha256,
		document: {
			relPath: params.relPath,
			docType: "raw_doc",
			title,
			tags: [],
			docDate: params.fallbackDateIso.slice(0, 10),
			aliases: [],
			sourceDocs: [params.relPath.toLowerCase()],
			wikilinks: [],
			...(payload.source_url ? { sourceUrl: payload.source_url } : {}),
			sections,
		},
	};
}

function normalizeStringList(raw: unknown): string[] {
	if (typeof raw === "string") {
		return raw
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
	}
	if (Array.isArray(raw)) {
		return raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((s) => s.trim());
	}
	return [];
}
