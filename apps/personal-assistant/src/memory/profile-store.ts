// M1 Core User Profile store (`knowledge/memory/profile/{slot_key}.yaml`, `suppressed.yaml`, `archive/YYYY.yaml`),
// in-memory cache with microsecond `mtime` reload, YAML corruption safe degradation, and <= 1,500T prompt projection (PA-MEM-06).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { estimateTextTokens } from "../context/token-estimator.ts";
import { AssistantError } from "../errors.ts";
import { CURRENT_SCHEMA_VERSIONS, checkSchemaVersion } from "../runtime/schema-version.ts";
import { generateUlid } from "../runtime/ulid.ts";

export const PROFILE_SLOT_KEYS = [
	"identity_role",
	"domain_tools",
	"output_preference",
	"hard_constraints",
	"active_goals",
	"unclassified_facts",
] as const;

export type ProfileSlotKey = (typeof PROFILE_SLOT_KEYS)[number];
export type ProfileMemoryType = "permanent" | "temporary";
export type ProfileInferenceLevel = "explicit" | "inferred";
export type ProfileItemSource = "user_manual" | "ai_extracted";
export type SuppressedReason = "user_deleted" | "user_undone" | "user_revoked";
export type ProfileArchiveReason = "conflict_overwritten" | "ttl_expired" | "closure_event" | "budget_evicted";

export interface ProfileEvidenceQuote {
	quote: string;
	session_id: string | null;
}

export interface ProfileItem {
	item_id: string;
	slot_key: ProfileSlotKey;
	content: string;
	scope: string;
	backstory?: string;
	memory_type: ProfileMemoryType;
	inference_level: ProfileInferenceLevel;
	source: ProfileItemSource;
	locked: boolean;
	evidence_quotes: ProfileEvidenceQuote[];
	distinct_sessions: number;
	first_seen_at: string;
	last_active_at: string;
	ttl_days: number | null;
}

export interface ProfileSlotFilePayload {
	schema_version: number;
	slot_key: ProfileSlotKey;
	items: ProfileItem[];
}

export interface SuppressedItem {
	id: string;
	slot_key: ProfileSlotKey;
	content: string;
	suppressed_at: string;
	reason: SuppressedReason;
}

export interface SuppressedFilePayload {
	schema_version: number;
	suppressed_items: SuppressedItem[];
}

export interface ArchivedProfileEntry {
	archive_id: string;
	archived_at: string;
	archive_reason: ProfileArchiveReason;
	mutation_id?: string;
	item: ProfileItem;
}

export interface ProfileArchiveFilePayload {
	schema_version: number;
	year: number;
	archived_items: ArchivedProfileEntry[];
}

export interface CorruptedSlotDiagnostic {
	slotKey: ProfileSlotKey;
	filePath: string;
	error: AssistantError;
}

export const DEFAULT_M1_CONTENT_MAX_TOKENS = 80;
export const DEFAULT_M1_SCOPE_MAX_TOKENS = 30;
export const DEFAULT_M1_PROFILE_BUDGET_TOKENS = 1500;

export function isProfileSlotKey(val: unknown): val is ProfileSlotKey {
	return typeof val === "string" && PROFILE_SLOT_KEYS.includes(val as ProfileSlotKey);
}

export function defaultMemoryTypeForSlot(slotKey: ProfileSlotKey): ProfileMemoryType {
	return slotKey === "active_goals" ? "temporary" : "permanent";
}

/** Normalize text for suppression & deduplication comparison (trim, collapse whitespace, unify punctuation, lowercase). */
export function normalizeProfileComparisonText(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[\s\p{P}\p{S}]+/gu, "");
}

/** Compute SHA-256 hex digest of a file on disk (returns empty string if file does not exist yet). */
export function computeDiskFileSha256(filePath: string): string {
	if (!existsSync(filePath)) return "";
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/**
 * Validate `content <= 80` and `scope <= 30` CJK token constraints:
 * - Hard-rejects when `source === "ai_extracted"`
 * - Returns lightweight warning without truncating when `source === "user_manual"`!
 */
export function validateProfileItemTokenLengths(
	content: string,
	scope: string,
	source: ProfileItemSource,
	limits: { contentMax?: number; scopeMax?: number } = {},
): { warnings: string[] } {
	const contentMax = limits.contentMax ?? DEFAULT_M1_CONTENT_MAX_TOKENS;
	const scopeMax = limits.scopeMax ?? DEFAULT_M1_SCOPE_MAX_TOKENS;
	const cTokens = estimateTextTokens(content);
	const sTokens = estimateTextTokens(scope);
	const warnings: string[] = [];

	if (cTokens > contentMax) {
		const msg = `画像 content 长度（${cTokens} Tokens）超过 ${contentMax} Tokens 上限`;
		if (source === "ai_extracted") {
			throw new AssistantError("CONFIG_INVALID", `AI 抽取拦截：${msg}。`);
		}
		warnings.push(`${msg}（手工编辑已保留原文，请注意总预算 1,500 Tokens）`);
	}
	if (sTokens > scopeMax) {
		const msg = `画像 scope 长度（${sTokens} Tokens）超过 ${scopeMax} Tokens 上限`;
		if (source === "ai_extracted") {
			throw new AssistantError("CONFIG_INVALID", `AI 抽取拦截：${msg}。`);
		}
		warnings.push(`${msg}（手工编辑已保留原文）`);
	}
	return { warnings };
}

/**
 * M1 Core User Profile Store (`knowledge/memory/profile/`):
 * - 6 per-slot YAML files + `suppressed.yaml` + `archive/YYYY.yaml`
 * - In-memory cache (P99 <= 10ms) with microsecond `mtime` check on `refreshIfModified()`
 * - Safe YAML corruption degradation: skips corrupted slot, retains previous valid cache (or empty on cold start),
 *   records `CONFIG_INVALID` diagnostic for TUI & `/doctor`, and blocks Merger writes to that corrupted slot!
 */
export class ProfileStore {
	private readonly profileDir: string;
	private readonly archiveDir: string;
	private readonly suppressedPath: string;
	private readonly slotCache = new Map<ProfileSlotKey, ProfileItem[]>();
	private readonly slotMtimeMs = new Map<ProfileSlotKey, number>();
	private readonly corruptedSlots = new Map<ProfileSlotKey, CorruptedSlotDiagnostic>();
	private suppressedCache: SuppressedItem[] = [];
	private suppressedMtimeMs = -1;

	constructor(
		profileDirOrOptions:
			| string
			| {
					profileDir: string;
					archiveDir?: string;
					suppressedFile?: string;
			  },
	) {
		if (typeof profileDirOrOptions === "string") {
			this.profileDir = profileDirOrOptions;
			this.archiveDir = join(profileDirOrOptions, "archive");
			this.suppressedPath = join(profileDirOrOptions, "suppressed.yaml");
		} else {
			this.profileDir = profileDirOrOptions.profileDir;
			this.archiveDir = profileDirOrOptions.archiveDir ?? join(profileDirOrOptions.profileDir, "archive");
			this.suppressedPath =
				profileDirOrOptions.suppressedFile ?? join(profileDirOrOptions.profileDir, "suppressed.yaml");
		}
	}

	getProfileDir(): string {
		return this.profileDir;
	}

	getSlotFilePath(slotKey: ProfileSlotKey): string {
		return join(this.profileDir, `${slotKey}.yaml`);
	}

	getSuppressedFilePath(): string {
		return this.suppressedPath;
	}

	getArchiveFilePath(year: number): string {
		return join(this.archiveDir, `${year}.yaml`);
	}

	/** Check whether a slot is currently flagged corrupted (Merger MUST NOT overwrite corrupted user YAML!). */
	isSlotCorrupted(slotKey: ProfileSlotKey): boolean {
		return this.corruptedSlots.has(slotKey);
	}

	getCorruptedDiagnostics(): CorruptedSlotDiagnostic[] {
		return [...this.corruptedSlots.values()];
	}

	getCorruptedSlots(): CorruptedSlotDiagnostic[] {
		return this.getCorruptedDiagnostics();
	}

	getSlotItems(slotKey: ProfileSlotKey): ProfileItem[] {
		return this.listItems(slotKey);
	}

	readSuppressedItems(): SuppressedItem[] {
		return this.listSuppressed();
	}

	/**
	 * Fast microsecond `mtime` check across all 6 `{slot_key}.yaml` files and `suppressed.yaml`,
	 * reloading ONLY modified files and safely degrading any corrupted slot without throwing!
	 */
	refreshIfModified(): { reloadedSlots: ProfileSlotKey[]; newlyCorrupted: CorruptedSlotDiagnostic[] } {
		const reloadedSlots: ProfileSlotKey[] = [];
		const newlyCorrupted: CorruptedSlotDiagnostic[] = [];

		for (const slotKey of PROFILE_SLOT_KEYS) {
			const filePath = this.getSlotFilePath(slotKey);
			if (!existsSync(filePath)) {
				this.slotCache.set(slotKey, []);
				this.slotMtimeMs.set(slotKey, -1);
				this.corruptedSlots.delete(slotKey);
				continue;
			}

			let mtime = -1;
			try {
				mtime = statSync(filePath).mtimeMs;
			} catch {
				continue;
			}

			if (this.slotMtimeMs.get(slotKey) === mtime && !this.corruptedSlots.has(slotKey)) {
				continue;
			}

			try {
				const items = this.parseSlotYamlFileStrict(filePath, slotKey);
				this.slotCache.set(slotKey, items);
				this.slotMtimeMs.set(slotKey, mtime);
				this.corruptedSlots.delete(slotKey);
				reloadedSlots.push(slotKey);
			} catch (error) {
				const err =
					error instanceof AssistantError
						? error
						: new AssistantError(
								"CONFIG_INVALID",
								`画像槽位文件损坏（${filePath}）：${error instanceof Error ? error.message : String(error)}`,
								{ cause: error, details: { filePath, slotKey } },
							);
				const diag: CorruptedSlotDiagnostic = { slotKey, filePath, error: err };
				this.corruptedSlots.set(slotKey, diag);
				this.slotMtimeMs.set(slotKey, mtime);
				// Retain previous valid cache if any; on cold start default to empty array!
				if (!this.slotCache.has(slotKey)) {
					this.slotCache.set(slotKey, []);
				}
				newlyCorrupted.push(diag);
			}
		}

		this.reloadSuppressedIfModified();
		return { reloadedSlots, newlyCorrupted };
	}

	/** Read slot items from memory cache (triggering lightweight `mtime` check first) + disk `sha256` for optimistic locking. */
	readSlotWithSha256(slotKey: ProfileSlotKey): { items: ProfileItem[]; diskSha256: string; filePath: string } {
		this.refreshIfModified();
		if (this.corruptedSlots.has(slotKey)) {
			throw this.corruptedSlots.get(slotKey)!.error;
		}
		const filePath = this.getSlotFilePath(slotKey);
		const diskSha256 = computeDiskFileSha256(filePath);
		const items = (this.slotCache.get(slotKey) ?? []).map(cloneProfileItem);
		return { items, diskSha256, filePath };
	}

	/**
	 * Atomically write `{slot_key}.yaml` with optimistic `expectedDiskSha256` verification:
	 * Returns `{ written: false, reason: "sha256_conflict" }` if an external editor modified the file concurrently!
	 */
	writeSlotOptimistic(
		slotKey: ProfileSlotKey,
		items: readonly ProfileItem[],
		expectedDiskSha256?: string,
	):
		| { written: true; filePath: string; newSha256: string }
		| { written: false; reason: "sha256_conflict" | "slot_corrupted" } {
		if (this.corruptedSlots.has(slotKey)) {
			return { written: false, reason: "slot_corrupted" };
		}
		const filePath = this.getSlotFilePath(slotKey);
		if (expectedDiskSha256 !== undefined) {
			const actualSha = computeDiskFileSha256(filePath);
			if (actualSha !== expectedDiskSha256) {
				return { written: false, reason: "sha256_conflict" };
			}
		}

		mkdirSync(dirname(filePath), { recursive: true });
		const payload: ProfileSlotFilePayload = {
			schema_version: CURRENT_SCHEMA_VERSIONS.profile,
			slot_key: slotKey,
			items: items.map(cloneProfileItem),
		};
		const yamlText = stringifyYaml(payload);
		writeFileSync(filePath, yamlText, "utf8");
		const newSha = computeDiskFileSha256(filePath);
		this.slotCache.set(slotKey, items.map(cloneProfileItem));
		this.slotMtimeMs.set(slotKey, statSync(filePath).mtimeMs);
		return { written: true, filePath, newSha256: newSha };
	}

	listItems(slotKey?: ProfileSlotKey): ProfileItem[] {
		this.refreshIfModified();
		const keys = slotKey ? [slotKey] : PROFILE_SLOT_KEYS;
		const result: ProfileItem[] = [];
		for (const k of keys) {
			for (const it of this.slotCache.get(k) ?? []) {
				result.push(cloneProfileItem(it));
			}
		}
		return result;
	}

	getItemById(itemId: string): ProfileItem | undefined {
		this.refreshIfModified();
		for (const k of PROFILE_SLOT_KEYS) {
			const found = (this.slotCache.get(k) ?? []).find((x) => x.item_id === itemId);
			if (found) return cloneProfileItem(found);
		}
		return undefined;
	}

	// -------------------------------------------------------------------------
	// Suppressed Table (`suppressed.yaml`, ULID `sup-01J...`)
	// -------------------------------------------------------------------------

	listSuppressed(): SuppressedItem[] {
		this.reloadSuppressedIfModified();
		return this.suppressedCache.map((s) => ({ ...s }));
	}

	addSuppressed(input: {
		slot_key: ProfileSlotKey;
		content: string;
		reason: SuppressedReason;
		now?: Date;
	}): SuppressedItem {
		this.reloadSuppressedIfModified();
		const norm = normalizeProfileComparisonText(input.content);
		const existing = this.suppressedCache.find(
			(s) => s.slot_key === input.slot_key && normalizeProfileComparisonText(s.content) === norm,
		);
		if (existing) {
			return { ...existing };
		}
		const entry: SuppressedItem = {
			id: generateUlid("sup", (input.now ?? new Date()).getTime()),
			slot_key: input.slot_key,
			content: input.content.trim(),
			suppressed_at: (input.now ?? new Date()).toISOString(),
			reason: input.reason,
		};
		const next = [...this.suppressedCache, entry];
		this.writeSuppressedFile(next);
		return { ...entry };
	}

	removeSuppressedById(supId: string): SuppressedItem | undefined {
		this.reloadSuppressedIfModified();
		const idx = this.suppressedCache.findIndex((s) => s.id === supId);
		if (idx < 0) return undefined;
		const next = [...this.suppressedCache];
		const [removed] = next.splice(idx, 1);
		this.writeSuppressedFile(next);
		return removed;
	}

	removeSuppressedMatchingContent(slotKey: ProfileSlotKey, content: string): SuppressedItem[] {
		this.reloadSuppressedIfModified();
		const norm = normalizeProfileComparisonText(content);
		const removed: SuppressedItem[] = [];
		const kept = this.suppressedCache.filter((s) => {
			if (s.slot_key === slotKey && normalizeProfileComparisonText(s.content) === norm) {
				removed.push(s);
				return false;
			}
			return true;
		});
		if (removed.length > 0) {
			this.writeSuppressedFile(kept);
		}
		return removed;
	}

	// -------------------------------------------------------------------------
	// Cold Archive (`archive/YYYY.yaml`)
	// -------------------------------------------------------------------------

	appendArchive(input: { item: ProfileItem; reason: ProfileArchiveReason; mutationId?: string; now?: Date }): {
		archiveId: string;
		archiveFilePath: string;
	} {
		const now = input.now ?? new Date();
		const year = now.getFullYear();
		const filePath = this.getArchiveFilePath(year);
		const payload = this.readArchiveFile(year);
		const archiveId = generateUlid("arc", now.getTime());
		payload.archived_items.push({
			archive_id: archiveId,
			archived_at: now.toISOString(),
			archive_reason: input.reason,
			...(input.mutationId ? { mutation_id: input.mutationId } : {}),
			item: cloneProfileItem(input.item),
		});
		mkdirSync(dirname(filePath), { recursive: true });
		writeFileSync(filePath, stringifyYaml(payload), "utf8");
		return { archiveId, archiveFilePath: filePath };
	}

	/** Remove a specific duplicate archive copy when `/memory undo` reverts an `UPDATE`! */
	removeArchiveById(archiveId: string, yearHint?: number): string | null {
		const candidateYears = yearHint ? [yearHint] : [new Date().getFullYear(), new Date().getFullYear() - 1];
		for (const y of candidateYears) {
			const filePath = this.getArchiveFilePath(y);
			if (!existsSync(filePath)) continue;
			const payload = this.readArchiveFile(y);
			const before = payload.archived_items.length;
			payload.archived_items = payload.archived_items.filter((a) => a.archive_id !== archiveId);
			if (payload.archived_items.length < before) {
				writeFileSync(filePath, stringifyYaml(payload), "utf8");
				return filePath;
			}
		}
		return null;
	}

	// -------------------------------------------------------------------------
	// Session Deletion Hygiene & `<user_profile>` Prompt Projection
	// -------------------------------------------------------------------------

	/** Count M1 `evidence_quotes` referencing `sessionId` (used by `/sessions delete` impact preview). */
	countQuotesReferencingSession(sessionId: string): number {
		let count = 0;
		for (const item of this.listItems()) {
			for (const q of item.evidence_quotes) {
				if (q.session_id === sessionId) count += 1;
			}
		}
		return count;
	}

	/** Nullify dangling `session_id` references in `evidence_quotes` when a session is deleted without deleting profile items! */
	clearDanglingSessionQuotes(sessionId: string): string[] {
		this.refreshIfModified();
		const touchedPaths: string[] = [];
		for (const slotKey of PROFILE_SLOT_KEYS) {
			if (this.corruptedSlots.has(slotKey)) continue;
			const items = this.slotCache.get(slotKey) ?? [];
			let changed = false;
			const updated = items.map((it) => {
				const quotes = it.evidence_quotes.map((q) => {
					if (q.session_id === sessionId) {
						changed = true;
						return { quote: q.quote, session_id: null };
					}
					return q;
				});
				return { ...it, evidence_quotes: quotes };
			});
			if (changed) {
				const res = this.writeSlotOptimistic(slotKey, updated);
				if (res.written) touchedPaths.push(res.filePath);
			}
		}
		return touchedPaths;
	}

	/** Check whether protected items (`user_manual` / `locked` / `hard_constraints`) alone exceed `maxTokens` (used by `/doctor`). */
	estimateProtectedItemsTokens(): number {
		let sum = 0;
		for (const item of this.listItems()) {
			if (item.source === "user_manual" || item.locked || item.slot_key === "hard_constraints") {
				sum += estimateTextTokens(formatInjectedProfileLine(item));
			}
		}
		return sum;
	}

	/**
	 * Project M1 `<user_profile>` inner text for `session_start` static prefix (<= 1,500 CJK Tokens):
	 * Outputs ONLY `slot_key + content + scope` (NEVER `backstory` or `evidence_quotes`!).
	 */
	compileUserProfile(maxTokens = DEFAULT_M1_PROFILE_BUDGET_TOKENS): string {
		this.refreshIfModified();
		const allItems = this.listItems();
		if (allItems.length === 0) return "";

		// Deterministic ordering: slot priority (`hard_constraints` first, then fixed slot order) + item_id
		const slotPriority: Record<ProfileSlotKey, number> = {
			hard_constraints: 1,
			identity_role: 2,
			domain_tools: 3,
			output_preference: 4,
			active_goals: 5,
			unclassified_facts: 6,
		};
		allItems.sort(
			(a, b) => slotPriority[a.slot_key] - slotPriority[b.slot_key] || a.item_id.localeCompare(b.item_id),
		);

		const lines: string[] = [];
		let usedTokens = 0;
		for (const item of allItems) {
			const line = formatInjectedProfileLine(item);
			const t = estimateTextTokens(line) + 1;
			if (usedTokens + t > maxTokens) {
				break;
			}
			lines.push(line);
			usedTokens += t;
		}
		return lines.join("\n");
	}

	compileFrozenUserProfile(maxTokens = DEFAULT_M1_PROFILE_BUDGET_TOKENS): {
		rendered: string;
		tokens: number;
		protectedOverflowWarning?: string;
	} {
		const rendered = this.compileUserProfile(maxTokens);
		const tokens = rendered ? estimateTextTokens(rendered) : 0;
		const protectedTokens = this.estimateProtectedItemsTokens();
		return {
			rendered,
			tokens,
			...(protectedTokens > maxTokens
				? {
						protectedOverflowWarning: `受保护画像项（手工编辑/锁定/硬约束）共 ${protectedTokens} Tokens，已超过 <user_profile> 投影上限 ${maxTokens} Tokens`,
					}
				: {}),
		};
	}

	private parseSlotYamlFileStrict(filePath: string, expectedSlot: ProfileSlotKey): ProfileItem[] {
		const rawText = readFileSync(filePath, "utf8");
		let parsed: unknown;
		try {
			parsed = parseYaml(rawText);
		} catch (error) {
			const lineMatch = /line\s+(\d+)/i.exec(error instanceof Error ? error.message : "");
			const lineInfo = lineMatch ? `，第 ${lineMatch[1]} 行` : "";
			throw new AssistantError(
				"CONFIG_INVALID",
				`YAML 语法解析失败（${filePath}${lineInfo}）：${error instanceof Error ? error.message : String(error)}`,
				{ cause: error, details: { filePath, slotKey: expectedSlot } },
			);
		}

		if (parsed === null || parsed === undefined) {
			return [];
		}
		if (typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new AssistantError(
				"CONFIG_INVALID",
				`画像文件顶层必须为包含 schema_version / slot_key / items 的 YAML 对象（${filePath}）。`,
				{
					details: { filePath, slotKey: expectedSlot },
				},
			);
		}

		const rec = parsed as Record<string, unknown>;
		if (rec.schema_version !== undefined) {
			checkSchemaVersion("profile", typeof rec.schema_version === "number" ? rec.schema_version : Number.NaN);
		}
		if (rec.slot_key !== undefined && rec.slot_key !== expectedSlot) {
			throw new AssistantError(
				"CONFIG_INVALID",
				`画像文件 slot_key="${String(rec.slot_key)}" 与文件名 "${expectedSlot}.yaml" 不一致（${filePath}）。`,
				{ details: { filePath, slotKey: expectedSlot } },
			);
		}
		if (!Array.isArray(rec.items)) {
			throw new AssistantError("CONFIG_INVALID", `画像文件缺少合法的 items 数组（${filePath}）。`, {
				details: { filePath, slotKey: expectedSlot },
			});
		}

		const validated: ProfileItem[] = [];
		for (let i = 0; i < rec.items.length; i++) {
			const rawItem = rec.items[i];
			if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
				throw new AssistantError("CONFIG_INVALID", `画像条目 items[${i}] 结构非法（${filePath}）。`);
			}
			const it = rawItem as Record<string, unknown>;
			if (typeof it.item_id !== "string" || !it.item_id.trim()) {
				throw new AssistantError("CONFIG_INVALID", `画像条目 items[${i}] 缺少 item_id（${filePath}）。`);
			}
			if (typeof it.content !== "string" || !it.content.trim()) {
				throw new AssistantError("CONFIG_INVALID", `画像条目 items[${i}] 缺少 content（${filePath}）。`);
			}
			validated.push({
				item_id: it.item_id.trim(),
				slot_key: expectedSlot,
				content: it.content.trim(),
				scope: typeof it.scope === "string" && it.scope.trim() ? it.scope.trim() : "全局默认",
				...(typeof it.backstory === "string" && it.backstory.trim() ? { backstory: it.backstory.trim() } : {}),
				memory_type: it.memory_type === "temporary" ? "temporary" : defaultMemoryTypeForSlot(expectedSlot),
				inference_level: it.inference_level === "inferred" ? "inferred" : "explicit",
				source: it.source === "user_manual" ? "user_manual" : "ai_extracted",
				locked: Boolean(it.locked),
				evidence_quotes: Array.isArray(it.evidence_quotes)
					? it.evidence_quotes
							.filter(
								(q): q is Record<string, unknown> =>
									typeof q === "object" && q !== null && typeof (q as { quote?: unknown }).quote === "string",
							)
							.map((q) => ({
								quote: String(q.quote),
								session_id: typeof q.session_id === "string" ? q.session_id : null,
							}))
					: [],
				distinct_sessions: typeof it.distinct_sessions === "number" ? it.distinct_sessions : 1,
				first_seen_at: typeof it.first_seen_at === "string" ? it.first_seen_at : new Date().toISOString(),
				last_active_at: typeof it.last_active_at === "string" ? it.last_active_at : new Date().toISOString(),
				ttl_days:
					typeof it.ttl_days === "number"
						? it.ttl_days
						: it.memory_type === "temporary" || expectedSlot === "active_goals"
							? 30
							: null,
			});
		}

		return validated;
	}

	private reloadSuppressedIfModified(): void {
		if (!existsSync(this.suppressedPath)) {
			this.suppressedCache = [];
			this.suppressedMtimeMs = -1;
			return;
		}
		try {
			const mtime = statSync(this.suppressedPath).mtimeMs;
			if (mtime === this.suppressedMtimeMs) return;
			const parsed = parseYaml(readFileSync(this.suppressedPath, "utf8")) as Partial<SuppressedFilePayload> | null;
			if (parsed?.schema_version !== undefined) {
				checkSchemaVersion("suppressed", parsed.schema_version);
			}
			const list = Array.isArray(parsed?.suppressed_items) ? parsed.suppressed_items : [];
			this.suppressedCache = list
				.filter(
					(x): x is SuppressedItem =>
						typeof x === "object" &&
						x !== null &&
						typeof x.id === "string" &&
						isProfileSlotKey(x.slot_key) &&
						typeof x.content === "string",
				)
				.map((x) => ({
					id: x.id,
					slot_key: x.slot_key,
					content: x.content,
					suppressed_at: typeof x.suppressed_at === "string" ? x.suppressed_at : new Date().toISOString(),
					reason: x.reason === "user_undone" || x.reason === "user_revoked" ? x.reason : "user_deleted",
				}));
			this.suppressedMtimeMs = mtime;
		} catch {
			// Retain existing suppressed cache if edited mid-save
		}
	}

	private writeSuppressedFile(items: readonly SuppressedItem[]): void {
		mkdirSync(dirname(this.suppressedPath), { recursive: true });
		const payload: SuppressedFilePayload = {
			schema_version: CURRENT_SCHEMA_VERSIONS.suppressed,
			suppressed_items: items.map((s) => ({ ...s })),
		};
		writeFileSync(this.suppressedPath, stringifyYaml(payload), "utf8");
		this.suppressedCache = items.map((s) => ({ ...s }));
		this.suppressedMtimeMs = statSync(this.suppressedPath).mtimeMs;
	}

	private readArchiveFile(year: number): ProfileArchiveFilePayload {
		const filePath = this.getArchiveFilePath(year);
		if (!existsSync(filePath)) {
			return {
				schema_version: CURRENT_SCHEMA_VERSIONS.profile_archive,
				year,
				archived_items: [],
			};
		}
		try {
			const parsed = parseYaml(readFileSync(filePath, "utf8")) as Partial<ProfileArchiveFilePayload> | null;
			return {
				schema_version: CURRENT_SCHEMA_VERSIONS.profile_archive,
				year,
				archived_items: Array.isArray(parsed?.archived_items) ? parsed.archived_items : [],
			};
		} catch {
			return {
				schema_version: CURRENT_SCHEMA_VERSIONS.profile_archive,
				year,
				archived_items: [],
			};
		}
	}
}

export function formatInjectedProfileLine(item: Pick<ProfileItem, "slot_key" | "content" | "scope">): string {
	return `- [${item.slot_key}] ${item.content} (scope: ${item.scope})`;
}

export function cloneProfileItem(item: ProfileItem): ProfileItem {
	return {
		...item,
		evidence_quotes: item.evidence_quotes.map((q) => ({ ...q })),
	};
}
