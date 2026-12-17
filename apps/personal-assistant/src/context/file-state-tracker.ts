// Branch-persisted FileStateTracker (`{ mtimeMs, size, lastSeenSha256 }`, >20MB fast-stat degradation),
// two-tier drift detection, and `FILE_STALE_READ` blind-overwrite interception (PA-CTX-04).

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { AssistantError } from "../errors.ts";
import { isSubpathOrEqual, normalizeWindowsPath } from "../runtime/path-utils.ts";
import type { WorkspacePaths } from "../workspace.ts";

export const FILE_STATE_CUSTOM_TYPE = "file_state";
export const LARGE_FILE_BACKUP_AND_HASH_LIMIT_BYTES = 20 * 1024 * 1024; // 20 MB

export interface TrackedFileFingerprint {
	mtimeMs: number;
	size: number;
	/** Null when file > 20MB (degrades to mtimeMs + size fast check). */
	lastSeenSha256: string | null;
	op: "read" | "write" | "edit";
}

export type StaleReadCheckResult =
	| { kind: "ok"; normalizedPath: string; isNewFile: boolean; sizeBytes: number }
	| { kind: "missing"; code: "IO_ERROR"; normalizedPath: string; message: string }
	| { kind: "stale"; code: "FILE_STALE_READ"; normalizedPath: string; message: string };

/** Compute SHA-256 of a file on disk if <= 20MB; returns null for files > 20MB. */
export function computeFileFingerprint(absPath: string): {
	mtimeMs: number;
	size: number;
	sha256: string | null;
} {
	const st = statSync(absPath);
	const size = st.size;
	const mtimeMs = Math.round(st.mtimeMs);
	if (size > LARGE_FILE_BACKUP_AND_HASH_LIMIT_BYTES) {
		return { mtimeMs, size, sha256: null };
	}
	const hash = createHash("sha256").update(readFileSync(absPath)).digest("hex");
	return { mtimeMs, size, sha256: hash };
}

/**
 * Branch-isolated file state tracker preventing blind overwrites (`FILE_STALE_READ`)
 * and surfacing external/cross-branch/undo file drifts in `<agent_status>` (Section 2.1).
 */
export class FileStateTracker {
	private files = new Map<string, TrackedFileFingerprint>();
	private previouslyReportedDrifts = new Set<string>();
	private pendingBashDrifts = new Set<string>();

	reset(): void {
		this.files.clear();
		this.previouslyReportedDrifts.clear();
		this.pendingBashDrifts.clear();
	}

	getSnapshotRecord(): Record<string, TrackedFileFingerprint> {
		const out: Record<string, TrackedFileFingerprint> = {};
		for (const [k, v] of this.files.entries()) {
			out[k] = { ...v };
		}
		return out;
	}

	getTracked(targetPath: string, baseDir?: string): TrackedFileFingerprint | undefined {
		const norm = normalizeWindowsPath(targetPath, baseDir);
		const rec = this.files.get(norm);
		return rec ? { ...rec } : undefined;
	}

	/** Record file fingerprint on `read`, `write`, or `edit` (even partial `read(offset, limit)` records full file fingerprint). */
	recordFileAccess(targetPath: string, op: "read" | "write" | "edit", baseDir?: string): TrackedFileFingerprint | undefined {
		const norm = normalizeWindowsPath(targetPath, baseDir);
		if (!existsSync(norm)) {
			return undefined;
		}
		try {
			const fp = computeFileFingerprint(norm);
			const entry: TrackedFileFingerprint = {
				mtimeMs: fp.mtimeMs,
				size: fp.size,
				lastSeenSha256: fp.sha256,
				op,
			};
			this.files.set(norm, entry);
			this.previouslyReportedDrifts.delete(norm);
			this.pendingBashDrifts.delete(norm);
			return { ...entry };
		} catch {
			return undefined;
		}
	}

	/** Replay `file_state` custom entries along the active session branch (`getBranch()`). */
	replayFromBranch(branchEntries: readonly SessionEntry[]): void {
		this.files.clear();
		this.previouslyReportedDrifts.clear();
		this.pendingBashDrifts.clear();

		for (const entry of branchEntries) {
			if (entry.type === "custom" && entry.customType === FILE_STATE_CUSTOM_TYPE) {
				const data = entry.data as { files?: Record<string, TrackedFileFingerprint> } | undefined;
				if (data?.files && typeof data.files === "object") {
					this.files.clear();
					for (const [normPath, rec] of Object.entries(data.files)) {
						if (
							rec &&
							typeof rec.mtimeMs === "number" &&
							typeof rec.size === "number"
						) {
							this.files.set(normPath, {
								mtimeMs: rec.mtimeMs,
								size: rec.size,
								lastSeenSha256: typeof rec.lastSeenSha256 === "string" ? rec.lastSeenSha256 : null,
								op: rec.op === "edit" || rec.op === "write" ? rec.op : "read",
							});
						}
					}
				}
			}
		}
	}

	/**
	 * Two-tier fast drift check (comparing `mtimeMs + size` first, then `sha256` only when changed):
	 * Returns ONLY newly drifted files relative to the previous report so `<agent_status>` stays concise!
	 */
	detectNewlyDriftedFiles(options: { markAsBashChanged?: boolean } = {}): string[] {
		const currentDrifts = new Set<string>();

		for (const [normPath, tracked] of this.files.entries()) {
			if (!existsSync(normPath)) {
				currentDrifts.add(`${normPath} (已删除)`);
				continue;
			}
			try {
				const st = statSync(normPath);
				const mtimeMs = Math.round(st.mtimeMs);
				if (mtimeMs === tracked.mtimeMs && st.size === tracked.size) {
					continue;
				}
				// Level 2 check: recompute sha256 when <= 20MB
				if (tracked.lastSeenSha256 !== null && st.size <= LARGE_FILE_BACKUP_AND_HASH_LIMIT_BYTES) {
					const actualSha = createHash("sha256").update(readFileSync(normPath)).digest("hex");
					if (actualSha === tracked.lastSeenSha256) {
						// Content identical (touch-only mtime update): refresh cached mtime
						tracked.mtimeMs = mtimeMs;
						continue;
					}
				}
				const label = options.markAsBashChanged ? `${normPath} (命令已修改，编辑前须重读)` : normPath;
				currentDrifts.add(label);
				if (options.markAsBashChanged) {
					this.pendingBashDrifts.add(label);
				}
			} catch {
				// Ignore transient stat errors
			}
		}

		for (const b of this.pendingBashDrifts) {
			currentDrifts.add(b);
		}

		const newlyDrifted: string[] = [];
		for (const item of currentDrifts) {
			if (!this.previouslyReportedDrifts.has(item)) {
				newlyDrifted.push(item);
			}
		}

		this.previouslyReportedDrifts = currentDrifts;
		return newlyDrifted;
	}

	/**
	 * Hard Stale-Read Guard for `edit` and overwriting existing files via `write` (Section 2.1):
	 * - `edit` on missing file -> `IO_ERROR`
	 * - `write` creating a brand-new file -> `ok` (`isNewFile: true`)
	 * - Existing file never `read` in current branch -> `FILE_STALE_READ`
	 * - Existing file whose disk `sha256` (or `mtimeMs + size` for >20MB) drifted from `FileStateTracker` -> `FILE_STALE_READ`
	 */
	validateBeforeModify(targetPath: string, toolKind: "edit" | "write", baseDir?: string): StaleReadCheckResult {
		const norm = normalizeWindowsPath(targetPath, baseDir);
		if (!existsSync(norm)) {
			if (toolKind === "edit") {
				return {
					kind: "missing",
					code: "IO_ERROR",
					normalizedPath: norm,
					message: `IO_ERROR：目标文件不存在或已被外部删除（${norm}）。`,
				};
			}
			return { kind: "ok", normalizedPath: norm, isNewFile: true, sizeBytes: 0 };
		}

		const st = statSync(norm);
		const tracked = this.files.get(norm);
		if (!tracked) {
			return {
				kind: "stale",
				code: "FILE_STALE_READ",
				normalizedPath: norm,
				message: `FILE_STALE_READ：禁止盲目修改未在当前会话分支读取过的已存在文件（${norm}）。请先调用 read 读取最新内容后再修改。`,
			};
		}

		const currentMtime = Math.round(st.mtimeMs);
		if (currentMtime === tracked.mtimeMs && st.size === tracked.size) {
			return { kind: "ok", normalizedPath: norm, isNewFile: false, sizeBytes: st.size };
		}

		if (tracked.lastSeenSha256 !== null && st.size <= LARGE_FILE_BACKUP_AND_HASH_LIMIT_BYTES) {
			const actualSha = createHash("sha256").update(readFileSync(norm)).digest("hex");
			if (actualSha === tracked.lastSeenSha256) {
				tracked.mtimeMs = currentMtime;
				return { kind: "ok", normalizedPath: norm, isNewFile: false, sizeBytes: st.size };
			}
		}

		return {
			kind: "stale",
			code: "FILE_STALE_READ",
			normalizedPath: norm,
			message: `FILE_STALE_READ：目标文件（${norm}）在磁盘上的内容已与上次读取时不一致（可能被外部编辑器、/undo-edit 或其他分支修改）。请先重新调用 read 获取最新内容。`,
		};
	}

	/** Throw structured `AssistantError` if `validateBeforeModify` fails. */
	assertCanModifyOrThrow(targetPath: string, toolKind: "edit" | "write", baseDir?: string): {
		normalizedPath: string;
		isNewFile: boolean;
		sizeBytes: number;
	} {
		const check = this.validateBeforeModify(targetPath, toolKind, baseDir);
		if (check.kind === "ok") {
			return {
				normalizedPath: check.normalizedPath,
				isNewFile: check.isNewFile,
				sizeBytes: check.sizeBytes,
			};
		}
		throw new AssistantError(check.code, check.message, {
			details: { path: check.normalizedPath, tool: toolKind },
		});
	}
}

/**
 * Attach `FileStateTracker` onto pi's `session_start`, `session_tree`, `tool_call`, and `tool_result` hooks:
 * - Intercepts `edit` and overwriting `write` calls with `FILE_STALE_READ` (exempting new `knowledge/notes/` <= 3 creations!)
 * - Persists `file_state` custom entries on `read`/`write`/`edit` completion
 * - Checks post-`bash` file drifts.
 */
export function attachFileStateTrackerModule(
	pi: ExtensionAPI,
	runtime: { workspace: WorkspacePaths },
): FileStateTracker {
	const tracker = new FileStateTracker();
	const normNotesDir = normalizeWindowsPath(runtime.workspace.notesDir);

	pi.on("session_start", (_event, ctx) => {
		tracker.replayFromBranch(ctx.sessionManager.getBranch());
	});

	pi.on("session_tree", (_event, ctx) => {
		tracker.replayFromBranch(ctx.sessionManager.getBranch());
	});

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return undefined;
		const rawPath = typeof event.input.path === "string" ? event.input.path : undefined;
		if (!rawPath) return undefined;

		const normTarget = normalizeWindowsPath(rawPath, ctx.cwd);
		// Creating brand-new files in knowledge/notes/ is allowed; overwriting existing notes or cwd files must be read first!
		if (event.toolName === "write" && isSubpathOrEqual(normTarget, normNotesDir) && !existsSync(normTarget)) {
			return undefined;
		}

		const check = tracker.validateBeforeModify(rawPath, event.toolName, ctx.cwd);
		if (check.kind !== "ok") {
			return {
				block: true,
				reason: check.message,
			};
		}
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.isError) return;
		if (event.toolName === "read" || event.toolName === "write" || event.toolName === "edit") {
			const rawPath = typeof event.input.path === "string" ? event.input.path : undefined;
			if (rawPath) {
				const rec = tracker.recordFileAccess(rawPath, event.toolName, ctx.cwd);
				if (rec) {
					pi.appendEntry(FILE_STATE_CUSTOM_TYPE, {
						files: tracker.getSnapshotRecord(),
					});
				}
			}
		} else if (event.toolName === "bash" || event.toolName === "powershell") {
			tracker.detectNewlyDriftedFiles({ markAsBashChanged: true });
		}
	});

	return tracker;
}
