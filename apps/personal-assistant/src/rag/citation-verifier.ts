// Deterministic citation verifier for assistant answers & deliverables (PA-CTX-05).
// Checks file path existence, PDF page bounds, normalized quoted excerpts, and session SourceIndex URLs.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SourceIndex } from "../context/compaction.ts";
import type { AssistantRuntime } from "../extension.ts";

export interface CitationFailure {
	kind: "missing_path" | "page_out_of_range" | "quote_mismatch" | "unseen_url";
	citation: string;
	reason: string;
}

export interface CitationVerificationContext {
	workspaceRoot: string;
	sourceIndex?: SourceIndex;
	/** Known page counts keyed by normalized relative path (e.g. "evidence/raw_pdfs/a.pdf": 12). */
	pdfPageCounts?: Readonly<Record<string, number>>;
	/** Optional indexed text corpus keyed by normalized path for quote matching when file isn't plain text (e.g. PDF). */
	indexedTextsByPath?: Readonly<Record<string, string>>;
}

export interface CitationVerificationReport {
	ok: boolean;
	checkedCount: number;
	failures: CitationFailure[];
	annotatedText: string;
}

const FILE_REF_REGEX =
	/\b((?:knowledge|evidence|skills|apps|docs)\/[A-Za-z0-9_.\-/]+\.(?:md|markdown|pdf|docx|pptx|html|epub|csv|json|py|ts))(?:#p(\d+)(?:-p?(\d+))?)?/gi;
const URL_REGEX = /\bhttps?:\/\/[^\s<>()\]"'`，。；！？]+/gi;
const QUOTED_EXCERPT_REGEX = /[「“"]([^「」“”"\n]{10,200})[」”"]/g;

/** Normalize whitespace and fullwidth/halfwidth punctuation/alphanumerics for deterministic quote matching. */
export function normalizeForQuoteMatch(text: string): string {
	return text
		.normalize("NFKC")
		.replace(/[“”„‟]/g, '"')
		.replace(/[‘’‚‛]/g, "'")
		.replace(/[，]/g, ",")
		.replace(/[。]/g, ".")
		.replace(/[：]/g, ":")
		.replace(/[；]/g, ";")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

/** Deterministically verify file paths, PDF page bounds, quoted excerpts, and URLs in an answer. */
export function verifyAnswerCitations(
	answerText: string,
	ctx: CitationVerificationContext,
): CitationVerificationReport {
	const failures: CitationFailure[] = [];
	let checkedCount = 0;
	const citedValidPaths: string[] = [];

	// 1. Verify file paths & optional PDF page ranges.
	for (const match of answerText.matchAll(FILE_REF_REGEX)) {
		checkedCount += 1;
		const fullCitation = match[0];
		const relPath = match[1].replace(/\\/g, "/");
		const startPage = match[2] ? Number.parseInt(match[2], 10) : undefined;
		const endPage = match[3] ? Number.parseInt(match[3], 10) : startPage;

		const absPath = resolve(ctx.workspaceRoot, relPath);
		const existsOnDisk = existsSync(absPath);
		const existsInIndex = Boolean(ctx.indexedTextsByPath && Object.hasOwn(ctx.indexedTextsByPath, relPath));

		if (!existsOnDisk && !existsInIndex) {
			failures.push({
				kind: "missing_path",
				citation: fullCitation,
				reason: `引用的文件路径不存在：${relPath}`,
			});
			continue;
		}
		citedValidPaths.push(relPath);

		if (startPage !== undefined && ctx.pdfPageCounts) {
			const maxPage = ctx.pdfPageCounts[relPath];
			if (maxPage !== undefined) {
				if (startPage < 1 || (endPage !== undefined && (endPage < startPage || endPage > maxPage))) {
					failures.push({
						kind: "page_out_of_range",
						citation: fullCitation,
						reason: `引用页码 p${startPage}${endPage && endPage !== startPage ? `-p${endPage}` : ""} 超出文档 ${relPath} 实际页数范围 (1..${maxPage})。`,
					});
				}
			}
		}
	}

	// 2. Verify URLs appear in session SourceIndex.urls when SourceIndex is provided.
	if (ctx.sourceIndex) {
		const allowedUrls = new Set(ctx.sourceIndex.urls.map((u) => u.replace(/\/+$/, "").toLowerCase()));
		for (const match of answerText.matchAll(URL_REGEX)) {
			checkedCount += 1;
			const rawUrl = match[0].replace(/[).,;]+$/, "");
			const normUrl = rawUrl.replace(/\/+$/, "").toLowerCase();
			if (!allowedUrls.has(normUrl)) {
				failures.push({
					kind: "unseen_url",
					citation: rawUrl,
					reason: `引用的 URL 未在本会话 SourceIndex 实际访问记录中出现：${rawUrl}`,
				});
			}
		}
	}

	// 3. Verify quoted excerpts against cited files / indexed chunks (whitespace + fullwidth/halfwidth normalized).
	if (citedValidPaths.length > 0) {
		const corpusParts: string[] = [];
		for (const relPath of [...new Set(citedValidPaths)]) {
			const indexed = ctx.indexedTextsByPath?.[relPath];
			if (indexed) {
				corpusParts.push(indexed);
			} else {
				const abs = resolve(ctx.workspaceRoot, relPath);
				if (existsSync(abs) && !relPath.toLowerCase().endsWith(".pdf")) {
					try {
						corpusParts.push(readFileSync(abs, "utf8"));
					} catch {
						// Ignore binary read failures.
					}
				}
			}
		}
		const normalizedCorpus = normalizeForQuoteMatch(corpusParts.join("\n"));
		if (normalizedCorpus.length > 0) {
			for (const match of answerText.matchAll(QUOTED_EXCERPT_REGEX)) {
				const quote = match[1].trim();
				if (quote.length < 10) continue;
				checkedCount += 1;
				const normQuote = normalizeForQuoteMatch(quote);
				if (!normalizedCorpus.includes(normQuote)) {
					failures.push({
						kind: "quote_mismatch",
						citation: match[0],
						reason: `引号原文经归一化后未在对应出处文档中匹配到：${match[0]}`,
					});
				}
			}
		}
	}

	// Annotate unverified citations clearly when failures remain.
	let annotatedText = answerText;
	for (const failure of failures) {
		if (!annotatedText.includes(`${failure.citation} [未验证]`)) {
			annotatedText = annotatedText.replace(failure.citation, `${failure.citation} [未验证]`);
		}
	}

	return {
		ok: failures.length === 0,
		checkedCount,
		failures,
		annotatedText,
	};
}

export interface AttachCitationVerifierOptions {
	getSourceIndex?: () => SourceIndex | undefined;
	getPdfPageCounts?: () => Record<string, number>;
	getIndexedTexts?: () => Record<string, string>;
}

/** Attach deterministic turn_end citation verification onto pi's ExtensionAPI. */
export function attachCitationVerifierModule(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	options: AttachCitationVerifierOptions = {},
): void {
	pi.on("turn_end", (event, ctx) => {
		if (event.message.role !== "assistant") return undefined;
		const assistant = event.message as AssistantMessage;
		const text = assistant.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text)
			.join("\n");
		if (!text.trim()) return undefined;

		const report = verifyAnswerCitations(text, {
			workspaceRoot: runtime.workspace.root,
			sourceIndex: options.getSourceIndex?.(),
			pdfPageCounts: options.getPdfPageCounts?.(),
			indexedTextsByPath: options.getIndexedTexts?.(),
		});

		if (report.ok) return undefined;

		const summary = [
			`[引用校验失败 (PA-CTX-05) — 检测到 ${report.failures.length} 处未验证引用]`,
			...report.failures.map((f) => `- (${f.kind}) ${f.reason}`),
			"请核对出处后修正；若证据不足，请显式标注为 [未验证] 假设。",
		].join("\n");

		if (ctx.hasUI) {
			ctx.ui.notify(summary, "error");
		}
		return undefined;
	});
}
