// Deterministic branch-persisted SourceIndex collector separating full PA-CTX-05 citation verification state
// from the <= 800 Token prioritized C2 compaction display view (PA-CTX-02, PA-CTX-05).

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { normalizeWindowsPath } from "../runtime/path-utils.ts";
import { estimateTextTokens } from "./token-estimator.ts";

export const SOURCE_INDEX_CUSTOM_TYPE = "source_index";

export type SourceEntryKind =
	| "file"
	| "note"
	| "experience"
	| "pdf"
	| "raw_doc"
	| "memory_card"
	| "url"
	| "artifact"
	| "failed_command";

export type SourceEntryOp =
	| "read"
	| "write"
	| "edit"
	| "create"
	| "search"
	| "fetch"
	| "spill"
	| "user_mention"
	| "exec_fail";

export interface SourceIndexEntry {
	kind: SourceEntryKind;
	/** Canonical path, workspace-relative path, URL, `evt-...` ID, or command summary. */
	key: string;
	normalizedPath?: string;
	op: SourceEntryOp;
	pages?: number[];
	totalPages?: number;
	headings?: string[];
	errorCode?: string;
	turnSeq: number;
}

export interface LegacySourceIndexView {
	readFiles: string[];
	modifiedFiles: string[];
	urls: string[];
	pdfPages: string[];
	artifacts: string[];
	failedCommands: Array<{ tool: string; summary: string; exitCode?: number }>;
}

/**
 * Branch-persisted `SourceIndexStore`:
 * - Collects every file read/modified/created, RAG hit (with headings / PDF pages / totalPages), M2 episode card,
 *   URL, spilled artifact, failed command, and user-mentioned path.
 * - Full set serves 1A `PA-CTX-05` zero-token citation verification.
 * - `renderForCompactionView(maxTokens = 800)` renders the prioritized `<= 800 Token` C2 summary block!
 */
export class SourceIndexStore {
	private readonly entries = new Map<string, SourceIndexEntry>();
	private currentTurnSeq = 1;

	reset(): void {
		this.entries.clear();
		this.currentTurnSeq = 1;
	}

	advanceTurn(): number {
		this.currentTurnSeq += 1;
		return this.currentTurnSeq;
	}

	getAllEntries(): SourceIndexEntry[] {
		return [...this.entries.values()].map((e) => ({
			...e,
			...(e.pages ? { pages: [...e.pages] } : {}),
			...(e.headings ? { headings: [...e.headings] } : {}),
		}));
	}

	/** Upsert a source entry, merging discovered PDF page numbers and Markdown headings monotonically. */
	record(input: Omit<SourceIndexEntry, "turnSeq"> & { turnSeq?: number }, baseDir?: string): SourceIndexEntry {
		const isUrlOrId =
			input.kind === "url" ||
			input.kind === "memory_card" ||
			input.kind === "failed_command" ||
			/^https?:\/\//i.test(input.key);
		const normPath = !isUrlOrId ? (input.normalizedPath ?? normalizeWindowsPath(input.key, baseDir)) : undefined;
		const mapKey = `${input.kind}:${normPath ?? input.key.trim()}`;

		const existing = this.entries.get(mapKey);
		const turnSeq = input.turnSeq ?? this.currentTurnSeq;

		const mergedPages = mergeUniqueNumbers(existing?.pages, input.pages);
		const mergedHeadings = mergeUniqueStrings(existing?.headings, input.headings);
		// Upgrade read/search op to edit/write/create if modified later
		const opRank: Record<SourceEntryOp, number> = {
			user_mention: 1,
			search: 2,
			spill: 2,
			fetch: 3,
			read: 3,
			exec_fail: 4,
			edit: 5,
			write: 5,
			create: 6,
		};
		const nextOp = existing && opRank[existing.op] > opRank[input.op] ? existing.op : input.op;

		const merged: SourceIndexEntry = {
			kind: input.kind,
			key: input.key.trim(),
			...(normPath ? { normalizedPath: normPath } : {}),
			op: nextOp,
			...(mergedPages.length > 0 ? { pages: mergedPages } : {}),
			...((input.totalPages ?? existing?.totalPages)
				? { totalPages: input.totalPages ?? existing?.totalPages }
				: {}),
			...(mergedHeadings.length > 0 ? { headings: mergedHeadings } : {}),
			...((input.errorCode ?? existing?.errorCode) ? { errorCode: input.errorCode ?? existing?.errorCode } : {}),
			turnSeq,
		};

		this.entries.set(mapKey, merged);
		return merged;
	}

	/** Replay `source_index` custom entries along `ctx.sessionManager.getBranch()`. */
	replayFromBranch(branchEntries: readonly SessionEntry[]): SourceIndexEntry[] {
		this.entries.clear();
		let turn = 0;

		for (const entry of branchEntries) {
			if (entry.type === "message" && entry.message.role === "user") {
				turn += 1;
			} else if (entry.type === "custom" && entry.customType === SOURCE_INDEX_CUSTOM_TYPE) {
				const data = entry.data as { entries?: unknown } | undefined;
				if (Array.isArray(data?.entries)) {
					this.entries.clear();
					for (const raw of data.entries) {
						if (typeof raw === "object" && raw !== null && typeof (raw as { kind?: unknown }).kind === "string") {
							const r = raw as Partial<SourceIndexEntry> & { path?: string };
							const key = typeof r.key === "string" ? r.key : typeof r.path === "string" ? r.path : "";
							if (!key) continue;
							this.record({
								kind: r.kind as SourceEntryKind,
								key,
								normalizedPath: r.normalizedPath,
								op: (r.op as SourceEntryOp) ?? "read",
								pages: Array.isArray(r.pages) ? r.pages : undefined,
								totalPages: typeof r.totalPages === "number" ? r.totalPages : undefined,
								headings: Array.isArray(r.headings) ? r.headings : undefined,
								errorCode: typeof r.errorCode === "string" ? r.errorCode : undefined,
								turnSeq: typeof r.turnSeq === "number" ? r.turnSeq : turn,
							});
						}
					}
				}
			}
		}

		this.currentTurnSeq = Math.max(1, turn);
		return this.getAllEntries();
	}

	/**
	 * Render the prioritized `<= 800 Token` C2 compaction view (`[1B]` Section 2.4):
	 * Priority:
	 * 1. Modified / created files (`edit`, `write`, `create`)
	 * 2. Current-turn active sources (`turnSeq >= currentTurnSeq - 1`)
	 * 3. Failed commands (`failed_command`)
	 * 4. Key URLs, PDF pages, notes, and M2 cards (most recent first)
	 * Early read-only sources beyond `maxTokens` are folded into `(+N 个历史只读来源，可用 search_session_history 回查)`!
	 */
	renderForCompactionView(maxTokens = 800): { text: string; tokens: number; foldedReadOnlyCount: number } {
		const all = this.getAllEntries();
		if (all.length === 0) {
			return {
				text: "(暂无外部来源记录)",
				tokens: estimateTextTokens("(暂无外部来源记录)"),
				foldedReadOnlyCount: 0,
			};
		}

		const priorityScore = (e: SourceIndexEntry): number => {
			if (e.op === "create" || e.op === "edit" || e.op === "write") return 100;
			if (e.turnSeq >= this.currentTurnSeq - 1) return 80;
			if (e.kind === "failed_command") return 70;
			if (e.kind === "pdf" || e.kind === "url" || e.kind === "memory_card") return 50;
			return 20;
		};

		const sorted = [...all].sort(
			(a, b) => priorityScore(b) - priorityScore(a) || b.turnSeq - a.turnSeq || a.key.localeCompare(b.key),
		);

		const lines: string[] = [];
		let usedTokens = 0;
		let foldedCount = 0;
		const reserveFoldNoticeTokens = 32;

		for (const item of sorted) {
			const pageSuffix = item.pages && item.pages.length > 0 ? ` (p${formatCompactPages(item.pages)})` : "";
			const line = `- [${item.op}:${item.kind}] ${item.key}${pageSuffix}`;
			const lineTokens = estimateTextTokens(line) + 1;
			if (usedTokens + lineTokens + reserveFoldNoticeTokens > maxTokens) {
				foldedCount += 1;
				continue;
			}
			lines.push(line);
			usedTokens += lineTokens;
		}

		if (foldedCount > 0) {
			lines.push(`- (+${foldedCount} 个历史只读来源，可用 search_session_history 回查)`);
		}

		const rendered = lines.join("\n");
		return {
			text: rendered,
			tokens: estimateTextTokens(rendered),
			foldedReadOnlyCount: foldedCount,
		};
	}

	/** Convert to legacy summary shape for M4-M9 / CompactionDetails compatibility. */
	toLegacyView(): LegacySourceIndexView {
		const readFiles: string[] = [];
		const modifiedFiles: string[] = [];
		const urls: string[] = [];
		const pdfPages: string[] = [];
		const artifacts: string[] = [];
		const failedCommands: Array<{ tool: string; summary: string; exitCode?: number }> = [];

		for (const e of this.entries.values()) {
			if (e.kind === "url") {
				urls.push(e.key);
			} else if (e.kind === "artifact") {
				artifacts.push(e.key);
			} else if (e.kind === "failed_command") {
				failedCommands.push({ tool: "bash", summary: e.key });
			} else if (e.kind === "pdf") {
				const pStr = e.pages && e.pages.length > 0 ? `${e.key}#p${formatCompactPages(e.pages)}` : e.key;
				pdfPages.push(pStr);
				readFiles.push(e.key);
			} else if (e.op === "edit" || e.op === "write" || e.op === "create") {
				modifiedFiles.push(e.key);
			} else if (e.kind !== "memory_card") {
				readFiles.push(e.key);
			}
		}

		return { readFiles, modifiedFiles, urls, pdfPages, artifacts, failedCommands };
	}
}

function mergeUniqueNumbers(a?: readonly number[], b?: readonly number[]): number[] {
	const set = new Set<number>(a ?? []);
	for (const n of b ?? []) {
		if (Number.isInteger(n) && n > 0) set.add(n);
	}
	return [...set].sort((x, y) => x - y);
}

function mergeUniqueStrings(a?: readonly string[], b?: readonly string[]): string[] {
	const set = new Set<string>(a ?? []);
	for (const s of b ?? []) {
		const t = s.trim();
		if (t) set.add(t);
	}
	return [...set];
}

function formatCompactPages(pages: readonly number[]): string {
	if (pages.length === 0) return "";
	const sorted = [...pages].sort((a, b) => a - b);
	const ranges: string[] = [];
	let start = sorted[0]!;
	let prev = start;
	for (let i = 1; i < sorted.length; i++) {
		const cur = sorted[i]!;
		if (cur === prev + 1) {
			prev = cur;
		} else {
			ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
			start = cur;
			prev = cur;
		}
	}
	ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
	return ranges.join(",");
}
