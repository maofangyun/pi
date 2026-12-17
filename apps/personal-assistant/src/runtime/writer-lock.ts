// Workspace single-writer lock (`state/writer.lock`), unified PID + process-start-time liveness check,
// passive takeover, and proper-lockfile + withFileMutationQueue helpers (PA-NFR-02).

import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { AssistantError } from "../errors.ts";

export interface WriterLockRecord {
	pid: number;
	startedAt: string;
	acquiredAt: string;
	host: string;
	version: 1;
}

export type WriterLockAcquisitionResult =
	| { kind: "writer"; role: "writer"; record: WriterLockRecord; tookOverFromPid?: number }
	| { kind: "readonly"; role: "readonly"; owner: WriterLockRecord; statusBanner: string };

export type ShutdownReason = "quit" | "signal" | "new" | "resume" | "fork" | "reload" | string;

export type ProcessLivenessChecker = (pid: number, expectedStartedAt?: string) => boolean;

const CURRENT_PROCESS_STARTED_AT = new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString();
const osProcessStartCache = new Map<number, number>();

/** Return the ISO creation timestamp of the current Node.js process. */
export function getCurrentProcessStartedAt(): string {
	return CURRENT_PROCESS_STARTED_AT;
}

function isPidRunningInOs(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// EPERM means the OS process exists under another security context
		return code === "EPERM";
	}
}

function queryWindowsProcessCreationMs(pid: number): number | undefined {
	const cached = osProcessStartCache.get(pid);
	if (cached !== undefined) return cached;
	if (process.platform !== "win32") return undefined;
	try {
		const script = `$p = Get-Process -Id ${pid} -ErrorAction Stop; [Console]::Out.Write($p.StartTime.ToUniversalTime().ToString('o'))`;
		const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
			encoding: "utf8",
			timeout: 3000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		const parsed = Date.parse(out);
		if (!Number.isNaN(parsed)) {
			osProcessStartCache.set(pid, parsed);
			return parsed;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * Unified process liveness predicate shared by `state/writer.lock`, `task_runs` orphan convergence,
 * and `active_sessions` lease cleanup:
 * Verifies BOTH that `pid` exists in the OS AND that its process start time matches `expectedStartedAt`
 * (preventing Windows PID-reuse false positives after crashes).
 */
export function isProcessAlive(pid: number, expectedStartedAt?: string): boolean {
	if (!isPidRunningInOs(pid)) {
		osProcessStartCache.delete(pid);
		return false;
	}
	if (!expectedStartedAt) {
		return true;
	}
	const expectedMs = Date.parse(expectedStartedAt);
	if (Number.isNaN(expectedMs)) {
		return true;
	}
	if (pid === process.pid) {
		const selfMs = Date.parse(CURRENT_PROCESS_STARTED_AT);
		// Allow up to 5s clock/uptime rounding tolerance for the current process
		return Math.abs(selfMs - expectedMs) <= 5000;
	}
	const actualMs = queryWindowsProcessCreationMs(pid);
	if (actualMs === undefined) {
		// Non-Windows or inaccessible StartTime: fall back to PID existence
		return true;
	}
	// Windows process StartTime vs Node Date.now()-uptime() may differ by <= 5 seconds during startup
	return Math.abs(actualMs - expectedMs) <= 5000;
}

export interface WorkspaceWriterLockOptions {
	lockFilePath: string;
	pid?: number;
	startedAt?: string;
	host?: string;
	isAlive?: ProcessLivenessChecker;
}

/**
 * 1A/1B Workspace Single-Writer Lock (`state/writer.lock`):
 * - Only the lock holder writes M1/M2 truth files, consumes `distill_jobs`, commits `knowledge/` Git, and updates `index/*.sqlite`.
 * - Non-holders automatically degrade to `Memory: read-only (另一实例持锁)`.
 * - Supports passive lock takeover when the previous owner process has exited (checked on `session_start` or before explicit `/memory` mutations).
 * - Releases ONLY on `reason === "quit"` or `"signal"` (never on `/new`, `/resume`, `/fork`, `/reload`).
 */
export class WorkspaceWriterLock {
	private readonly lockFilePath: string;
	private readonly pid: number;
	private readonly startedAt: string;
	private readonly host: string;
	private readonly isAliveFn: ProcessLivenessChecker;
	private heldRecord: WriterLockRecord | null = null;

	constructor(options: WorkspaceWriterLockOptions) {
		this.lockFilePath = options.lockFilePath;
		this.pid = options.pid ?? process.pid;
		this.startedAt = options.startedAt ?? getCurrentProcessStartedAt();
		this.host = options.host ?? hostname();
		this.isAliveFn = options.isAlive ?? isProcessAlive;
	}

	getLockFilePath(): string {
		return this.lockFilePath;
	}

	/** Check whether THIS instance currently holds `state/writer.lock` on disk. */
	isWriter(): boolean {
		if (!this.heldRecord) return false;
		const disk = this.readLockFile();
		return Boolean(disk && disk.pid === this.pid && disk.startedAt === this.startedAt);
	}

	/** Check or passively acquire writer ownership without throwing (returns `false` when another live instance owns the lock). */
	canWriteWorkspace(): boolean {
		return this.acquireOrPassiveTakeover().kind === "writer";
	}

	/** Read current lock owner from disk, if present and parseable. */
	readLockFile(): WriterLockRecord | undefined {
		if (!existsSync(this.lockFilePath)) return undefined;
		try {
			const parsed = JSON.parse(readFileSync(this.lockFilePath, "utf8")) as Partial<WriterLockRecord>;
			if (typeof parsed.pid === "number" && typeof parsed.startedAt === "string") {
				return {
					pid: parsed.pid,
					startedAt: parsed.startedAt,
					acquiredAt: typeof parsed.acquiredAt === "string" ? parsed.acquiredAt : parsed.startedAt,
					host: typeof parsed.host === "string" ? parsed.host : "unknown",
					version: 1,
				};
			}
			return undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Attempt initial acquisition or passive stale-owner takeover:
	 * Returns `writer` if acquired/already held/taken over, or `readonly` if another live instance owns the lock.
	 */
	acquireOrPassiveTakeover(): WriterLockAcquisitionResult {
		if (this.isWriter() && this.heldRecord) {
			return { kind: "writer", role: "writer", record: this.heldRecord };
		}

		mkdirSync(dirname(this.lockFilePath), { recursive: true });
		let tookOverFromPid: number | undefined;

		for (let attempt = 0; attempt < 3; attempt++) {
			const candidate: WriterLockRecord = {
				pid: this.pid,
				startedAt: this.startedAt,
				acquiredAt: new Date().toISOString(),
				host: this.host,
				version: 1,
			};

			try {
				const fd = openSync(this.lockFilePath, "wx");
				try {
					writeFileSync(fd, `${JSON.stringify(candidate, null, 2)}\n`, "utf8");
				} finally {
					closeSync(fd);
				}
				this.heldRecord = candidate;
				return {
					kind: "writer",
					role: "writer",
					record: candidate,
					...(tookOverFromPid !== undefined ? { tookOverFromPid } : {}),
				};
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "EEXIST") {
					throw new AssistantError("IO_ERROR", `创建工作区写锁失败（${this.lockFilePath}）：${String(error)}`, {
						cause: error,
					});
				}
			}

			const existing = this.readLockFile();
			if (!existing) {
				// Corrupted/unreadable lock file: clean up and retry
				try {
					rmSync(this.lockFilePath, { force: true });
				} catch {
					// Ignore race
				}
				continue;
			}

			if (existing.pid === this.pid && existing.startedAt === this.startedAt) {
				this.heldRecord = existing;
				return { kind: "writer", role: "writer", record: existing };
			}

			if (!this.isAliveFn(existing.pid, existing.startedAt)) {
				tookOverFromPid = existing.pid;
				try {
					rmSync(this.lockFilePath, { force: true });
					continue;
				} catch {
					// Another instance raced to remove stale lock; loop will inspect winner
				}
			} else {
				this.heldRecord = null;
				return {
					kind: "readonly",
					role: "readonly",
					owner: existing,
					statusBanner: `Memory: read-only (另一实例 PID=${existing.pid} 持锁)`,
				};
			}
		}

		const finalOwner = this.readLockFile() ?? {
			pid: -1,
			startedAt: new Date().toISOString(),
			acquiredAt: new Date().toISOString(),
			host: "unknown",
			version: 1,
		};
		this.heldRecord = null;
		return {
			kind: "readonly",
			role: "readonly",
			owner: finalOwner,
			statusBanner: `Memory: read-only (另一实例 PID=${finalOwner.pid} 持锁)`,
		};
	}

	/**
	 * Enforce writer ownership before synchronous mutations (`/memory add|edit|delete|undo`, `profile_revoke`, etc.):
	 * Attempts passive takeover first; if another live instance owns the lock, throws `AssistantError("LOCK_TIMEOUT")`.
	 */
	assertWriterOrThrow(): WriterLockRecord {
		const res = this.acquireOrPassiveTakeover();
		if (res.kind === "writer") {
			return res.record;
		}
		throw new AssistantError(
			"LOCK_TIMEOUT",
			`当前工作区处于只读记忆模式：另一存活实例（PID=${res.owner.pid}）正持有写锁，请在主实例中执行同步修改或关闭主实例后重试。`,
			{ details: { ownerPid: res.owner.pid, ownerStartedAt: res.owner.startedAt } },
		);
	}

	/**
	 * Release `state/writer.lock` ONLY on true process exit (`reason === "quit"` or `"signal"`).
	 * Session transitions (`new`, `resume`, `fork`, `reload`) keep the lock intact.
	 */
	releaseOnShutdown(reason: ShutdownReason): boolean {
		if (reason !== "quit" && reason !== "signal") {
			return false;
		}
		if (!this.isWriter()) {
			this.heldRecord = null;
			return false;
		}
		try {
			rmSync(this.lockFilePath, { force: true });
		} catch {
			// Best-effort cleanup on exit
		}
		this.heldRecord = null;
		return true;
	}
}

/**
 * Serialize concurrent file mutations across both in-process tasks (`pi` `withFileMutationQueue`)
 * and cross-process instances (`proper-lockfile`), ensuring target file exists for `proper-lockfile`.
 */
export async function withProperFileLock<T>(targetPath: string, fn: () => Promise<T> | T): Promise<T> {
	return withFileMutationQueue(targetPath, async () => {
		mkdirSync(dirname(targetPath), { recursive: true });
		const createdPlaceholder = !existsSync(targetPath);
		if (createdPlaceholder) {
			try {
				writeFileSync(targetPath, "", { flag: "wx" });
			} catch {
				// Another process created it concurrently
			}
		}
		let release: (() => Promise<void>) | undefined;
		try {
			release = await lockfile.lock(targetPath, {
				stale: 15_000,
				retries: { retries: 20, minTimeout: 25, maxTimeout: 200 },
			});
		} catch (error) {
			throw new AssistantError("LOCK_TIMEOUT", `获取文件并发锁超时（${targetPath}）：${String(error)}`, {
				cause: error,
			});
		}
		try {
			return await fn();
		} finally {
			if (release) {
				await release();
			}
		}
	});
}

/** Synchronous cross-process file lock wrapper using `proper-lockfile` (`lockSync`) for sync stores. */
export function withProperFileLockSync<T>(targetPath: string, fn: () => T): T {
	mkdirSync(dirname(targetPath), { recursive: true });
	if (!existsSync(targetPath)) {
		try {
			writeFileSync(targetPath, "", { flag: "wx" });
		} catch {
			// Ignore concurrent creation
		}
	}
	let release: (() => void) | undefined;
	for (let attempt = 0; attempt < 25; attempt++) {
		try {
			release = lockfile.lockSync(targetPath, { stale: 15_000 });
			break;
		} catch (error) {
			if (attempt === 24) {
				throw new AssistantError("LOCK_TIMEOUT", `获取同步文件锁超时（${targetPath}）：${String(error)}`, {
					cause: error,
				});
			}
			const sab = new SharedArrayBuffer(4);
			Atomics.wait(new Int32Array(sab), 0, 0, 30);
		}
	}
	try {
		return fn();
	} finally {
		if (release) {
			release();
		}
	}
}

/** Atomically append a single serialized JSON line under `proper-lockfile` synchronization. */
export function appendJsonlWithProperLockSync(filePath: string, record: unknown): void {
	const line = `${JSON.stringify(record)}\n`;
	withProperFileLockSync(filePath, () => {
		appendFileSync(filePath, line, "utf8");
	});
}
