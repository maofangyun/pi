// Cross-process file lock with PID/heartbeat stale-lock takeover and atomic single-line JSONL append (PA-NFR-02).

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

export interface FileLockInfo {
	pid: number;
	hostname: string;
	resource: string;
	acquiredAt: string;
	heartbeatAt: string;
}

export interface FileLockOptions {
	timeoutMs?: number;
	staleMs?: number;
	retryDelayMs?: number;
	pid?: number;
	host?: string;
	nowFn?: () => number;
}

export interface FileLockHandle {
	lockPath: string;
	info: FileLockInfo;
	refreshHeartbeat(): void;
	release(): void;
}

export class FileLockTimeoutError extends Error {
	readonly lockPath: string;
	readonly owner?: FileLockInfo;

	constructor(message: string, lockPath: string, owner?: FileLockInfo) {
		super(message);
		this.name = "FileLockTimeoutError";
		this.lockPath = lockPath;
		this.owner = owner;
	}
}

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 25;

/** Compute canonical lock file path for a protected resource. */
export function getLockFilePath(targetPath: string): string {
	return `${targetPath}.lock`;
}

/** Read lock owner metadata if a lock file currently exists. */
export function readLockOwner(lockPath: string): FileLockInfo | undefined {
	if (!existsSync(lockPath)) return undefined;
	try {
		return JSON.parse(readFileSync(lockPath, "utf8")) as FileLockInfo;
	} catch {
		return undefined;
	}
}

/** Acquire an exclusive cross-process file lock synchronously with stale heartbeat takeover. */
export function acquireFileLockSync(targetPath: string, options: FileLockOptions = {}): FileLockHandle {
	const lockPath = getLockFilePath(targetPath);
	mkdirSync(dirname(lockPath), { recursive: true });

	const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
	const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;
	const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
	const pid = options.pid ?? process.pid;
	const host = options.host ?? hostname();
	const nowFn = options.nowFn ?? Date.now;
	const deadline = nowFn() + timeoutMs;

	while (true) {
		const nowMs = nowFn();
		const iso = new Date(nowMs).toISOString();
		const info: FileLockInfo = {
			pid,
			hostname: host,
			resource: targetPath,
			acquiredAt: iso,
			heartbeatAt: iso,
		};

		try {
			const fd = openSync(lockPath, "wx");
			try {
				writeFileSync(fd, JSON.stringify(info), "utf8");
			} finally {
				closeSync(fd);
			}
			return createLockHandle(lockPath, info, nowFn);
		} catch (error) {
			const code = (error as { code?: string }).code;
			if (code !== "EEXIST") {
				throw error;
			}
		}

		// Inspect existing lock for stale heartbeat takeover.
		const owner = readLockOwner(lockPath);
		if (owner) {
			const hbMs = Date.parse(owner.heartbeatAt);
			if (!Number.isNaN(hbMs) && nowMs - hbMs > staleMs) {
				try {
					rmSync(lockPath, { force: true });
					continue;
				} catch {
					// Another instance raced to clean it up; retry.
				}
			}
		}

		if (nowFn() >= deadline) {
			const ownerDesc = owner
				? `占用实例 PID=${owner.pid} @ ${owner.hostname}（最近心跳 ${owner.heartbeatAt}）`
				: "未知占用实例";
			throw new FileLockTimeoutError(
				`获取跨进程文件锁超时（${timeoutMs}ms）：${targetPath} 正被 ${ownerDesc} 占用，已拒绝写入以防并发损坏。`,
				lockPath,
				owner,
			);
		}

		sleepSync(retryDelayMs);
	}
}

/** Acquire an exclusive cross-process file lock asynchronously with non-blocking backoff. */
export async function acquireFileLock(targetPath: string, options: FileLockOptions = {}): Promise<FileLockHandle> {
	const lockPath = getLockFilePath(targetPath);
	mkdirSync(dirname(lockPath), { recursive: true });

	const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
	const staleMs = options.staleMs ?? DEFAULT_STALE_LOCK_MS;
	const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
	const pid = options.pid ?? process.pid;
	const host = options.host ?? hostname();
	const nowFn = options.nowFn ?? Date.now;
	const deadline = nowFn() + timeoutMs;

	while (true) {
		const nowMs = nowFn();
		const iso = new Date(nowMs).toISOString();
		const info: FileLockInfo = {
			pid,
			hostname: host,
			resource: targetPath,
			acquiredAt: iso,
			heartbeatAt: iso,
		};

		try {
			const fd = openSync(lockPath, "wx");
			try {
				writeFileSync(fd, JSON.stringify(info), "utf8");
			} finally {
				closeSync(fd);
			}
			return createLockHandle(lockPath, info, nowFn);
		} catch (error) {
			const code = (error as { code?: string }).code;
			if (code !== "EEXIST") {
				throw error;
			}
		}

		const owner = readLockOwner(lockPath);
		if (owner) {
			const hbMs = Date.parse(owner.heartbeatAt);
			if (!Number.isNaN(hbMs) && nowMs - hbMs > staleMs) {
				try {
					rmSync(lockPath, { force: true });
					continue;
				} catch {
					// Another instance raced; retry.
				}
			}
		}

		if (nowFn() >= deadline) {
			const ownerDesc = owner
				? `占用实例 PID=${owner.pid} @ ${owner.hostname}（最近心跳 ${owner.heartbeatAt}）`
				: "未知占用实例";
			throw new FileLockTimeoutError(
				`获取跨进程文件锁超时（${timeoutMs}ms）：${targetPath} 正被 ${ownerDesc} 占用，已拒绝写入以防并发损坏。`,
				lockPath,
				owner,
			);
		}

		await new Promise((r) => setTimeout(r, retryDelayMs));
	}
}

/** Run an async critical section protected by a cross-process file lock. */
export async function withFileLock<T>(
	targetPath: string,
	fn: (handle: FileLockHandle) => Promise<T> | T,
	options?: FileLockOptions,
): Promise<T> {
	const handle = await acquireFileLock(targetPath, options);
	try {
		return await fn(handle);
	} finally {
		handle.release();
	}
}

/** Run a synchronous critical section protected by a cross-process file lock. */
export function withFileLockSync<T>(
	targetPath: string,
	fn: (handle: FileLockHandle) => T,
	options?: FileLockOptions,
): T {
	const handle = acquireFileLockSync(targetPath, options);
	try {
		return fn(handle);
	} finally {
		handle.release();
	}
}

/** Atomically append a single serialized JSON line to a JSONL file under a cross-process file lock. */
export function appendJsonlAtomic(filePath: string, record: unknown, options?: FileLockOptions): void {
	const line = `${JSON.stringify(record)}\n`;
	withFileLockSync(
		filePath,
		() => {
			mkdirSync(dirname(filePath), { recursive: true });
			appendFileSync(filePath, line, "utf8");
		},
		options,
	);
}

function createLockHandle(lockPath: string, info: FileLockInfo, nowFn: () => number): FileLockHandle {
	let released = false;
	return {
		lockPath,
		info,
		refreshHeartbeat() {
			if (released) return;
			info.heartbeatAt = new Date(nowFn()).toISOString();
			writeFileSync(lockPath, JSON.stringify(info), "utf8");
		},
		release() {
			if (released) return;
			released = true;
			try {
				rmSync(lockPath, { force: true });
			} catch {
				// Best-effort cleanup.
			}
		},
	};
}

function sleepSync(ms: number): void {
	if (ms <= 0) return;
	const sab = new SharedArrayBuffer(4);
	const arr = new Int32Array(sab);
	Atomics.wait(arr, 0, 0, ms);
}
