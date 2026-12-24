// Decoupled external-cwd file undo/redo stack (`state/backups/` + separated `redoSlots`),
// >20MB Layer-3 confirmation escalation, and external-edit hash conflict detection (PA-CTX-04).

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ExtensionAPI, generateDiffString } from "@earendil-works/pi-coding-agent";
import { LARGE_FILE_BACKUP_AND_HASH_LIMIT_BYTES } from "../context/file-state-tracker.ts";
import { AssistantError } from "../errors.ts";
import { isSubpathOrEqual, normalizeWindowsPath } from "../runtime/path-utils.ts";
import { generateUlid } from "../runtime/ulid.ts";
import { withProperFileLockSync } from "../runtime/writer-lock.ts";
import type { WorkspacePaths } from "../workspace.ts";

export interface UndoBackupEntry {
	backupId: string;
	targetPath: string;
	sessionId: string;
	entryId: string;
	op: "write" | "edit" | "fs_manage";
	/** Null when `write` created a brand-new file (undo deletes it). */
	beforeSha256: string | null;
	beforeBlob: string | null;
	/** Null when `fs_manage(delete)` removed the file. */
	afterSha256: string | null;
	afterBlob: string | null;
	/** Original/destination paths for `fs_manage(move)`. */
	moveFromPath?: string;
	moveToPath?: string;
	status: "active" | "undone";
	createdAt: string;
}

export interface RedoSlotEntry {
	sourceBackupId: string;
	targetPath: string;
	/** Disk hash expected right after `/undo-edit` (`null` if `/undo-edit` deleted a newly created file). */
	expectedCurrentSha256: string | null;
	/** Target hash & blob to restore on `/redo-edit` (`null` if redo re-deletes the file). */
	restoreSha256: string | null;
	restoreBlob: string | null;
	moveFromPath?: string;
	moveToPath?: string;
	undoneAt: string;
}

export interface UndoIndexFilePayload {
	version: 1;
	undoStack: UndoBackupEntry[];
	redoSlots: Record<string, RedoSlotEntry | null>;
}

export type UndoOperationOutcome =
	| { kind: "restored"; targetPath: string; backupId: string; deletedNewFile: boolean }
	| {
			kind: "conflict";
			targetPath: string;
			backupId: string;
			expectedSha256: string;
			actualSha256: string | null;
			diffPreview?: string;
	  }
	| { kind: "empty"; message: string };

export const UNDO_LIST_HEADER_NOTICE =
	"【提示】仅包含外部受控目录 (cwd) 的 write/edit/fs_manage 改动，不含 bash 改动；knowledge/ 笔记与记忆变更请通过 Git 历史回滚。";

/**
 * Decoupled external-directory pre-write snapshot & single-step per-file undo/redo manager (`state/backups/`):
 * - Strictly excludes `knowledge/` (and internal workspace dirs)
 * - Escalates files `> 20MB` to Layer 3 explicit user confirmation instead of auto-snapshotting
 * - Enforces reverse-chronological single-step per-file undo (different files never block each other)
 * - Keeps an independent `redoSlots[targetPath]` (NEVER pushing back onto `undoStack`, preventing v2<->v1 ping-pong)
 * - Clears `redoSlots[targetPath]` automatically on any new `write`/`edit` to `targetPath`
 * - Deliberately leaves `FileStateTracker` untouched on undo/redo so the model must re-`read` before editing!
 */
export class ExternalEditUndoStore {
	private readonly backupsDir: string;
	private readonly blobsDir: string;
	private readonly indexFilePath: string;
	private readonly normWorkspaceRoot: string;

	constructor(workspace: Pick<WorkspacePaths, "root" | "backupsDir" | "backupBlobsDir">) {
		this.backupsDir = workspace.backupsDir;
		this.blobsDir = workspace.backupBlobsDir;
		this.indexFilePath = join(workspace.backupsDir, "index.json");
		this.normWorkspaceRoot = normalizeWindowsPath(workspace.root);
	}

	/** Check whether `targetPath` is eligible for `state/backups/` external `cwd` snapshot hosting (outside `assistant-workspace`). */
	isManagedExternalPath(targetPath: string, cwd?: string): boolean {
		const normTarget = normalizeWindowsPath(targetPath, cwd);
		return !isSubpathOrEqual(normTarget, this.normWorkspaceRoot);
	}

	/**
	 * Capture pre-write snapshot BEFORE a `write` or `edit` mutates an external `cwd` file:
	 * - Returns `{ kind: "skip_unmanaged" }` for `knowledge/` or internal workspace files
	 * - Returns `{ kind: "requires_layer3_over_20mb", sizeBytes }` when existing file or new content `> 20MB`
	 * - Otherwise stores content-addressed `beforeBlob` and returns a handle to `finalizeAfterWrite()`!
	 */
	captureBeforeWrite(params: {
		targetPath: string;
		cwd?: string;
		op: "write" | "edit";
		sessionId: string;
		entryId?: string;
		incomingContentBytes?: number;
	}):
		| { kind: "skip_unmanaged" }
		| { kind: "requires_layer3_over_20mb"; normalizedPath: string; sizeBytes: number }
		| {
				kind: "captured";
				normalizedPath: string;
				finalizeAfterWrite: () => UndoBackupEntry | undefined;
		  } {
		const normTarget = normalizeWindowsPath(params.targetPath, params.cwd);
		if (isSubpathOrEqual(normTarget, this.normWorkspaceRoot)) {
			return { kind: "skip_unmanaged" };
		}

		const existsBefore = existsSync(normTarget);
		const existingSize = existsBefore ? statSync(normTarget).size : 0;
		const projectedSize = Math.max(existingSize, params.incomingContentBytes ?? 0);

		if (projectedSize > LARGE_FILE_BACKUP_AND_HASH_LIMIT_BYTES) {
			return {
				kind: "requires_layer3_over_20mb",
				normalizedPath: normTarget,
				sizeBytes: projectedSize,
			};
		}

		mkdirSync(this.blobsDir, { recursive: true });
		let beforeSha256: string | null = null;
		let beforeBlob: string | null = null;

		if (existsBefore) {
			const beforeBytes = readFileSync(normTarget);
			beforeSha256 = sha256Buffer(beforeBytes);
			beforeBlob = this.persistBlob(beforeSha256, beforeBytes);
		}

		return {
			kind: "captured",
			normalizedPath: normTarget,
			finalizeAfterWrite: () => {
				if (!existsSync(normTarget)) return undefined;
				const afterStat = statSync(normTarget);
				if (afterStat.size > LARGE_FILE_BACKUP_AND_HASH_LIMIT_BYTES) return undefined;
				const afterBytes = readFileSync(normTarget);
				const afterSha256 = sha256Buffer(afterBytes);
				if (beforeSha256 === afterSha256) {
					return undefined;
				}
				const afterBlob = this.persistBlob(afterSha256, afterBytes);
				const record: UndoBackupEntry = {
					backupId: generateUlid("bak"),
					targetPath: normTarget,
					sessionId: params.sessionId,
					entryId: params.entryId ?? "",
					op: params.op,
					beforeSha256,
					beforeBlob,
					afterSha256,
					afterBlob,
					status: "active",
					createdAt: new Date().toISOString(),
				};

				withProperFileLockSync(this.indexFilePath, () => {
					const payload = this.readIndexUnlocked();
					payload.undoStack.push(record);
					// Any new write/edit to `normTarget` MUST clear its independent redo slot!
					payload.redoSlots[normTarget] = null;
					this.writeIndexUnlocked(payload);
				});

				return record;
			},
		};
	}

	/** Record a reversible `fs_manage(delete | move)` snapshot in `state/backups/` (called by `fs_manage` executor). */
	recordFsManageSnapshot(params: {
		action: "delete" | "move";
		sourcePath: string;
		destPath?: string;
		beforeBytes: Buffer;
		sessionId: string;
		entryId?: string;
		cwd?: string;
	}): UndoBackupEntry | undefined {
		const normSource = normalizeWindowsPath(params.sourcePath, params.cwd);
		if (isSubpathOrEqual(normSource, this.normWorkspaceRoot)) return undefined;
		if (params.beforeBytes.byteLength > LARGE_FILE_BACKUP_AND_HASH_LIMIT_BYTES) return undefined;

		mkdirSync(this.blobsDir, { recursive: true });
		const beforeSha = sha256Buffer(params.beforeBytes);
		const beforeBlob = this.persistBlob(beforeSha, params.beforeBytes);
		const normDest = params.destPath ? normalizeWindowsPath(params.destPath, params.cwd) : undefined;
		const record: UndoBackupEntry = {
			backupId: generateUlid("bak"),
			targetPath: normSource,
			sessionId: params.sessionId,
			entryId: params.entryId ?? "",
			op: "fs_manage",
			beforeSha256: beforeSha,
			beforeBlob,
			afterSha256: params.action === "delete" ? null : beforeSha,
			afterBlob: params.action === "delete" ? null : beforeBlob,
			...(params.action === "move" && normDest ? { moveFromPath: normSource, moveToPath: normDest } : {}),
			status: "active",
			createdAt: new Date().toISOString(),
		};

		withProperFileLockSync(this.indexFilePath, () => {
			const payload = this.readIndexUnlocked();
			payload.undoStack.push(record);
			payload.redoSlots[normSource] = null;
			if (normDest) payload.redoSlots[normDest] = null;
			this.writeIndexUnlocked(payload);
		});
		return record;
	}

	/** List recent active undo records in reverse chronological order, marking off-branch entries. */
	listUndoCandidates(
		activeBranchEntryIds?: ReadonlySet<string>,
	): Array<UndoBackupEntry & { onCurrentBranch: boolean; isLatestForFile: boolean }> {
		const payload = this.readIndexUnlocked();
		const seenLatestFile = new Set<string>();
		const out: Array<UndoBackupEntry & { onCurrentBranch: boolean; isLatestForFile: boolean }> = [];

		for (let i = payload.undoStack.length - 1; i >= 0; i--) {
			const rec = payload.undoStack[i];
			if (!rec || rec.status !== "active") continue;
			const isLatestForFile = !seenLatestFile.has(rec.targetPath);
			seenLatestFile.add(rec.targetPath);
			const onCurrentBranch = !activeBranchEntryIds || !rec.entryId ? true : activeBranchEntryIds.has(rec.entryId);
			out.push({ ...rec, onCurrentBranch, isLatestForFile });
		}
		return out;
	}

	listRedoSlots(): RedoSlotEntry[] {
		const payload = this.readIndexUnlocked();
		return Object.values(payload.redoSlots).filter((x): x is RedoSlotEntry => x !== null && x !== undefined);
	}

	/**
	 * Undo the latest `active` modification (globally or for a specific `targetPath`):
	 * - Enforces single-step reverse chronological order per file (cannot skip newer active records on the same file)
	 * - Verifies current disk hash matches `afterSha256` unless `forceOverwrite === true`
	 * - Stores pre-undo state into `redoSlots[targetPath]` (NEVER onto `undoStack`)!
	 */
	undoLatest(options: { targetPath?: string; cwd?: string; forceOverwrite?: boolean } = {}): UndoOperationOutcome {
		const filterNorm = options.targetPath ? normalizeWindowsPath(options.targetPath, options.cwd) : undefined;

		return withProperFileLockSync(this.indexFilePath, () => {
			const payload = this.readIndexUnlocked();
			let targetIdx = -1;
			for (let i = payload.undoStack.length - 1; i >= 0; i--) {
				const rec = payload.undoStack[i];
				if (!rec || rec.status !== "active") continue;
				if (!filterNorm || rec.targetPath === filterNorm || rec.moveToPath === filterNorm) {
					targetIdx = i;
					break;
				}
			}

			if (targetIdx < 0) {
				return {
					kind: "empty",
					message: filterNorm
						? `文件 ${filterNorm} 没有可撤销的 write/edit 记录。`
						: "当前没有可撤销的外部目录 write/edit 记录。",
				};
			}

			const rec = payload.undoStack[targetIdx]!;
			const isMove = rec.op === "fs_manage" && Boolean(rec.moveToPath);
			const checkPath = isMove ? rec.moveToPath! : rec.targetPath;
			const currentDiskSha = existsSync(checkPath) ? sha256Buffer(readFileSync(checkPath)) : null;

			if (currentDiskSha !== rec.afterSha256 && !options.forceOverwrite) {
				let diffPreview: string | undefined;
				if (currentDiskSha !== null && rec.afterBlob && existsSync(rec.afterBlob)) {
					try {
						const expectedText = readFileSync(rec.afterBlob, "utf8");
						const actualText = readFileSync(checkPath, "utf8");
						diffPreview = generateDiffString(expectedText, actualText).diff;
					} catch {
						diffPreview = undefined;
					}
				}
				return {
					kind: "conflict",
					targetPath: rec.targetPath,
					backupId: rec.backupId,
					expectedSha256: rec.afterSha256 ?? "(文件应不存在)",
					actualSha256: currentDiskSha,
					diffPreview,
				};
			}

			// If forced overwrite over external edit, save current disk bytes so redo restores what was just on disk
			let redoRestoreSha = rec.afterSha256;
			let redoRestoreBlob = rec.afterBlob;
			if (currentDiskSha !== null && currentDiskSha !== rec.afterSha256 && existsSync(checkPath)) {
				const curBytes = readFileSync(checkPath);
				redoRestoreSha = currentDiskSha;
				redoRestoreBlob = this.persistBlob(currentDiskSha, curBytes);
			}

			let deletedNewFile = false;
			if (rec.beforeSha256 === null || rec.beforeBlob === null) {
				if (existsSync(rec.targetPath)) {
					rmSync(rec.targetPath, { force: true });
				}
				deletedNewFile = true;
			} else {
				if (!existsSync(rec.beforeBlob)) {
					throw new AssistantError("IO_ERROR", `写前备份快照文件缺失：${rec.beforeBlob}`);
				}
				mkdirSync(dirname(rec.targetPath), { recursive: true });
				copyFileSync(rec.beforeBlob, rec.targetPath);
				if (isMove && rec.moveToPath && existsSync(rec.moveToPath) && rec.moveToPath !== rec.targetPath) {
					rmSync(rec.moveToPath, { force: true });
				}
			}

			rec.status = "undone";
			payload.redoSlots[rec.targetPath] = {
				sourceBackupId: rec.backupId,
				targetPath: rec.targetPath,
				expectedCurrentSha256: rec.beforeSha256,
				restoreSha256: redoRestoreSha,
				restoreBlob: redoRestoreBlob,
				...(isMove ? { moveFromPath: rec.moveFromPath, moveToPath: rec.moveToPath } : {}),
				undoneAt: new Date().toISOString(),
			};
			this.writeIndexUnlocked(payload);

			return {
				kind: "restored",
				targetPath: rec.targetPath,
				backupId: rec.backupId,
				deletedNewFile,
			};
		});
	}

	/** Restore a mistakenly undone file from its independent `redo` slot (`/redo-edit`). */
	redoFile(options: { targetPath?: string; cwd?: string; forceOverwrite?: boolean } = {}): UndoOperationOutcome {
		const filterNorm = options.targetPath ? normalizeWindowsPath(options.targetPath, options.cwd) : undefined;

		return withProperFileLockSync(this.indexFilePath, () => {
			const payload = this.readIndexUnlocked();
			const slots = Object.values(payload.redoSlots).filter(
				(x): x is RedoSlotEntry => x !== null && x !== undefined,
			);
			const chosen = filterNorm
				? (payload.redoSlots[filterNorm] ?? undefined)
				: slots.sort((a, b) => b.undoneAt.localeCompare(a.undoneAt))[0];

			if (!chosen) {
				return {
					kind: "empty",
					message: filterNorm
						? `文件 ${filterNorm} 当前没有可恢复的 Redo 槽记录。`
						: "当前没有可执行的 /redo-edit 记录。",
				};
			}

			const currentDiskSha = existsSync(chosen.targetPath) ? sha256Buffer(readFileSync(chosen.targetPath)) : null;
			if (currentDiskSha !== chosen.expectedCurrentSha256 && !options.forceOverwrite) {
				return {
					kind: "conflict",
					targetPath: chosen.targetPath,
					backupId: chosen.sourceBackupId,
					expectedSha256: chosen.expectedCurrentSha256 ?? "(文件应不存在)",
					actualSha256: currentDiskSha,
				};
			}

			let deletedNewFile = false;
			if (chosen.restoreSha256 === null || chosen.restoreBlob === null) {
				// Redo of an `fs_manage(delete)` removes the file again.
				if (existsSync(chosen.targetPath)) {
					rmSync(chosen.targetPath, { force: true });
				}
				deletedNewFile = true;
			} else {
				if (!existsSync(chosen.restoreBlob)) {
					throw new AssistantError("IO_ERROR", `Redo 快照缺失：${chosen.restoreBlob}`);
				}
				const destPath = chosen.moveToPath ?? chosen.targetPath;
				mkdirSync(dirname(destPath), { recursive: true });
				copyFileSync(chosen.restoreBlob, destPath);
				if (chosen.moveToPath && existsSync(chosen.targetPath) && chosen.moveToPath !== chosen.targetPath) {
					rmSync(chosen.targetPath, { force: true });
				}
			}

			// Reactivate the original backup entry and clear the redo slot
			const orig = payload.undoStack.find((x) => x.backupId === chosen.sourceBackupId);
			if (orig) {
				orig.status = "active";
				orig.afterSha256 = chosen.restoreSha256;
				orig.afterBlob = chosen.restoreBlob;
			}
			payload.redoSlots[chosen.targetPath] = null;
			this.writeIndexUnlocked(payload);

			return {
				kind: "restored",
				targetPath: chosen.targetPath,
				backupId: chosen.sourceBackupId,
				deletedNewFile,
			};
		});
	}

	/** Cascade-clean backups belonging exclusively to a deleted session (`/sessions delete`), garbage-collecting unreferenced blobs. */
	purgeSessionBackups(sessionId: string): number {
		if (!existsSync(this.indexFilePath)) return 0;
		return withProperFileLockSync(this.indexFilePath, () => {
			const payload = this.readIndexUnlocked();
			const beforeLen = payload.undoStack.length;
			const removedIds = new Set<string>();
			payload.undoStack = payload.undoStack.filter((entry) => {
				if (entry.sessionId === sessionId) {
					removedIds.add(entry.backupId);
					return false;
				}
				return true;
			});

			for (const [pathKey, slot] of Object.entries(payload.redoSlots)) {
				if (slot && removedIds.has(slot.sourceBackupId)) {
					payload.redoSlots[pathKey] = null;
				}
			}

			const referencedBlobs = new Set<string>();
			for (const rec of payload.undoStack) {
				if (rec.beforeBlob) referencedBlobs.add(rec.beforeBlob);
				if (rec.afterBlob) referencedBlobs.add(rec.afterBlob);
			}
			for (const slot of Object.values(payload.redoSlots)) {
				if (slot?.restoreBlob) referencedBlobs.add(slot.restoreBlob);
			}

			this.writeIndexUnlocked(payload);
			return beforeLen - payload.undoStack.length;
		});
	}

	private persistBlob(sha256: string, bytes: Buffer): string {
		mkdirSync(this.blobsDir, { recursive: true });
		const blobPath = join(this.blobsDir, `${sha256}.bak`);
		if (!existsSync(blobPath)) {
			writeFileSync(blobPath, bytes);
		}
		return blobPath;
	}

	private readIndexUnlocked(): UndoIndexFilePayload {
		if (!existsSync(this.indexFilePath)) {
			return { version: 1, undoStack: [], redoSlots: {} };
		}
		try {
			const parsed = JSON.parse(readFileSync(this.indexFilePath, "utf8")) as Partial<UndoIndexFilePayload>;
			return {
				version: 1,
				undoStack: Array.isArray(parsed.undoStack) ? parsed.undoStack : [],
				redoSlots: parsed.redoSlots && typeof parsed.redoSlots === "object" ? parsed.redoSlots : {},
			};
		} catch {
			return { version: 1, undoStack: [], redoSlots: {} };
		}
	}

	private writeIndexUnlocked(payload: UndoIndexFilePayload): void {
		mkdirSync(this.backupsDir, { recursive: true });
		writeFileSync(this.indexFilePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	}
}

function sha256Buffer(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

/**
 * Attach automatic pre-write snapshot hooks (with `> 20MB` Layer 3 confirmation)
 * and register `/undo-edit` + `/redo-edit` commands onto pi's ExtensionAPI.
 */
export function attachUndoEditModule(pi: ExtensionAPI, runtime: { workspace: WorkspacePaths }): ExternalEditUndoStore {
	const store = new ExternalEditUndoStore(runtime.workspace);
	const pendingFinalizers = new Map<string, () => UndoBackupEntry | undefined>();

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
		const rawPath = typeof event.input.path === "string" ? event.input.path : undefined;
		if (!rawPath) return undefined;

		const contentBytes =
			event.toolName === "write" && typeof event.input.content === "string"
				? Buffer.byteLength(event.input.content, "utf8")
				: 0;

		const branch = ctx.sessionManager.getBranch();
		const leafId = branch[branch.length - 1]?.id ?? "";

		const cap = store.captureBeforeWrite({
			targetPath: rawPath,
			cwd: ctx.cwd,
			op: event.toolName,
			sessionId: ctx.sessionManager.getSessionId(),
			entryId: leafId,
			incomingContentBytes: contentBytes,
		});

		if (cap.kind === "requires_layer3_over_20mb") {
			if (!ctx.hasUI) {
				return {
					block: true,
					reason: `安全拦截：目标文件超过 20MB（${cap.normalizedPath}），无法写入 state/backups/ 自动快照，非交互模式下已按层 3 Fail-Closed 拒绝。`,
				};
			}
			const choice = await ctx.ui.select(
				`[层 3 确认] 文件 ${cap.normalizedPath} 超过 20MB，将跳过自动写前备份（无法通过 /undo-edit 自动撤销），是否继续？`,
				["确认继续写入（无自动备份）", "取消本次写入"],
			);
			if (choice !== "确认继续写入（无自动备份）") {
				return {
					block: true,
					reason: "USER_REJECTED：用户拒绝了 >20MB 无备份文件修改。",
				};
			}
			return undefined;
		}

		if (cap.kind === "captured") {
			pendingFinalizers.set(event.toolCallId, cap.finalizeAfterWrite);
		}
		return undefined;
	});

	pi.on("tool_result", (event) => {
		const finalize = pendingFinalizers.get(event.toolCallId);
		if (!finalize) return;
		pendingFinalizers.delete(event.toolCallId);
		if (!event.isError) {
			finalize();
		}
	});

	pi.registerCommand("undo-edit", {
		description: "按文件维度单步倒序撤销外部目录 (cwd) 的 write/edit 改动（与对话分支解耦，不刷新 FileStateTracker）",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const branchIds = new Set(ctx.sessionManager.getBranch().map((e) => e.id));

			if (trimmed === "list") {
				const items = store.listUndoCandidates(branchIds);
				const redos = store.listRedoSlots();
				const lines: string[] = [
					UNDO_LIST_HEADER_NOTICE,
					items.length === 0
						? "当前无可撤销的 write/edit 记录。"
						: `可撤销记录（共 ${items.length} 条，同文件仅允许撤最新一步）：`,
					...items.map(
						(it) =>
							`  - ${it.isLatestForFile ? "[可撤]" : "[历史]"} ${it.targetPath} (${it.op} @ ${it.createdAt})${it.onCurrentBranch ? "" : " [非当前分支]"}`,
					),
					...(redos.length > 0
						? [
								"",
								`可重做 Redo 槽（/redo-edit）：`,
								...redos.map((r) => `  * [Redo] ${r.targetPath} (undone @ ${r.undoneAt})`),
							]
						: []),
				];
				notifyOrLog(ctx, lines.join("\n"), "info");
				return;
			}

			let targetPath: string | undefined = trimmed || undefined;
			if (!targetPath && ctx.hasUI) {
				const candidates = store.listUndoCandidates(branchIds).filter((c) => c.isLatestForFile);
				if (candidates.length === 0) {
					ctx.ui.notify(`${UNDO_LIST_HEADER_NOTICE}\n当前没有可撤销的外部目录 write/edit 记录。`, "info");
					return;
				}
				const options = candidates.map(
					(c) =>
						`${c.targetPath} (${c.op}${c.beforeSha256 === null ? ":新建" : ""} @ ${c.createdAt.slice(11, 19)})${c.onCurrentBranch ? "" : " [非当前分支]"}`,
				);
				const picked = await ctx.ui.select(UNDO_LIST_HEADER_NOTICE, [...options, "取消"]);
				if (!picked || picked === "取消") return;
				const idx = options.indexOf(picked);
				targetPath = candidates[idx]?.targetPath;
			}

			let res = store.undoLatest({ targetPath, cwd: ctx.cwd });
			if (res.kind === "conflict" && ctx.hasUI) {
				const confirm = await ctx.ui.select(
					`检测到文件 ${res.targetPath} 已被外部修改（期望哈希 ${res.expectedSha256.slice(0, 8)} != 当前 ${res.actualSha256?.slice(0, 8) ?? "已删除"}），是否强制恢复写前快照？`,
					["取消（保留当前磁盘文件）", "强制覆盖恢复"],
				);
				if (confirm === "强制覆盖恢复") {
					res = store.undoLatest({ targetPath: res.targetPath, cwd: ctx.cwd, forceOverwrite: true });
				} else {
					return;
				}
			}

			if (res.kind === "empty") {
				notifyOrLog(ctx, res.message, "info");
			} else if (res.kind === "conflict") {
				notifyOrLog(
					ctx,
					`拒绝静默覆盖：文件 ${res.targetPath} 已被外部修改（哈希不匹配）。请在交互模式下确认后再恢复。`,
					"warning",
				);
			} else {
				notifyOrLog(
					ctx,
					res.deletedNewFile
						? `已撤销新建文件并删除：${res.targetPath}（如需恢复可执行 /redo-edit）。`
						: `已将文件恢复至上一写前版本：${res.targetPath}（误撤可执行 /redo-edit；模型再次编辑前须重读）。`,
					"info",
				);
			}
		},
	});

	pi.registerCommand("redo-edit", {
		description: "从文件独立 Redo 槽恢复刚刚误撤销的 /undo-edit 改动",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			let targetPath: string | undefined = trimmed || undefined;

			if (!targetPath && ctx.hasUI) {
				const slots = store.listRedoSlots();
				if (slots.length === 0) {
					ctx.ui.notify("当前没有可恢复的 /redo-edit 记录。", "info");
					return;
				}
				if (slots.length > 1) {
					const opts = slots.map((s) => `${s.targetPath} (undone @ ${s.undoneAt.slice(11, 19)})`);
					const picked = await ctx.ui.select("选择要重做恢复的文件：", [...opts, "取消"]);
					if (!picked || picked === "取消") return;
					targetPath = slots[opts.indexOf(picked)]?.targetPath;
				}
			}

			const res = store.redoFile({ targetPath, cwd: ctx.cwd });
			if (res.kind === "empty") {
				notifyOrLog(ctx, res.message, "info");
			} else if (res.kind === "conflict") {
				notifyOrLog(ctx, `拒绝恢复 Redo：文件 ${res.targetPath} 在撤销后又被外部改动。`, "warning");
			} else {
				notifyOrLog(ctx, `已从独立 Redo 槽恢复文件：${res.targetPath}。`, "info");
			}
		},
	});

	return store;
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
