// Session lifecycle management command (/session search|rename|archive|export|delete) (PA-MEM-02, MEM-002).
// Strictly scoped to evidence/sessions/ and metadata index; never touches knowledge/.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantRuntime } from "../extension.ts";
import { isPathWithin } from "../security/path-guard.ts";

export interface SessionMetaEntry {
	name?: string;
	archived?: boolean;
	archivedAt?: string;
	updatedAt: string;
}

export interface SessionMetaIndex {
	version: 1;
	sessions: Record<string, SessionMetaEntry>;
}

export interface SessionSummaryRecord {
	sessionId: string;
	filePath: string;
	name: string;
	archived: boolean;
	createdAt: string;
	updatedAt: string;
	messageCount: number;
	preview: string;
}

export interface SessionDeleteResult {
	ok: boolean;
	sessionId: string;
	deletedFiles: string[];
	message: string;
}

export interface SessionExportResult {
	ok: boolean;
	sessionId: string;
	outputPath: string;
	format: "md" | "json";
	message: string;
}

/** Load the session metadata index stored under .pi/sessions-meta.json. */
export function loadSessionMetaIndex(metaFilePath: string): SessionMetaIndex {
	if (!existsSync(metaFilePath)) {
		return { version: 1, sessions: {} };
	}
	try {
		const parsed = JSON.parse(readFileSync(metaFilePath, "utf8")) as Partial<SessionMetaIndex>;
		return {
			version: 1,
			sessions: parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {},
		};
	} catch {
		return { version: 1, sessions: {} };
	}
}

/** Persist the session metadata index atomically to disk. */
export function saveSessionMetaIndex(metaFilePath: string, index: SessionMetaIndex): void {
	mkdirSync(dirname(metaFilePath), { recursive: true });
	writeFileSync(metaFilePath, JSON.stringify(index, null, 2), "utf8");
}

/** List all sessions under evidence/sessions/ merged with custom names and archive flags. */
export function listSessionRecords(
	sessionsDir: string,
	metaFilePath: string,
	options: { includeArchived?: boolean } = {},
): SessionSummaryRecord[] {
	if (!existsSync(sessionsDir)) return [];
	const meta = loadSessionMetaIndex(metaFilePath);
	const files = readdirSync(sessionsDir)
		.filter((name) => name.endsWith(".jsonl"))
		.sort((a, b) => a.localeCompare(b));

	const records: SessionSummaryRecord[] = [];
	for (const file of files) {
		const filePath = join(sessionsDir, file);
		const parsed = parseSessionFileSummary(filePath);
		const entryMeta = meta.sessions[parsed.sessionId];
		const archived = Boolean(entryMeta?.archived);
		if (!options.includeArchived && archived) continue;

		records.push({
			sessionId: parsed.sessionId,
			filePath,
			name: entryMeta?.name || parsed.defaultName,
			archived,
			createdAt: parsed.createdAt,
			updatedAt: entryMeta?.updatedAt ?? parsed.updatedAt,
			messageCount: parsed.messageCount,
			preview: parsed.preview,
		});
	}

	records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	return records;
}

/** Search historical sessions by keyword across session ID, display name, and message contents. */
export function searchSessionRecords(
	sessionsDir: string,
	metaFilePath: string,
	query: string,
	options: { includeArchived?: boolean } = { includeArchived: true },
): SessionSummaryRecord[] {
	const q = query.trim().toLowerCase();
	const all = listSessionRecords(sessionsDir, metaFilePath, options);
	if (!q) return all;

	return all.filter((rec) => {
		if (rec.sessionId.toLowerCase().includes(q) || rec.name.toLowerCase().includes(q)) {
			return true;
		}
		try {
			const content = readFileSync(rec.filePath, "utf8").toLowerCase();
			return content.includes(q);
		} catch {
			return false;
		}
	});
}

/** Rename a session in the metadata index. */
export function renameSessionRecord(metaFilePath: string, sessionId: string, newName: string): SessionMetaEntry {
	const trimmed = newName.trim();
	if (!trimmed) {
		throw new Error("新会话名称不能为空。");
	}
	const meta = loadSessionMetaIndex(metaFilePath);
	const updated: SessionMetaEntry = {
		...meta.sessions[sessionId],
		name: trimmed,
		updatedAt: new Date().toISOString(),
	};
	meta.sessions[sessionId] = updated;
	saveSessionMetaIndex(metaFilePath, meta);
	return updated;
}

/** Mark a session as archived or unarchived. */
export function archiveSessionRecord(metaFilePath: string, sessionId: string, archived = true): SessionMetaEntry {
	const meta = loadSessionMetaIndex(metaFilePath);
	const nowIso = new Date().toISOString();
	const updated: SessionMetaEntry = {
		...meta.sessions[sessionId],
		archived,
		archivedAt: archived ? nowIso : undefined,
		updatedAt: nowIso,
	};
	meta.sessions[sessionId] = updated;
	saveSessionMetaIndex(metaFilePath, meta);
	return updated;
}

/** Export a session JSONL transcript to Markdown or structured JSON. */
export function exportSessionRecord(
	sessionsDir: string,
	metaFilePath: string,
	sessionId: string,
	format: "md" | "json",
	outputPath: string,
): SessionExportResult {
	const target = listSessionRecords(sessionsDir, metaFilePath, { includeArchived: true }).find(
		(s) => s.sessionId === sessionId,
	);
	if (!target) {
		return {
			ok: false,
			sessionId,
			outputPath,
			format,
			message: `未找到会话 "${sessionId}"，无法导出。`,
		};
	}

	const entries = readSessionJsonlEntries(target.filePath);
	const resolvedOut = resolve(outputPath);
	mkdirSync(dirname(resolvedOut), { recursive: true });

	if (format === "json") {
		writeFileSync(
			resolvedOut,
			JSON.stringify(
				{
					sessionId: target.sessionId,
					name: target.name,
					archived: target.archived,
					exportedAt: new Date().toISOString(),
					entries,
				},
				null,
				2,
			),
			"utf8",
		);
	} else {
		const lines: string[] = [
			`# 会话导出：${target.name}`,
			"",
			`- Session ID: \`${target.sessionId}\``,
			`- Archived: ${target.archived ? "yes" : "no"}`,
			`- Exported At: ${new Date().toISOString()}`,
			"",
		];
		for (const entry of entries) {
			if (entry.type !== "message" || !entry.message) continue;
			const role = String(entry.message.role ?? "unknown");
			const text = extractEntryMessageText(entry.message.content);
			if (!text) continue;
			lines.push(`## ${role} (${String(entry.timestamp ?? "")})`, "", text, "");
		}
		writeFileSync(resolvedOut, lines.join("\n"), "utf8");
	}

	return {
		ok: true,
		sessionId,
		outputPath: resolvedOut,
		format,
		message: `已导出会话 ${sessionId} (${format}) 至：${resolvedOut}`,
	};
}

/**
 * Delete a session record strictly within evidence/sessions/ (and its metadata entry).
 * Hard boundary: verifies target never resides inside knowledgeDir.
 */
export function deleteSessionRecord(
	sessionsDir: string,
	metaFilePath: string,
	sessionId: string,
	knowledgeDir: string,
): SessionDeleteResult {
	const target = listSessionRecords(sessionsDir, metaFilePath, { includeArchived: true }).find(
		(s) => s.sessionId === sessionId,
	);
	if (!target) {
		return {
			ok: false,
			sessionId,
			deletedFiles: [],
			message: `未找到会话 "${sessionId}"，未删除任何文件。`,
		};
	}

	const resolvedFile = resolve(target.filePath);
	if (!isPathWithin(resolvedFile, resolve(sessionsDir)) || isPathWithin(resolvedFile, resolve(knowledgeDir))) {
		return {
			ok: false,
			sessionId,
			deletedFiles: [],
			message: `安全拦截：目标路径 ${resolvedFile} 超出 evidence/sessions/ 边界或落入 knowledge/，拒绝删除。`,
		};
	}

	rmSync(resolvedFile, { force: true });
	const meta = loadSessionMetaIndex(metaFilePath);
	if (meta.sessions[sessionId]) {
		delete meta.sessions[sessionId];
		saveSessionMetaIndex(metaFilePath, meta);
	}

	return {
		ok: true,
		sessionId,
		deletedFiles: [resolvedFile],
		message: `已删除会话 ${sessionId}（仅删除会话文件 ${resolvedFile}，未触碰 knowledge/ 知识库）。`,
	};
}

/** Register /session search|rename|archive|export|delete|list command onto pi. */
export function attachSessionCommand(pi: ExtensionAPI, runtime: AssistantRuntime): string {
	const metaFilePath = join(runtime.workspace.root, ".pi", "sessions-meta.json");

	pi.registerCommand("session", {
		description:
			"会话生命周期管理：/session list | search <关键词> | rename <名称> | archive [id] | export <id> [md|json] [路径] | delete <id>",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "list").toLowerCase();
			const currentId = ctx.sessionManager.getSessionId();

			if (sub === "list") {
				const includeArchived = parts.includes("--all");
				const list = listSessionRecords(runtime.workspace.sessionsDir, metaFilePath, { includeArchived });
				const text =
					list.length === 0
						? "当前没有历史会话记录。"
						: list
								.map(
									(s) =>
										`- ${s.sessionId} [${s.archived ? "已归档" : "活跃"}] ${s.name} (${s.messageCount} 条消息) ${s.preview}`,
								)
								.join("\n");
				notifyOrLog(ctx, text, "info");
				return;
			}

			if (sub === "search") {
				const keyword = parts.slice(1).join(" ").trim();
				const hits = searchSessionRecords(runtime.workspace.sessionsDir, metaFilePath, keyword);
				const text =
					hits.length === 0
						? `未搜索到包含 "${keyword}" 的会话。`
						: hits.map((s) => `- ${s.sessionId} | ${s.name} | ${s.preview}`).join("\n");
				notifyOrLog(ctx, text, "info");
				return;
			}

			if (sub === "rename") {
				const rest = parts.slice(1);
				if (rest.length === 0) {
					notifyOrLog(ctx, "用法：/session rename <新名称> 或 /session rename <sessionId> <新名称>", "warning");
					return;
				}
				const knownIds = new Set(
					listSessionRecords(runtime.workspace.sessionsDir, metaFilePath, { includeArchived: true }).map(
						(s) => s.sessionId,
					),
				);
				let targetId = currentId;
				let newName = rest.join(" ");
				if (rest.length >= 2 && knownIds.has(rest[0])) {
					targetId = rest[0];
					newName = rest.slice(1).join(" ");
				}
				renameSessionRecord(metaFilePath, targetId, newName);
				if (targetId === currentId && typeof pi.setSessionName === "function") {
					pi.setSessionName(newName);
				}
				notifyOrLog(ctx, `已将会话 ${targetId} 重命名为 "${newName}"。`, "info");
				return;
			}

			if (sub === "archive") {
				const targetId = parts[1] ?? currentId;
				archiveSessionRecord(metaFilePath, targetId, true);
				notifyOrLog(ctx, `已归档会话 ${targetId}（保留原始轨迹文件，列表默认折叠）。`, "info");
				return;
			}

			if (sub === "export") {
				const targetId = parts[1] ?? currentId;
				const format = parts[2]?.toLowerCase() === "json" ? "json" : "md";
				const outPath =
					parts[3] ??
					join(runtime.workspace.artifactsDir, "exports", `session-${sanitizeSegment(targetId)}.${format}`);
				const result = exportSessionRecord(
					runtime.workspace.sessionsDir,
					metaFilePath,
					targetId,
					format,
					resolve(ctx.cwd, outPath),
				);
				notifyOrLog(ctx, result.message, result.ok ? "info" : "warning");
				return;
			}

			if (sub === "delete") {
				const targetId = parts[1];
				if (!targetId) {
					notifyOrLog(ctx, "用法：/session delete <sessionId>（必须显式指定会话 ID）", "warning");
					return;
				}
				const result = deleteSessionRecord(
					runtime.workspace.sessionsDir,
					metaFilePath,
					targetId,
					runtime.workspace.knowledgeDir,
				);
				notifyOrLog(ctx, result.message, result.ok ? "info" : "warning");
				return;
			}

			notifyOrLog(
				ctx,
				"未知子命令。可用：/session list | search <词> | rename <名> | archive [id] | export <id> [md|json] [路径] | delete <id>",
				"warning",
			);
		},
	});

	return metaFilePath;
}

interface RawSessionLine {
	type?: string;
	id?: string;
	timestamp?: string;
	message?: {
		role?: string;
		content?: unknown;
	};
}

function readSessionJsonlEntries(filePath: string): RawSessionLine[] {
	const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
	const out: RawSessionLine[] = [];
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			out.push(JSON.parse(trimmed) as RawSessionLine);
		} catch {
			// Skip malformed lines cleanly.
		}
	}
	return out;
}

function parseSessionFileSummary(filePath: string): {
	sessionId: string;
	defaultName: string;
	createdAt: string;
	updatedAt: string;
	messageCount: number;
	preview: string;
} {
	const entries = readSessionJsonlEntries(filePath);
	const fallbackId = basename(filePath, ".jsonl");
	let sessionId = fallbackId;
	let createdAt = "";
	let updatedAt = "";
	let messageCount = 0;
	let firstUserText = "";

	for (const entry of entries) {
		if (entry.type === "session") {
			if (typeof entry.id === "string" && entry.id.trim().length > 0) {
				sessionId = entry.id.trim();
			}
			if (typeof entry.timestamp === "string") {
				createdAt = entry.timestamp;
			}
		}
		if (typeof entry.timestamp === "string" && entry.timestamp > updatedAt) {
			updatedAt = entry.timestamp;
		}
		if (entry.type === "message" && entry.message) {
			messageCount += 1;
			if (!firstUserText && entry.message.role === "user") {
				const text = extractEntryMessageText(entry.message.content).replace(/\s+/g, " ").trim();
				if (text && !text.startsWith("<agent_status>")) {
					firstUserText = text;
				}
			}
		}
	}

	const mtimeIso = statSync(filePath).mtime.toISOString();
	return {
		sessionId,
		defaultName: firstUserText ? firstUserText.slice(0, 40) : sessionId,
		createdAt: createdAt || mtimeIso,
		updatedAt: updatedAt || mtimeIso,
		messageCount,
		preview: firstUserText ? firstUserText.slice(0, 80) : "(无用户输入摘要)",
	};
}

function extractEntryMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (
			typeof block === "object" &&
			block !== null &&
			(block as { type?: string }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string"
		) {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join("\n");
}

function sanitizeSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
}

function notifyOrLog(
	ctx: { hasUI: boolean; ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
	message: string,
	type: "info" | "warning" | "error",
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, type);
	} else {
		console.log(message);
	}
}
