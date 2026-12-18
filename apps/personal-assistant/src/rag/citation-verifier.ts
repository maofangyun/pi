// 1A Zero-Token Post-Stream Citation Anchor Verifier (`PA-CTX-05`, Section 3.3.4):
// - Executes in <= 5ms at `turn_end` after stripping Markdown fenced code blocks and inline code spans
// - Verifies structured `[来源: ...]` / `[出处: ...]` anchors (`notes/foo.md`, `#章节标题`, `#p12`, `#p12-14`, `memory:evt-xxx`, `https://...`)
//   plus bare workspace file/page references against active-branch `SourceIndexStore` & workspace files
// - Normalizes path aliases (`notes/` <-> `knowledge/notes/`, `raw_docs/` <-> `evidence/raw_docs/`, `experience/` <-> `knowledge/experience/`),
//   Windows case/slashes, Markdown headings, and PDF cross-page ranges (`#p12-14` bounds + `SourceIndex` page intersection)
// - NEVER modifies persisted assistant message text and NEVER re-invokes LLM; surfaces TUI warning & writes `turn_meta` / Trace audit!

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { LegacySourceIndexView, SourceIndexEntry, SourceIndexStore } from "../context/source-index.ts";
import { normalizeWindowsPath } from "../runtime/path-utils.ts";

export type CitationFailureKind =
	| "missing_path"
	| "unseen_source"
	| "page_out_of_range"
	| "unseen_page"
	| "heading_mismatch"
	| "unseen_memory_card"
	| "unseen_url"
	| "quote_mismatch";

export interface CitationFailure {
	kind: CitationFailureKind;
	citation: string;
	reason: string;
}

export interface CitationVerificationContext {
	workspaceRoot: string;
	/** Active-branch `SourceIndexStore` (preferred 1A validation source). */
	sourceIndexStore?: SourceIndexStore;
	/** Explicit `SourceIndexEntry[]` snapshot (alternative to `sourceIndexStore`). */
	sourceIndexEntries?: readonly SourceIndexEntry[];
	/** Legacy `SourceIndex` view kept for downstream compatibility. */
	sourceIndex?: LegacySourceIndexView;
	/** Active `<memory_toc>` episode IDs visible in the frozen system prompt (also valid `memory:evt-...` targets). */
	frozenMemoryTocIds?: ReadonlySet<string>;
	/** Known PDF total page counts keyed by canonical workspace-relative path (`evidence/raw_docs/...`: 15). */
	pdfPageCounts?: Readonly<Record<string, number>>;
	/** Optional indexed text corpus keyed by canonical workspace-relative path for quote checks. */
	indexedTextsByPath?: Readonly<Record<string, string>>;
	/** Optional strict `SourceIndex` membership check for `[来源: ...]` anchors (default `true` when `sourceIndexStore`/`sourceIndexEntries` is provided). */
	enforceSourceIndexMembership?: boolean;
}

export interface CitationVerificationReport {
	ok: boolean;
	checkedCount: number;
	elapsedMs: number;
	failures: CitationFailure[];
	warningBanner: string | null;
	/** Non-persisted display helper kept for unit tests / preview; persisted session message is NEVER mutated! */
	annotatedText: string;
}

const STRUCTURED_CITATION_BLOCK_REGEX = /\[(?:来源|出处)\s*[:：]\s*([^\]]+)\]/g;
const BARE_WORKSPACE_REF_REGEX =
	/\b((?:knowledge\/notes|knowledge\/experience|evidence\/raw_docs|evidence\/raw_pdfs|notes|experience|raw_docs)\/[A-Za-z0-9_\u4e00-\u9fa5.\-/]+\.(?:md|markdown|txt|pdf|docx|pptx|html|htm|epub|png|jpg|jpeg|webp))(?:#([^\s\]()，。；！？,;]+))?/gi;
const QUOTED_EXCERPT_REGEX = /[「“"]([^「」“”"\n]{12,200})[」”"]/g;

/** Strip Markdown fenced code blocks (` ```...``` `) and inline backtick code spans (`` `...` ``) before scanning citations. */
export function stripMarkdownCodeForCitationScan(markdown: string): string {
	return markdown
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/~~~[\s\S]*?~~~/g, " ")
		.replace(/`[^`\n]+`/g, " ");
}

/** Normalize whitespace and fullwidth/halfwidth punctuation/alphanumerics for heading & quote comparison. */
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

/** Normalize heading anchor (`#3.2 CSV 编码` / `第三章 > 3.2 CSV 编码`) for tolerant matching. */
export function normalizeHeadingAnchor(heading: string): string {
	return heading
		.normalize("NFKC")
		.replace(/^#+/, "")
		.replace(/[\s\p{P}\p{S}]+/gu, "")
		.toLowerCase();
}

/**
 * Expand workspace path aliases (`notes/...` -> `knowledge/notes/...`, `raw_docs/...` -> `evidence/raw_docs/...`,
 * `experience/...` -> `knowledge/experience/...`, `evidence/raw_pdfs/...` -> `evidence/raw_docs/...`)
 * into canonical forward-slash workspace-relative path.
 */
export function canonicalizeWorkspaceCitationPath(rawPath: string): string {
	let p = rawPath
		.trim()
		.replace(/\\/g, "/")
		.replace(/^\.\/+/, "")
		.replace(/^\/+/, "");
	const low = p.toLowerCase();
	if (low.startsWith("notes/")) {
		p = `knowledge/${p}`;
	} else if (low.startsWith("experience/")) {
		p = `knowledge/${p}`;
	} else if (low.startsWith("raw_docs/")) {
		p = `evidence/${p}`;
	} else if (low.startsWith("evidence/raw_pdfs/")) {
		p = `evidence/raw_docs/${p.slice("evidence/raw_pdfs/".length)}`;
	}
	return p;
}

/** Parse `#p12`, `#p12-14`, `#p12-p14`, or `#章节标题` anchor fragment. */
export function parseCitationFragment(
	rawFragment: string | undefined,
): { kind: "none" } | { kind: "pages"; startPage: number; endPage: number } | { kind: "heading"; heading: string } {
	if (!rawFragment || !rawFragment.trim()) {
		return { kind: "none" };
	}
	const frag = rawFragment.trim().replace(/^#/, "");
	const pageMatch = /^p(\d+)(?:\s*-\s*p?(\d+))?$/i.exec(frag);
	if (pageMatch) {
		const startPage = Number.parseInt(pageMatch[1]!, 10);
		const endPage = pageMatch[2] ? Number.parseInt(pageMatch[2], 10) : startPage;
		return { kind: "pages", startPage, endPage };
	}
	return { kind: "heading", heading: frag };
}

/**
 * Deterministically verify all citation anchors in `answerText` in <= 5ms without mutating session history.
 */
export function verifyAnswerCitations(
	answerText: string,
	ctx: CitationVerificationContext,
): CitationVerificationReport {
	const t0 = performance.now();
	const strippedText = stripMarkdownCodeForCitationScan(answerText);
	const failures: CitationFailure[] = [];
	const seenFailureKeys = new Set<string>();
	let checkedCount = 0;

	const pushFailure = (failure: CitationFailure) => {
		const dedupKey = `${failure.kind}:${failure.citation}`;
		if (seenFailureKeys.has(dedupKey)) return;
		seenFailureKeys.add(dedupKey);
		failures.push(failure);
	};

	const entries: readonly SourceIndexEntry[] =
		ctx.sourceIndexEntries ?? (ctx.sourceIndexStore ? ctx.sourceIndexStore.getAllEntries() : []);
	const hasActiveEntryStore = ctx.sourceIndexEntries !== undefined || ctx.sourceIndexStore !== undefined;
	const enforceMembership = ctx.enforceSourceIndexMembership ?? hasActiveEntryStore;

	// Pre-index active-branch `SourceIndexEntry` items for O(1) lookup
	const entriesByNormPath = new Map<string, SourceIndexEntry[]>();
	const allowedMemoryIds = new Set<string>(
		ctx.frozenMemoryTocIds ? [...ctx.frozenMemoryTocIds].map((s) => s.toLowerCase()) : [],
	);
	const allowedUrls = new Set<string>();

	for (const e of entries) {
		if (e.kind === "memory_card") {
			allowedMemoryIds.add(
				e.key
					.replace(/^memory:/i, "")
					.trim()
					.toLowerCase(),
			);
		} else if (e.kind === "url") {
			allowedUrls.add(normalizeUrlKey(e.key));
		} else {
			const normAbs =
				e.normalizedPath ?? normalizeWindowsPath(canonicalizeWorkspaceCitationPath(e.key), ctx.workspaceRoot);
			const list = entriesByNormPath.get(normAbs) ?? [];
			list.push(e);
			entriesByNormPath.set(normAbs, list);
		}
	}

	if (ctx.sourceIndex) {
		for (const u of ctx.sourceIndex.urls) {
			allowedUrls.add(normalizeUrlKey(u));
		}
	}

	const citedValidRelPaths: string[] = [];
	const verifiedSpans = new Set<string>();

	const verifyFileAndFragment = (
		fullLabel: string,
		rawPathPart: string,
		rawFragment: string | undefined,
		requireInSourceIndex: boolean,
	) => {
		const canonRel = canonicalizeWorkspaceCitationPath(rawPathPart);
		const canonRelLow = canonRel.toLowerCase();
		const absPath = resolve(ctx.workspaceRoot, canonRel);
		const normAbs = normalizeWindowsPath(absPath);

		const existsOnDisk = existsSync(absPath);
		const matchedIndexedText = findCaseInsensitiveRecordValue(ctx.indexedTextsByPath, canonRel);
		const matchedEntries = entriesByNormPath.get(normAbs) ?? [];

		if (!existsOnDisk && matchedIndexedText === undefined && matchedEntries.length === 0) {
			pushFailure({
				kind: "missing_path",
				citation: fullLabel,
				reason: `引用的文件路径不存在：${rawPathPart}`,
			});
			return;
		}

		if (requireInSourceIndex && enforceMembership && matchedEntries.length === 0) {
			pushFailure({
				kind: "unseen_source",
				citation: fullLabel,
				reason: `引用的文件未在当前活跃分支 SourceIndex 读取/检索记录中出现：${rawPathPart}`,
			});
			return;
		}

		citedValidRelPaths.push(canonRel);

		const frag = parseCitationFragment(rawFragment);
		if (frag.kind === "pages") {
			const knownMaxPage =
				findCaseInsensitiveRecordValue(ctx.pdfPageCounts, canonRel) ??
				matchedEntries.find((e) => typeof e.totalPages === "number")?.totalPages;

			if (frag.startPage < 1 || frag.endPage < frag.startPage) {
				pushFailure({
					kind: "page_out_of_range",
					citation: fullLabel,
					reason: `引用页码格式非法 (p${frag.startPage}-${frag.endPage})：起始页不能大于结束页或小于 1。`,
				});
				return;
			}

			if (knownMaxPage !== undefined && frag.endPage > knownMaxPage) {
				pushFailure({
					kind: "page_out_of_range",
					citation: fullLabel,
					reason: `引用页码 p${frag.startPage}${frag.endPage !== frag.startPage ? `-${frag.endPage}` : ""} 超出文档 ${canonRelLow} 总页数范围 (1..${knownMaxPage})。`,
				});
				return;
			}

			// Verify page range intersects pages actually retrieved/read in `SourceIndex` when page tracking exists
			const seenPages = new Set<number>();
			for (const entry of matchedEntries) {
				for (const p of entry.pages ?? []) {
					seenPages.add(p);
				}
			}
			if (requireInSourceIndex && enforceMembership && seenPages.size > 0) {
				let anyOverlap = false;
				for (let p = frag.startPage; p <= frag.endPage; p++) {
					if (seenPages.has(p)) {
						anyOverlap = true;
						break;
					}
				}
				if (!anyOverlap) {
					pushFailure({
						kind: "unseen_page",
						citation: fullLabel,
						reason: `引用页码 #p${frag.startPage}${frag.endPage !== frag.startPage ? `-${frag.endPage}` : ""} 未在当前分支已检索页集合 (p${[...seenPages].sort((a, b) => a - b).join(",")}) 中出现。`,
					});
				}
			}
		} else if (frag.kind === "heading") {
			const targetHeadingNorm = normalizeHeadingAnchor(frag.heading);
			if (targetHeadingNorm) {
				const candidateHeadings = new Set<string>();
				for (const entry of matchedEntries) {
					for (const h of entry.headings ?? []) {
						candidateHeadings.add(normalizeHeadingAnchor(h));
					}
				}
				if (existsOnDisk && /\.(md|markdown)$/i.test(absPath)) {
					try {
						const mdText = readFileSync(absPath, "utf8");
						for (const line of mdText.split(/\r?\n/)) {
							const hm = /^#{1,6}\s+(.+?)\s*$/.exec(line);
							if (hm?.[1]) {
								candidateHeadings.add(normalizeHeadingAnchor(hm[1]));
							}
						}
					} catch {
						// Ignore disk read error
					}
				}
				if (candidateHeadings.size > 0) {
					const matched = [...candidateHeadings].some(
						(h) => h === targetHeadingNorm || h.includes(targetHeadingNorm) || targetHeadingNorm.includes(h),
					);
					if (!matched) {
						pushFailure({
							kind: "heading_mismatch",
							citation: fullLabel,
							reason: `引用章节锚点 "#${frag.heading}" 未在文档 ${canonRel} 标题结构中匹配到。`,
						});
					}
				}
			}
		}
	};

	// 1. Scan structured `[来源: ...]` / `[出处: ...]` anchors
	for (const blockMatch of strippedText.matchAll(STRUCTURED_CITATION_BLOCK_REGEX)) {
		const fullBracket = blockMatch[0]!;
		const inner = (blockMatch[1] ?? "").trim();
		if (!inner) continue;

		// A single `[来源: ref1; ref2]` may list multiple semicolon/comma-separated items
		const items = inner
			.split(
				/[;；,，]\s*(?=(?:https?:\/\/|memory:|evt-|notes\/|knowledge\/|raw_docs\/|evidence\/|experience\/|[A-Za-z]:\/))/i,
			)
			.map((s) => s.trim())
			.filter(Boolean);

		for (const item of items) {
			checkedCount += 1;
			verifiedSpans.add(item.toLowerCase());

			// 1a. Episodic memory card (`memory:evt-...` or `evt-...`)
			if (/^(?:memory:)?evt-[A-Za-z0-9-]+$/i.test(item)) {
				const cardId = item.replace(/^memory:/i, "").toLowerCase();
				if ((enforceMembership || allowedMemoryIds.size > 0) && !allowedMemoryIds.has(cardId)) {
					pushFailure({
						kind: "unseen_memory_card",
						citation: fullBracket,
						reason: `引用的情景记忆卡片 ${item} 未在本会话 <memory_toc> 或 memory_search/memory_get 记录中出现。`,
					});
				}
				continue;
			}

			// 1b. Web URL (`https://...`)
			if (/^https?:\/\//i.test(item)) {
				const cleanUrl = item.replace(/[).,;]+$/, "");
				if ((enforceMembership || ctx.sourceIndex !== undefined) && !allowedUrls.has(normalizeUrlKey(cleanUrl))) {
					pushFailure({
						kind: "unseen_url",
						citation: fullBracket,
						reason: `引用的 URL 未在本会话 SourceIndex 实际访问记录中出现：${cleanUrl}`,
					});
				}
				continue;
			}

			// 1c. File path + optional `#p12-14` / `#章节`
			const hashIdx = item.indexOf("#");
			const rawPath = hashIdx >= 0 ? item.slice(0, hashIdx).trim() : item.trim();
			const rawFrag = hashIdx >= 0 ? item.slice(hashIdx + 1).trim() : undefined;
			if (rawPath) {
				verifyFileAndFragment(fullBracket, rawPath, rawFrag, true);
			}
		}
	}

	// 2. Scan bare workspace file references outside `[来源: ...]` (path existence & PDF page bound check)
	for (const match of strippedText.matchAll(BARE_WORKSPACE_REF_REGEX)) {
		const fullRef = match[0]!;
		if (verifiedSpans.has(fullRef.toLowerCase())) continue;
		// Skip if already enclosed inside a `[来源: ...]` span
		if ([...verifiedSpans].some((s) => s.includes(fullRef.toLowerCase()))) continue;

		checkedCount += 1;
		verifyFileAndFragment(fullRef, match[1]!, match[2], false);
	}

	// 3. Optional deterministic quoted-excerpt verification when explicit corpus or plain text is available
	if (citedValidRelPaths.length > 0 && ctx.indexedTextsByPath) {
		const corpusParts: string[] = [];
		for (const relPath of [...new Set(citedValidRelPaths)]) {
			const indexed = findCaseInsensitiveRecordValue(ctx.indexedTextsByPath, relPath);
			if (indexed) {
				corpusParts.push(indexed);
			}
		}
		const normalizedCorpus = normalizeForQuoteMatch(corpusParts.join("\n"));
		if (normalizedCorpus.length > 0) {
			for (const qMatch of strippedText.matchAll(QUOTED_EXCERPT_REGEX)) {
				const quote = (qMatch[1] ?? "").trim();
				if (quote.length < 12) continue;
				checkedCount += 1;
				if (!normalizedCorpus.includes(normalizeForQuoteMatch(quote))) {
					pushFailure({
						kind: "quote_mismatch",
						citation: qMatch[0]!,
						reason: `引号摘录原文经归一化后未在所引文档索引正文中匹配到：${qMatch[0]}`,
					});
				}
			}
		}
	}

	let annotatedText = answerText;
	for (const failure of failures) {
		if (!annotatedText.includes(`${failure.citation} [未验证]`)) {
			annotatedText = annotatedText.replace(failure.citation, `${failure.citation} [未验证]`);
		}
	}

	const warningBanner =
		failures.length > 0 ? `[引用核验警告: ${failures.map((f) => `${f.citation} (${f.reason})`).join("；")}]` : null;

	return {
		ok: failures.length === 0,
		checkedCount,
		elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
		failures,
		warningBanner,
		annotatedText,
	};
}

export interface AttachCitationVerifierOptions {
	workspaceRoot: string;
	sourceIndexStore?: SourceIndexStore;
	getSourceIndex?: () => LegacySourceIndexView | undefined;
	getFrozenMemoryTocIds?: () => ReadonlySet<string>;
	getPdfPageCounts?: () => Record<string, number>;
	getIndexedTexts?: () => Record<string, string>;
	onCitationWarning?: (report: CitationVerificationReport) => void;
}

/**
 * Attach post-stream `turn_end` zero-token citation verification onto pi's ExtensionAPI:
 * - Never mutates persisted `event.message` and never triggers LLM retry!
 * - Emits TUI `[引用核验警告: ...]` notification and appends `turn_meta` audit record.
 */
export function attachCitationVerifierModule(pi: ExtensionAPI, options: AttachCitationVerifierOptions): void {
	pi.on("turn_end", (event, ctx) => {
		if (event.message.role !== "assistant") return undefined;
		const assistant = event.message as AssistantMessage;
		const text = assistant.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text)
			.join("\n");
		if (!text.trim()) return undefined;

		const report = verifyAnswerCitations(text, {
			workspaceRoot: options.workspaceRoot,
			sourceIndexStore: options.sourceIndexStore,
			sourceIndex: options.getSourceIndex?.(),
			frozenMemoryTocIds: options.getFrozenMemoryTocIds?.(),
			pdfPageCounts: options.getPdfPageCounts?.(),
			indexedTextsByPath: options.getIndexedTexts?.(),
		});

		if (report.ok) return undefined;

		// Append non-message `turn_meta` audit entry without altering `AssistantMessage` history!
		pi.appendEntry("turn_meta", {
			citationWarnings: report.failures,
			checkedCount: report.checkedCount,
			elapsedMs: report.elapsedMs,
			timestamp: new Date().toISOString(),
		});
		options.onCitationWarning?.(report);

		if (ctx.hasUI && report.warningBanner) {
			ctx.ui.notify(report.warningBanner, "warning");
		}
		return undefined;
	});
}

function normalizeUrlKey(rawUrl: string): string {
	return rawUrl
		.trim()
		.replace(/[).,;]+$/, "")
		.replace(/\/+$/, "")
		.toLowerCase();
}

function findCaseInsensitiveRecordValue<T>(
	record: Readonly<Record<string, T>> | undefined,
	targetKey: string,
): T | undefined {
	if (!record) return undefined;
	if (Object.hasOwn(record, targetKey)) return record[targetKey];
	const targetLow = targetKey.replace(/\\/g, "/").toLowerCase();
	for (const [k, v] of Object.entries(record)) {
		if (k.replace(/\\/g, "/").toLowerCase() === targetLow) {
			return v;
		}
	}
	return undefined;
}
