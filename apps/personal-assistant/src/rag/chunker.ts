// Structure-aware recursive chunker (Section 3.3.2):
// - `H1 -> H2 -> H3 -> blank-line paragraph -> sentence` with PDF `page_range` binding
// - Atomic block protection (code / Markdown table / math) up to 1,200 CJK Tokens
// - > 1,200 Token continuation splitting: tables repeat original header (`[表格续块 i/N]`), code re-wraps fence (`[代码续块 i/N]`)
// - Target 350-600T, cap 800T, ~15% intra-section overlap, < 80-char fragment merge, deterministic `[文档 | 路径 | ...]` prefix
// - Procedural memory `knowledge/experience/*.md` ALWAYS stored as 1 whole single chunk focusing FTS on metadata!

import { createHash } from "node:crypto";
import { estimateTextTokens } from "../context/token-estimator.ts";
import type { KnowledgeDocType, ParsedKnowledgeDocument } from "./parser.ts";
import { segmentTextForFts } from "./sqlite-vec-engine.ts";

export interface KnowledgeChunkRecord {
	chunkId: string;
	path: string;
	docType: KnowledgeDocType;
	seq: number;
	title: string;
	section: string;
	pageRange: string | null;
	tags: string[];
	docDate: string;
	sourceDocs: string[];
	experienceStatus: "active" | "deprecated" | null;
	structPrefix: string;
	contentRaw: string;
	contentSegmented: string;
}

export interface ChunkingPolicy {
	targetMinTokens: number;
	targetMaxTokens: number;
	regularCapTokens: number;
	atomicCapTokens: number;
	overlapRatio: number;
	minFragmentChars: number;
}

export const DEFAULT_CHUNKING_POLICY: ChunkingPolicy = {
	targetMinTokens: 350,
	targetMaxTokens: 550,
	regularCapTokens: 800,
	atomicCapTokens: 1200,
	overlapRatio: 0.15,
	minFragmentChars: 80,
};

interface AtomicOrProseUnit {
	kind: "prose" | "code" | "table" | "math";
	text: string;
	fenceOpen?: string;
}

/** Build zero-LLM deterministic structural prefix `[文档: ... | 路径: ... | 章节: ... | 页码: ... | 标签: ... | 更新: ...]`. */
export function buildDeterministicStructPrefix(params: {
	title: string;
	relPath: string;
	section: string;
	pageRange: string | null;
	tags: readonly string[];
	docDate: string;
}): string {
	const parts = [`文档: ${params.title}`, `路径: ${params.relPath}`, `章节: ${params.section || params.title}`];
	if (params.pageRange) {
		parts.push(`页码: ${params.pageRange}`);
	}
	if (params.tags.length > 0) {
		parts.push(`标签: ${params.tags.join(", ")}`);
	}
	if (params.docDate) {
		parts.push(`更新: ${params.docDate}`);
	}
	return `[${parts.join(" | ")}]`;
}

/**
 * Chunk a `ParsedKnowledgeDocument` into `KnowledgeChunkRecord[]`:
 * - `experience/*.md` is ALWAYS kept as 1 single whole-document chunk across all phases,
 *   with `contentSegmented` indexing `title + when_to_use + symptoms + tags` metadata!
 */
export function chunkKnowledgeDocument(
	doc: ParsedKnowledgeDocument,
	policyOverrides: Partial<ChunkingPolicy> = {},
): KnowledgeChunkRecord[] {
	const policy: ChunkingPolicy = { ...DEFAULT_CHUNKING_POLICY, ...policyOverrides };

	// Procedural memory `knowledge/experience/*.md`: ALWAYS 1 whole single chunk!
	if (doc.docType === "experience") {
		const fullBody = doc.sections
			.map((s) => s.text)
			.join("\n\n")
			.trim();
		const meta = doc.experienceMeta;
		const structPrefix = buildDeterministicStructPrefix({
			title: doc.title,
			relPath: doc.relPath,
			section: doc.title,
			pageRange: null,
			tags: doc.tags,
			docDate: doc.docDate,
		});
		// Focus FTS5 shadow segmentation on metadata (`title + when_to_use + symptoms + tags`) as mandated by Section 3.2.3
		const metadataText = [doc.title, meta?.whenToUse ?? "", ...(meta?.symptoms ?? []), ...doc.tags]
			.filter(Boolean)
			.join(" ");

		return [
			{
				chunkId: makeDeterministicChunkId(doc.relPath, 0),
				path: doc.relPath,
				docType: "experience",
				seq: 0,
				title: doc.title,
				section: doc.title,
				pageRange: null,
				tags: [...doc.tags],
				docDate: doc.docDate,
				sourceDocs: [...doc.sourceDocs],
				experienceStatus: meta?.status ?? "active",
				structPrefix,
				contentRaw: fullBody,
				contentSegmented: segmentTextForFts(metadataText),
			},
		];
	}

	const chunks: KnowledgeChunkRecord[] = [];
	let seq = 0;

	for (const sec of doc.sections) {
		const sectionLabel = sec.headings.join(" > ") || doc.title;
		const pageRange = formatPageRange(sec.pageStart, sec.pageEnd);
		const pieces = splitSectionBodyIntoChunkTexts(sec.text, policy);

		for (const pieceText of pieces) {
			const trimmed = pieceText.trim();
			if (!trimmed) continue;
			const structPrefix = buildDeterministicStructPrefix({
				title: doc.title,
				relPath: doc.relPath,
				section: sectionLabel,
				pageRange,
				tags: doc.tags,
				docDate: doc.docDate,
			});
			chunks.push({
				chunkId: makeDeterministicChunkId(doc.relPath, seq),
				path: doc.relPath,
				docType: doc.docType,
				seq,
				title: doc.title,
				section: sectionLabel,
				pageRange,
				tags: [...doc.tags],
				docDate: doc.docDate,
				sourceDocs: [...doc.sourceDocs],
				experienceStatus: null,
				structPrefix,
				contentRaw: trimmed,
				contentSegmented: segmentTextForFts(`${doc.title} ${sectionLabel} ${doc.tags.join(" ")} ${trimmed}`),
			});
			seq += 1;
		}
	}

	return chunks;
}

function splitSectionBodyIntoChunkTexts(sectionText: string, policy: ChunkingPolicy): string[] {
	const units = parseAtomicAndProseUnits(sectionText);
	const expandedPieces: Array<{ text: string; isAtomicContinuation: boolean }> = [];

	for (const unit of units) {
		const unitTokens = estimateTextTokens(unit.text);
		if (unit.kind === "table") {
			if (unitTokens <= policy.atomicCapTokens) {
				expandedPieces.push({ text: unit.text, isAtomicContinuation: true });
			} else {
				for (const part of splitOversizedMarkdownTable(unit.text, policy.atomicCapTokens)) {
					expandedPieces.push({ text: part, isAtomicContinuation: true });
				}
			}
			continue;
		}

		if (unit.kind === "code" || unit.kind === "math") {
			if (unitTokens <= policy.atomicCapTokens) {
				expandedPieces.push({ text: unit.text, isAtomicContinuation: true });
			} else {
				for (const part of splitOversizedCodeOrMathBlock(unit, policy.atomicCapTokens)) {
					expandedPieces.push({ text: part, isAtomicContinuation: true });
				}
			}
			continue;
		}

		// Prose unit: split by blank-line paragraphs -> sentences if a paragraph exceeds `regularCapTokens`
		const paragraphs = unit.text
			.split(/\n{2,}/)
			.map((p) => p.trim())
			.filter(Boolean);

		for (const para of paragraphs) {
			if (estimateTextTokens(para) <= policy.regularCapTokens) {
				expandedPieces.push({ text: para, isAtomicContinuation: false });
			} else {
				for (const sentChunk of splitLongProseParagraphBySentences(
					para,
					policy.targetMaxTokens,
					policy.regularCapTokens,
				)) {
					expandedPieces.push({ text: sentChunk, isAtomicContinuation: false });
				}
			}
		}
	}

	// Merge consecutive pieces within the same section up to `targetMaxTokens` / `regularCapTokens`,
	// applying ~15% tail overlap on prose transitions and absorbing `< 80` char fragments!
	const finalized: string[] = [];
	let bufferText = "";

	const flushBufferWithOverlap = (carryOverlap: boolean) => {
		const clean = bufferText.trim();
		if (!clean) {
			bufferText = "";
			return;
		}
		finalized.push(clean);
		if (carryOverlap) {
			const overlapBudget = Math.max(30, Math.floor(estimateTextTokens(clean) * policy.overlapRatio));
			bufferText = extractProseTailOverlap(clean, overlapBudget);
		} else {
			bufferText = "";
		}
	};

	for (const piece of expandedPieces) {
		const pieceTokens = estimateTextTokens(piece.text);

		// Oversized atomic blocks (> regularCapTokens up to 1200T) stand cleanly as their own chunk
		if (piece.isAtomicContinuation && pieceTokens > policy.targetMaxTokens) {
			if (bufferText.trim()) {
				flushBufferWithOverlap(false);
			}
			finalized.push(piece.text);
			continue;
		}

		if (!bufferText.trim()) {
			bufferText = piece.text;
			continue;
		}

		const combined = `${bufferText}\n\n${piece.text}`;
		const combinedTokens = estimateTextTokens(combined);

		if (
			combinedTokens <= policy.targetMaxTokens ||
			(combinedTokens <= policy.regularCapTokens && piece.text.length < policy.minFragmentChars)
		) {
			bufferText = combined;
		} else {
			flushBufferWithOverlap(!piece.isAtomicContinuation);
			bufferText = bufferText.trim() ? `${bufferText}\n\n${piece.text}` : piece.text;
			if (estimateTextTokens(bufferText) > policy.regularCapTokens) {
				// Overlap + new piece exceeded regularCapTokens: emit new piece without overlap prefix
				bufferText = piece.text;
			}
		}
	}

	if (bufferText.trim()) {
		// Merge tiny trailing `< 80` char fragment into previous chunk if within `regularCapTokens`
		if (
			finalized.length > 0 &&
			bufferText.trim().length < policy.minFragmentChars &&
			estimateTextTokens(`${finalized[finalized.length - 1]}\n\n${bufferText.trim()}`) <= policy.regularCapTokens
		) {
			finalized[finalized.length - 1] = `${finalized[finalized.length - 1]}\n\n${bufferText.trim()}`;
		} else {
			finalized.push(bufferText.trim());
		}
	}

	return finalized;
}

/**
 * Split an oversized Markdown table (`> 1,200 Tokens`) strictly along complete table rows,
 * repeating the original 2-line header (`| h1 | h2 |` + `|---|---|`) and labeling `[表格续块 i/N]`!
 */
export function splitOversizedMarkdownTable(tableText: string, maxTokens = 1200): string[] {
	const lines = tableText
		.split("\n")
		.map((l) => l.trimEnd())
		.filter((l) => l.trim().length > 0);
	if (lines.length <= 2) return [tableText];

	const hasSeparator = /^\|?[\s:-]+\|[\s|:-]*$/.test(lines[1] ?? "");
	const headerLines = hasSeparator ? lines.slice(0, 2) : [lines[0]!, "| --- |"];
	const bodyRows = hasSeparator ? lines.slice(2) : lines.slice(1);
	const headerBlock = headerLines.join("\n");
	const headerAndLabelBudget = estimateTextTokens(headerBlock) + 25;
	const rowBudget = Math.max(100, maxTokens - headerAndLabelBudget);

	const rawParts: string[][] = [];
	let curRows: string[] = [];
	let curTokens = 0;

	for (const row of bodyRows) {
		const rt = estimateTextTokens(row) + 1;
		if (curRows.length > 0 && curTokens + rt > rowBudget) {
			rawParts.push(curRows);
			curRows = [];
			curTokens = 0;
		}
		curRows.push(row);
		curTokens += rt;
	}
	if (curRows.length > 0) {
		rawParts.push(curRows);
	}

	const total = rawParts.length;
	return rawParts.map((rows, idx) => `[表格续块 ${idx + 1}/${total}]\n${headerBlock}\n${rows.join("\n")}`);
}

/**
 * Split an oversized fenced code block or `$$...$$` math block (`> 1,200 Tokens`) along complete lines,
 * re-wrapping each continuation chunk with the original fence language (`[代码续块 i/N]`)!
 */
export function splitOversizedCodeOrMathBlock(unit: AtomicOrProseUnit, maxTokens = 1200): string[] {
	const lines = unit.text.split("\n");
	const isMath = unit.kind === "math";
	const openFence = isMath ? "$$" : (unit.fenceOpen ?? "```");
	const closeFence = isMath ? "$$" : "```";

	// Strip outer fences before slicing inner lines
	let innerLines = lines;
	if (lines[0]?.trim().startsWith(isMath ? "$$" : "```")) {
		innerLines = innerLines.slice(1);
	}
	if (innerLines.length > 0 && innerLines[innerLines.length - 1]?.trim().startsWith(closeFence)) {
		innerLines = innerLines.slice(0, -1);
	}

	const overheadTokens = estimateTextTokens(openFence) + estimateTextTokens(closeFence) + 25;
	const bodyBudget = Math.max(100, maxTokens - overheadTokens);

	const slices: string[][] = [];
	let cur: string[] = [];
	let curTokens = 0;

	for (const line of innerLines) {
		const lt = estimateTextTokens(line) + 1;
		if (cur.length > 0 && curTokens + lt > bodyBudget) {
			slices.push(cur);
			cur = [];
			curTokens = 0;
		}
		cur.push(line);
		curTokens += lt;
	}
	if (cur.length > 0) {
		slices.push(cur);
	}

	const total = slices.length;
	const labelName = isMath ? "公式续块" : "代码续块";
	return slices.map(
		(partLines, idx) => `[${labelName} ${idx + 1}/${total}]\n${openFence}\n${partLines.join("\n")}\n${closeFence}`,
	);
}

function parseAtomicAndProseUnits(text: string): AtomicOrProseUnit[] {
	const lines = text.split("\n");
	const units: AtomicOrProseUnit[] = [];
	let proseBuf: string[] = [];
	let i = 0;

	const flushProse = () => {
		const joined = proseBuf.join("\n").trim();
		proseBuf = [];
		if (joined) {
			units.push({ kind: "prose", text: joined });
		}
	};

	while (i < lines.length) {
		const line = lines[i] ?? "";
		const trimmed = line.trim();

		// 1. Fenced code block ```lang ... ```
		if (trimmed.startsWith("```")) {
			flushProse();
			const fenceOpen = trimmed;
			const blockLines = [line];
			i += 1;
			while (i < lines.length) {
				const cur = lines[i] ?? "";
				blockLines.push(cur);
				i += 1;
				if (cur.trim().startsWith("```")) break;
			}
			units.push({ kind: "code", text: blockLines.join("\n"), fenceOpen });
			continue;
		}

		// 2. Display math block $$ ... $$
		if (trimmed.startsWith("$$")) {
			flushProse();
			const blockLines = [line];
			i += 1;
			if (!trimmed.endsWith("$$") || trimmed === "$$") {
				while (i < lines.length) {
					const cur = lines[i] ?? "";
					blockLines.push(cur);
					i += 1;
					if (cur.trim().endsWith("$$")) break;
				}
			}
			units.push({ kind: "math", text: blockLines.join("\n") });
			continue;
		}

		// 3. Markdown table (at least 2 consecutive `| ... |` lines)
		if (isMarkdownTableLine(trimmed) && isMarkdownTableLine((lines[i + 1] ?? "").trim())) {
			flushProse();
			const tableLines: string[] = [];
			while (i < lines.length && isMarkdownTableLine((lines[i] ?? "").trim())) {
				tableLines.push(lines[i]!);
				i += 1;
			}
			units.push({ kind: "table", text: tableLines.join("\n") });
			continue;
		}

		proseBuf.push(line);
		i += 1;
	}

	flushProse();
	return units;
}

function isMarkdownTableLine(trimmedLine: string): boolean {
	return trimmedLine.startsWith("|") && trimmedLine.includes("|", 1);
}

function splitLongProseParagraphBySentences(
	paragraph: string,
	targetMaxTokens: number,
	hardCapTokens: number,
): string[] {
	const sentences = paragraph
		.split(/(?<=[。！？；.!?;])\s*|\n+/)
		.map((s) => s.trim())
		.filter(Boolean);

	const out: string[] = [];
	let cur = "";

	for (const sent of sentences) {
		if (!cur) {
			if (estimateTextTokens(sent) <= hardCapTokens) {
				cur = sent;
			} else {
				// Single giant unpunctuated run: slice cleanly by character budget
				const chars = Array.from(sent);
				const step = Math.max(100, Math.floor(targetMaxTokens * 0.9));
				for (let k = 0; k < chars.length; k += step) {
					out.push(chars.slice(k, k + step).join(""));
				}
			}
			continue;
		}
		const candidate = `${cur}${/^[A-Za-z0-9]/.test(sent) ? " " : ""}${sent}`;
		if (estimateTextTokens(candidate) <= targetMaxTokens) {
			cur = candidate;
		} else {
			out.push(cur);
			cur = sent;
		}
	}
	if (cur) out.push(cur);
	return out;
}

function extractProseTailOverlap(text: string, overlapBudgetTokens: number): string {
	const sentences = text
		.split(/(?<=[。！？；.!?;])\s*|\n+/)
		.map((s) => s.trim())
		.filter(Boolean);
	if (sentences.length <= 1) return "";
	const tail: string[] = [];
	let used = 0;
	for (let i = sentences.length - 1; i >= 1; i--) {
		const s = sentences[i]!;
		const t = estimateTextTokens(s);
		if (used + t > overlapBudgetTokens) break;
		tail.unshift(s);
		used += t;
	}
	return tail.join(" ");
}

function formatPageRange(start?: number, end?: number): string | null {
	if (start === undefined) return null;
	if (end === undefined || end === start) return `${start}`;
	return `${start}-${end}`;
}

function makeDeterministicChunkId(relPath: string, seq: number): string {
	const digest = createHash("sha256").update(`${relPath}#${seq}`).digest("hex").slice(0, 16);
	return `chk-${digest}`;
}
