// M2 Episode Memory Append-Only Event Stream (`knowledge/memory/events/YYYY-MM.jsonl`)
// with strict current-month tail append and filename + physical-line deterministic replay order (PA-MEM-07).

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AssistantError } from "../errors.ts";
import { generateUlid } from "../runtime/ulid.ts";
import { appendJsonlWithProperLockSync } from "../runtime/writer-lock.ts";

export type EpisodeEventOp = "ADD" | "UPDATE" | "SUPERSEDE" | "DELETE";
export type EpisodeConfidence = "verified" | "inferred" | "tentative";

export interface EpisodeRawPointer {
	session_id: string;
	start_entry_id: string;
	end_entry_id: string;
}

export interface EpisodeAddEvent {
	id: string;
	op: "ADD";
	target_id: null;
	session_id: string;
	timestamp: string;
	expires_at: string | null;
	topic: string;
	entities: string[];
	project_key: string | null;
	project_label: string | null;
	confidence: EpisodeConfidence;
	context_prefix: string;
	summary: string;
	decisions: string[];
	open_loops: string[];
	artifacts: string[];
	raw_pointers: EpisodeRawPointer[];
}

export interface EpisodeUpdateEvent {
	id: string;
	op: "UPDATE";
	/** Always points to the root card ID (initial ADD or SUPERSEDE `id`). */
	target_id: string;
	session_id: string;
	timestamp: string;
	// State snapshot fields: `undefined` (omitted) = keep existing; explicit `[]` or `null` = clear!
	topic?: string;
	summary?: string;
	decisions?: string[];
	open_loops?: string[];
	confidence?: EpisodeConfidence;
	expires_at?: string | null;
	context_prefix?: string;
	// Trace fields: deduplicated append!
	entities?: string[];
	artifacts?: string[];
	raw_pointers?: EpisodeRawPointer[];
}

export interface EpisodeSupersedeEvent {
	/** Becomes the new active root card ID! */
	id: string;
	op: "SUPERSEDE";
	/** Root ID of the old card being superseded in the same atomic transaction. */
	target_id: string;
	session_id: string;
	timestamp: string;
	expires_at: string | null;
	topic: string;
	entities: string[];
	project_key: string | null;
	project_label: string | null;
	confidence: EpisodeConfidence;
	context_prefix: string;
	summary: string;
	decisions: string[];
	open_loops: string[];
	artifacts: string[];
	raw_pointers: EpisodeRawPointer[];
}

export interface EpisodeDeleteEvent {
	id: string;
	op: "DELETE";
	/** Root ID of the active card being tombstoned (e.g. via `/memory forget <evt_id>`). */
	target_id: string;
	timestamp: string;
	reason?: string;
}

export type EpisodeMemoryEvent = EpisodeAddEvent | EpisodeUpdateEvent | EpisodeSupersedeEvent | EpisodeDeleteEvent;

export interface OrderedEpisodeEventEnvelope {
	fileName: string;
	lineNumber: number;
	event: EpisodeMemoryEvent;
}

const MONTH_FILE_REGEX = /^\d{4}-\d{2}\.jsonl$/;

/** Build deterministic context prefix `[YYYY-MM-DD 会话: <topic> | 实体: ...]` for M2 embedding & display. */
export function buildEpisodeContextPrefix(dateIso: string, topic: string, entities: readonly string[]): string {
	const ymd = dateIso.slice(0, 10);
	const entPart = entities.length > 0 ? ` | 实体: ${entities.slice(0, 5).join(", ")}` : "";
	return `[${ymd} 会话: ${topic.trim()}${entPart}]`;
}

/** Format `YYYY-MM` partition filename from a Date (always appends ONLY to current calendar month!). */
export function formatEventMonthFileName(now = new Date()): string {
	const y = now.getFullYear();
	const m = String(now.getMonth() + 1).padStart(2, "0");
	return `${y}-${m}.jsonl`;
}

/** Trust-boundary validator for parsed JSONL episode events. */
export function parseAndValidateEpisodeEvent(raw: unknown, sourceLabel = "events"): EpisodeMemoryEvent {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new AssistantError("CONFIG_INVALID", `M2 事件不是合法的 JSON 对象（${sourceLabel}）。`);
	}
	const rec = raw as Record<string, unknown>;
	const id = typeof rec.id === "string" ? rec.id.trim() : "";
	const op = rec.op;
	const timestamp = typeof rec.timestamp === "string" ? rec.timestamp.trim() : "";
	if (!id || !timestamp) {
		throw new AssistantError("CONFIG_INVALID", `M2 事件缺少必填 id 或 timestamp（${sourceLabel}）。`);
	}

	if (op === "DELETE") {
		const targetId = typeof rec.target_id === "string" ? rec.target_id.trim() : "";
		if (!targetId) {
			throw new AssistantError("CONFIG_INVALID", `M2 DELETE 事件缺少 target_id（${sourceLabel}）。`);
		}
		return {
			id,
			op: "DELETE",
			target_id: targetId,
			timestamp,
			...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
		};
	}

	if (op === "UPDATE") {
		const targetId = typeof rec.target_id === "string" ? rec.target_id.trim() : "";
		const sessionId = typeof rec.session_id === "string" ? rec.session_id.trim() : "unknown";
		if (!targetId) {
			throw new AssistantError("CONFIG_INVALID", `M2 UPDATE 事件缺少 target_id（${sourceLabel}）。`);
		}
		const evt: EpisodeUpdateEvent = {
			id,
			op: "UPDATE",
			target_id: targetId,
			session_id: sessionId,
			timestamp,
		};
		if (Object.hasOwn(rec, "topic") && typeof rec.topic === "string") evt.topic = rec.topic.trim();
		if (Object.hasOwn(rec, "summary") && typeof rec.summary === "string") evt.summary = rec.summary.trim();
		if (Object.hasOwn(rec, "context_prefix") && typeof rec.context_prefix === "string") {
			evt.context_prefix = rec.context_prefix.trim();
		}
		if (Object.hasOwn(rec, "confidence") && isConfidence(rec.confidence)) evt.confidence = rec.confidence;
		if (Object.hasOwn(rec, "expires_at")) {
			evt.expires_at = typeof rec.expires_at === "string" ? rec.expires_at : null;
		}
		if (Object.hasOwn(rec, "decisions") && Array.isArray(rec.decisions)) {
			evt.decisions = toStringArray(rec.decisions);
		}
		if (Object.hasOwn(rec, "open_loops") && Array.isArray(rec.open_loops)) {
			evt.open_loops = toStringArray(rec.open_loops);
		}
		if (Object.hasOwn(rec, "entities") && Array.isArray(rec.entities)) {
			evt.entities = toStringArray(rec.entities);
		}
		if (Object.hasOwn(rec, "artifacts") && Array.isArray(rec.artifacts)) {
			evt.artifacts = toStringArray(rec.artifacts);
		}
		if (Object.hasOwn(rec, "raw_pointers") && Array.isArray(rec.raw_pointers)) {
			evt.raw_pointers = parseRawPointers(rec.raw_pointers);
		}
		return evt;
	}

	if (op === "ADD" || op === "SUPERSEDE") {
		const topic = typeof rec.topic === "string" ? rec.topic.trim() : "";
		const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
		if (!topic || !summary) {
			throw new AssistantError("CONFIG_INVALID", `M2 ${op} 事件缺少 topic 或 summary（${sourceLabel}）。`);
		}
		const entities = toStringArray(rec.entities);
		const common = {
			id,
			session_id: typeof rec.session_id === "string" ? rec.session_id.trim() : "unknown",
			timestamp,
			expires_at: typeof rec.expires_at === "string" ? rec.expires_at : null,
			topic,
			entities,
			project_key: typeof rec.project_key === "string" ? rec.project_key : null,
			project_label: typeof rec.project_label === "string" ? rec.project_label : null,
			confidence: isConfidence(rec.confidence) ? rec.confidence : ("verified" as const),
			context_prefix:
				typeof rec.context_prefix === "string" && rec.context_prefix.trim()
					? rec.context_prefix.trim()
					: buildEpisodeContextPrefix(timestamp, topic, entities),
			summary,
			decisions: toStringArray(rec.decisions),
			open_loops: toStringArray(rec.open_loops),
			artifacts: toStringArray(rec.artifacts),
			raw_pointers: parseRawPointers(rec.raw_pointers),
		};

		if (op === "ADD") {
			return { ...common, op: "ADD", target_id: null };
		}
		const targetId = typeof rec.target_id === "string" ? rec.target_id.trim() : "";
		if (!targetId) {
			throw new AssistantError(
				"CONFIG_INVALID",
				`M2 SUPERSEDE 事件缺少被取代旧卡根 ID target_id（${sourceLabel}）。`,
			);
		}
		return { ...common, op: "SUPERSEDE", target_id: targetId };
	}

	throw new AssistantError("CONFIG_INVALID", `未知的 M2 事件操作类型 op="${String(op)}"（${sourceLabel}）。`);
}

/**
 * M2 Append-Only Event Stream Store (`knowledge/memory/events/YYYY-MM.jsonl`):
 * - Strictly appends ONLY to the tail of the current calendar month file (`now` month), NEVER rewriting past month files!
 * - Loads events strictly sorted by `YYYY-MM.jsonl` filename ascending + physical line number ascending (immune to clock rollback).
 */
export class EventStore {
	private readonly eventsDir: string;

	constructor(eventsDir: string) {
		this.eventsDir = eventsDir;
	}

	getEventsDir(): string {
		return this.eventsDir;
	}

	/** Generate a monotonic ULID event ID (`evt-01J...`). */
	nextEventId(now = new Date()): string {
		return generateUlid("evt", now.getTime());
	}

	/**
	 * Append a validated M2 event ONLY to the tail of the current month file (`YYYY-MM.jsonl`).
	 * Returns the written file path for path-scoped Git commit.
	 */
	appendEvent(
		event: EpisodeMemoryEvent,
		now = new Date(),
	): { filePath: string; fileName: string; event: EpisodeMemoryEvent } {
		const validated = parseAndValidateEpisodeEvent(event);
		mkdirSync(this.eventsDir, { recursive: true });
		const fileName = formatEventMonthFileName(now);
		const filePath = join(this.eventsDir, fileName);
		appendJsonlWithProperLockSync(filePath, validated);
		return { filePath, fileName, event: validated };
	}

	/** Append a minimal `DELETE` tombstone event (used by `/memory forget <evt_id>`). */
	appendDeleteTombstone(
		targetRootId: string,
		reason = "user_forget",
		now = new Date(),
	): {
		filePath: string;
		event: EpisodeDeleteEvent;
	} {
		const evt: EpisodeDeleteEvent = {
			id: this.nextEventId(now),
			op: "DELETE",
			target_id: targetRootId.trim(),
			timestamp: now.toISOString(),
			reason,
		};
		const res = this.appendEvent(evt, now);
		return { filePath: res.filePath, event: evt };
	}

	/**
	 * Load all events across `knowledge/memory/events/YYYY-MM.jsonl` strictly ordered by:
	 * 1. `YYYY-MM.jsonl` filename ascending
	 * 2. Physical 1-based line number ascending within each file.
	 */
	loadOrderedEvents(): OrderedEpisodeEventEnvelope[] {
		if (!existsSync(this.eventsDir)) return [];
		const files = readdirSync(this.eventsDir)
			.filter((name) => MONTH_FILE_REGEX.test(name))
			.sort((a, b) => a.localeCompare(b));

		const ordered: OrderedEpisodeEventEnvelope[] = [];
		for (const fileName of files) {
			const fullPath = join(this.eventsDir, fileName);
			const content = readFileSync(fullPath, "utf8");
			const lines = content.split(/\r?\n/);
			for (let idx = 0; idx < lines.length; idx++) {
				const line = lines[idx]?.trim();
				if (!line || line.startsWith("#")) continue;
				const parsed = JSON.parse(line) as unknown;
				const event = parseAndValidateEpisodeEvent(parsed, `${fileName}:${idx + 1}`);
				ordered.push({
					fileName,
					lineNumber: idx + 1,
					event,
				});
			}
		}
		return ordered;
	}
}

function isConfidence(val: unknown): val is EpisodeConfidence {
	return val === "verified" || val === "inferred" || val === "tentative";
}

function toStringArray(val: unknown): string[] {
	if (!Array.isArray(val)) return [];
	return val.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((s) => s.trim());
}

function parseRawPointers(val: unknown): EpisodeRawPointer[] {
	if (!Array.isArray(val)) return [];
	const out: EpisodeRawPointer[] = [];
	for (const item of val) {
		if (typeof item !== "object" || item === null) continue;
		const r = item as Record<string, unknown>;
		if (
			typeof r.session_id === "string" &&
			typeof r.start_entry_id === "string" &&
			typeof r.end_entry_id === "string"
		) {
			out.push({
				session_id: r.session_id.trim(),
				start_entry_id: r.start_entry_id.trim(),
				end_entry_id: r.end_entry_id.trim(),
			});
		}
	}
	return out;
}
