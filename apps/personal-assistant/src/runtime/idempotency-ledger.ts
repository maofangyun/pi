// SQLite-backed side-effect idempotency ledger (`tool_idempotency_ledger`, Section 4.1.4).
// Model-agnostic: never exposes `idempotency_key` to the LLM.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { StateDatabase, ToolIdempotencyLedgerRow, ToolIdempotencyStatus } from "./state-db.ts";

export type ToolIdempotencyMode = "none" | "state_check" | "ledger_only" | "external_key";

export interface BeginSideEffectParams {
	runId: string;
	toolCallId: string;
	toolName: string;
	mode: ToolIdempotencyMode;
	canonicalArgsSha256: string;
	expectedAfterSha256?: string | null;
}

export type BeginSideEffectDecision =
	| { kind: "skip_readonly" }
	| { kind: "proceed"; derivedExternalKey?: string }
	| { kind: "already_succeeded"; row: ToolIdempotencyLedgerRow }
	| { kind: "blocked_uncertain"; row: ToolIdempotencyLedgerRow };

/** Compute SHA-256 hex digest of UTF-8 text or raw Buffer. */
export function sha256Hex(data: string | Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

/** Derive deterministic external idempotency key for Phase-2 `external_key` irreversible writes. */
export function deriveExternalIdempotencyKey(runId: string, toolCallId: string): string {
	return sha256Hex(`${runId}\0${toolCallId}`);
}

/** Check CAS short-circuit for `write` when disk already contains exact target bytes. */
export function checkWriteCasMatches(absPath: string, pendingContent: string | Buffer): boolean {
	if (!existsSync(absPath)) return false;
	try {
		const diskSha = sha256Hex(readFileSync(absPath));
		return diskSha === sha256Hex(pendingContent);
	} catch {
		return false;
	}
}

/** Check CAS short-circuit for `edit` recovery replay against recorded `expected_after_sha256`. */
export function checkEditExpectedHashMatches(absPath: string, expectedAfterSha256: string | null | undefined): boolean {
	if (!expectedAfterSha256 || !existsSync(absPath)) return false;
	try {
		return sha256Hex(readFileSync(absPath)) === expectedAfterSha256;
	} catch {
		return false;
	}
}

/** Check CAS short-circuit for `fs_manage(move | delete)` recovery replay. */
export function checkFsManageCasMatches(params: {
	action: "move" | "delete";
	sourcePath: string;
	destPath?: string;
	expectedAfterSha256?: string | null;
	hasBackupSnapshot?: boolean;
}): boolean {
	if (params.action === "delete") {
		return !existsSync(params.sourcePath) && Boolean(params.hasBackupSnapshot);
	}
	if (!params.destPath || existsSync(params.sourcePath) || !existsSync(params.destPath)) {
		return false;
	}
	if (!params.expectedAfterSha256) return true;
	try {
		return sha256Hex(readFileSync(params.destPath)) === params.expectedAfterSha256;
	} catch {
		return false;
	}
}

/**
 * Persistent SQLite side-effect idempotency coordinator (`state.sqlite` `tool_idempotency_ledger`).
 * Enforces `(run_id, tool_call_id)` uniqueness, refuses auto-replay of crashed `uncertain` rows,
 * and supports explicit human-confirmed replay with CAS short-circuiting.
 */
export class ToolIdempotencyCoordinator {
	private readonly stateDb: StateDatabase;

	constructor(stateDb: StateDatabase) {
		this.stateDb = stateDb;
	}

	/** Check ledger before executing a tool call; inserts `in_flight` row for non-readonly modes. */
	begin(params: BeginSideEffectParams): BeginSideEffectDecision {
		if (params.mode === "none") {
			return { kind: "skip_readonly" };
		}

		const existing = this.stateDb.getToolIdempotency(params.runId, params.toolCallId);
		if (existing) {
			if (existing.status === "succeeded") {
				return { kind: "already_succeeded", row: existing };
			}
			if (existing.status === "uncertain") {
				return { kind: "blocked_uncertain", row: existing };
			}
			// `failed` or stale same-process retry may proceed cleanly.
		}

		this.stateDb.upsertToolIdempotency({
			runId: params.runId,
			toolCallId: params.toolCallId,
			toolName: params.toolName,
			argsSha256: params.canonicalArgsSha256,
			expectedAfterSha256: params.expectedAfterSha256 ?? null,
			status: "in_flight",
		});

		return {
			kind: "proceed",
			derivedExternalKey:
				params.mode === "external_key" ? deriveExternalIdempotencyKey(params.runId, params.toolCallId) : undefined,
		};
	}

	/** Record terminal execution outcome (`succeeded` | `failed`) onto the ledger row. */
	finish(params: {
		runId: string;
		toolCallId: string;
		toolName: string;
		argsSha256: string;
		expectedAfterSha256?: string | null;
		status: Extract<ToolIdempotencyStatus, "succeeded" | "failed">;
		resultRef?: string | null;
	}): ToolIdempotencyLedgerRow {
		return this.stateDb.upsertToolIdempotency({
			runId: params.runId,
			toolCallId: params.toolCallId,
			toolName: params.toolName,
			argsSha256: params.argsSha256,
			expectedAfterSha256: params.expectedAfterSha256 ?? null,
			status: params.status,
			resultRef: params.resultRef ?? null,
		});
	}

	/** Convert any crashed `in_flight` rows into `uncertain` on startup/recovery (never auto-replay). */
	convergeInFlightOnStartup(runId?: string): number {
		return this.stateDb.convergeInFlightIdempotencyToUncertain(runId);
	}

	/** List unresolved `uncertain` side-effect entries for a crashed runId. */
	listUncertainForRun(runId: string): ToolIdempotencyLedgerRow[] {
		return this.stateDb.listToolIdempotencyByRun(runId).filter((r) => r.status === "uncertain");
	}
}
