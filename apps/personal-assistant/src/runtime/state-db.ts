// Runtime SQLite database (`state/state.sqlite`) in WAL mode + busy_timeout=5000,
// covering sessions, leases, task_runs, M1 candidates/mutations, distill queue/watermarks, flags, and recovery.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AssistantError } from "../errors.ts";
import { computeProjectIdentity } from "./path-utils.ts";
import type { ProcessLivenessChecker } from "./writer-lock.ts";
import { isProcessAlive } from "./writer-lock.ts";

export interface SessionRow {
	sessionId: string;
	projectKey: string | null;
	projectLabel: string | null;
	title: string | null;
	createdAt: string;
	updatedAt: string;
	archivedAt: string | null;
}

export interface ActiveSessionLeaseRow {
	sessionId: string;
	pid: number;
	startedAt: string;
	updatedAt: string;
}

export interface TaskRunRow {
	runId: string;
	sessionId: string;
	parentRunId: string | null;
	activeTaskId: string | null;
	status: string;
	endReason: string | null;
	ownerPid: number;
	ownerStartedAt: string;
	iterations: number;
	activeDurationMs: number;
	tokensUsed: number;
	costCny: number;
	tainted: boolean;
	checkpointJson: string | null;
	createdAt: string;
	endedAt: string | null;
}

export interface ProfileCandidateRow {
	candidateId: string;
	slotKey: string;
	normalizedContent: string;
	content: string;
	scope: string | null;
	backstory: string | null;
	distinctSessions: number;
	sessionIds: string[];
	evidenceQuotes: Array<{ quote: string; session_id: string | null }>;
	firstSeenAt: string;
	lastSeenAt: string;
	status: "pending" | "promoted" | "closed" | "suppressed";
}

export interface ProfileMutationRow {
	mutationId: string;
	slotKey: string;
	itemId: string;
	op: "ADD" | "UPDATE" | "DELETE";
	beforeJson: string | null;
	afterJson: string | null;
	archiveId: string | null;
	sourceCandidateId: string | null;
	sourceSessionId: string | null;
	implicitCorrection: boolean;
	undoneAt: string | null;
	createdAt: string;
}

export type DistillJobType = "profile_extract" | "episode_distill";
export type DistillJobStatus = "pending" | "running" | "done" | "failed";

export interface DistillJobRow {
	jobId: string;
	sessionId: string;
	startEntryId: string;
	endEntryId: string;
	jobType: DistillJobType;
	status: DistillJobStatus;
	retryCount: number;
	rateLimitBackoffUntil: string | null;
	rateLimitSince: string | null;
	lastError: string | null;
	createdAt: string;
	updatedAt: string;
}

export type WatermarkPipeline = "m1_profile" | "m2_episode";

export interface DistillWatermarkRow {
	sessionId: string;
	pipeline: WatermarkPipeline;
	branchLeafId: string;
	reviewedEntries: string[];
	skipReason: string | null;
	updatedAt: string;
}

export type ToolIdempotencyStatus = "in_flight" | "succeeded" | "failed" | "uncertain";

export interface ToolIdempotencyLedgerRow {
	runId: string;
	toolCallId: string;
	toolName: string;
	argsSha256: string;
	expectedAfterSha256: string | null;
	status: ToolIdempotencyStatus;
	resultRef: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface ApprovalAuditRow {
	ticketId: string;
	schemaVersion: number;
	runId: string;
	sessionId: string;
	policyVersion: string;
	toolName: string;
	targetScope: string;
	canonicalArgsSha256: string;
	triggerSource: string;
	decision: string;
	userReason: string | null;
	waitDurationMs: number;
	preStateSha256: string | null;
	commandPreview: string | null;
	affectedPathsJson: string | null;
	createdAt: string;
}

export interface McpSnapshotRow {
	serverName: string;
	schemaVersion: number;
	version: string;
	transport: string;
	description: string;
	schemaSha256: string;
	toolsJson: string;
	searchKeywordsJson: string;
	trustedReadOnly: boolean;
	reviewedAt: string;
	revokedAt: string | null;
	revokedReason: string | null;
	updatedAt: string;
}

export interface McpToolPermissionRow {
	serverName: string;
	toolName: string;
	riskLevel: "readonly" | "reversible_write" | "high_impact";
	sidecarPolicy: "skip" | "conditional" | "always";
	originalSchemaSha256: string;
	updatedAt: string;
}

const STATE_DB_DDL = `
CREATE TABLE IF NOT EXISTS sessions (
	session_id    TEXT PRIMARY KEY,
	project_key   TEXT,
	project_label TEXT,
	title         TEXT,
	created_at    TEXT NOT NULL,
	updated_at    TEXT NOT NULL,
	archived_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_key, archived_at, updated_at DESC);

CREATE TABLE IF NOT EXISTS active_sessions (
	session_id TEXT NOT NULL,
	pid        INTEGER NOT NULL,
	started_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (session_id, pid)
);

CREATE TABLE IF NOT EXISTS task_runs (
	run_id             TEXT PRIMARY KEY,
	session_id         TEXT NOT NULL,
	parent_run_id      TEXT,
	active_task_id     TEXT,
	status             TEXT NOT NULL,
	end_reason         TEXT,
	owner_pid          INTEGER NOT NULL,
	owner_started_at   TEXT NOT NULL,
	iterations         INTEGER NOT NULL DEFAULT 0,
	active_duration_ms INTEGER NOT NULL DEFAULT 0,
	tokens_used        INTEGER NOT NULL DEFAULT 0,
	cost_cny           REAL NOT NULL DEFAULT 0.0,
	tainted            INTEGER NOT NULL DEFAULT 0,
	checkpoint_json    TEXT,
	created_at         TEXT NOT NULL,
	ended_at           TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_runs_session ON task_runs(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_runs_status ON task_runs(status);

CREATE TABLE IF NOT EXISTS profile_candidates (
	candidate_id         TEXT PRIMARY KEY,
	slot_key             TEXT NOT NULL,
	normalized_content   TEXT NOT NULL,
	content              TEXT NOT NULL,
	scope                TEXT,
	backstory            TEXT,
	distinct_sessions    INTEGER NOT NULL DEFAULT 1,
	session_ids_json     TEXT NOT NULL,
	evidence_quotes_json TEXT NOT NULL,
	first_seen_at        TEXT NOT NULL,
	last_seen_at         TEXT NOT NULL,
	status               TEXT NOT NULL DEFAULT 'pending'
);
CREATE INDEX IF NOT EXISTS idx_profile_candidates_slot ON profile_candidates(slot_key, status, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS profile_mutations (
	mutation_id         TEXT PRIMARY KEY,
	slot_key            TEXT NOT NULL,
	item_id             TEXT NOT NULL,
	op                  TEXT NOT NULL,
	before_json         TEXT,
	after_json          TEXT,
	archive_id          TEXT,
	source_candidate_id TEXT,
	source_session_id   TEXT,
	implicit_correction INTEGER NOT NULL DEFAULT 0,
	undone_at           TEXT,
	created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_profile_mutations_created ON profile_mutations(created_at DESC);

CREATE TABLE IF NOT EXISTS distill_jobs (
	job_id                   TEXT PRIMARY KEY,
	session_id               TEXT NOT NULL,
	start_entry_id           TEXT NOT NULL,
	end_entry_id             TEXT NOT NULL,
	job_type                 TEXT NOT NULL,
	status                   TEXT NOT NULL DEFAULT 'pending',
	retry_count              INTEGER NOT NULL DEFAULT 0,
	rate_limit_backoff_until TEXT,
	rate_limit_since         TEXT,
	last_error               TEXT,
	created_at               TEXT NOT NULL,
	updated_at               TEXT NOT NULL,
	UNIQUE(session_id, start_entry_id, end_entry_id, job_type)
);
CREATE INDEX IF NOT EXISTS idx_distill_jobs_status ON distill_jobs(status, created_at ASC);

CREATE TABLE IF NOT EXISTS distill_watermarks (
	session_id            TEXT NOT NULL,
	pipeline              TEXT NOT NULL,
	branch_leaf_id        TEXT NOT NULL,
	reviewed_entries_json TEXT NOT NULL,
	skip_reason           TEXT,
	updated_at            TEXT NOT NULL,
	PRIMARY KEY (session_id, pipeline)
);

CREATE TABLE IF NOT EXISTS runtime_flags (
	flag_key   TEXT PRIMARY KEY,
	flag_value TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_ledger (
	idempotency_key TEXT PRIMARY KEY,
	run_id          TEXT NOT NULL,
	tool_name       TEXT NOT NULL,
	result_summary  TEXT,
	created_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hook_script_hashes (
	script_path TEXT PRIMARY KEY,
	sha256      TEXT NOT NULL,
	approved_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_idempotency_ledger (
	run_id                TEXT NOT NULL,
	tool_call_id          TEXT NOT NULL,
	tool_name             TEXT NOT NULL,
	args_sha256           TEXT NOT NULL,
	expected_after_sha256 TEXT,
	status                TEXT NOT NULL,
	result_ref            TEXT,
	created_at            TEXT NOT NULL,
	updated_at            TEXT NOT NULL,
	PRIMARY KEY (run_id, tool_call_id)
);
CREATE INDEX IF NOT EXISTS idx_tool_idempotency_status ON tool_idempotency_ledger(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS approval_audits (
	ticket_id             TEXT PRIMARY KEY,
	schema_version        INTEGER NOT NULL DEFAULT 1,
	run_id                TEXT NOT NULL,
	session_id            TEXT NOT NULL,
	policy_version        TEXT NOT NULL,
	tool_name             TEXT NOT NULL,
	target_scope          TEXT NOT NULL,
	canonical_args_sha256 TEXT NOT NULL,
	trigger_source        TEXT NOT NULL,
	decision              TEXT NOT NULL,
	user_reason           TEXT,
	wait_duration_ms      INTEGER NOT NULL DEFAULT 0,
	pre_state_sha256      TEXT,
	command_preview       TEXT,
	affected_paths_json   TEXT,
	created_at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_approval_audits_run ON approval_audits(run_id, created_at ASC);

CREATE TABLE IF NOT EXISTS mcp_snapshots (
	server_name          TEXT PRIMARY KEY,
	schema_version       INTEGER NOT NULL DEFAULT 1,
	version              TEXT NOT NULL,
	transport            TEXT NOT NULL,
	description          TEXT NOT NULL DEFAULT '',
	schema_sha256        TEXT NOT NULL,
	tools_json           TEXT NOT NULL,
	search_keywords_json TEXT NOT NULL DEFAULT '[]',
	trusted_read_only    INTEGER NOT NULL DEFAULT 0,
	reviewed_at          TEXT NOT NULL,
	revoked_at           TEXT,
	revoked_reason       TEXT,
	updated_at           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_tool_permissions (
	server_name            TEXT NOT NULL,
	tool_name              TEXT NOT NULL,
	risk_level             TEXT NOT NULL,
	sidecar_policy         TEXT NOT NULL,
	original_schema_sha256 TEXT NOT NULL,
	updated_at             TEXT NOT NULL,
	PRIMARY KEY (server_name, tool_name)
);
`;

/** Runtime WAL SQLite store coordinating multi-instance state, queues, watermarks, leases, and checkpoints. */
export class StateDatabase {
	private readonly dbPath: string;
	private db: DatabaseSync;
	private closed = false;

	constructor(dbPath: string) {
		this.dbPath = dbPath;
		mkdirSync(dirname(dbPath), { recursive: true });
		try {
			this.db = this.openAndInit(dbPath);
		} catch (error) {
			throw new AssistantError("INDEX_CORRUPTED", `打开运行态数据库失败（${dbPath}）：${String(error)}`, {
				cause: error,
			});
		}
	}

	private openAndInit(dbPath: string): DatabaseSync {
		const db = new DatabaseSync(dbPath);
		try {
			db.exec("PRAGMA journal_mode = WAL;");
			db.exec("PRAGMA busy_timeout = 5000;");
			db.exec("PRAGMA synchronous = NORMAL;");
			db.exec("PRAGMA foreign_keys = ON;");
			db.exec(STATE_DB_DDL);
			return db;
		} catch (error) {
			try {
				db.close();
			} catch {
				// Best-effort handle release on Windows before rethrowing
			}
			throw error;
		}
	}

	getDbPath(): string {
		return this.dbPath;
	}

	/** Raw DatabaseSync handle for advanced transactional queries within personal-assistant runtime. */
	getRawDb(): DatabaseSync {
		return this.db;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}

	/** Run `PRAGMA integrity_check` to verify SQLite page & index health (used by `/doctor`). */
	checkIntegrity(): { ok: boolean; details: string[] } {
		try {
			const rows = this.db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check?: string }>;
			const details = rows.map((r) => String(r.integrity_check ?? ""));
			const ok = details.length === 1 && details[0]?.toLowerCase() === "ok";
			return { ok, details };
		} catch (error) {
			return { ok: false, details: [error instanceof Error ? error.message : String(error)] };
		}
	}

	// -------------------------------------------------------------------------
	// 1. Sessions & Active Leases
	// -------------------------------------------------------------------------

	upsertSession(input: {
		sessionId: string;
		projectKey: string | null;
		projectLabel?: string | null;
		title?: string | null;
		now?: string;
	}): SessionRow {
		const now = input.now ?? new Date().toISOString();
		const existing = this.getSession(input.sessionId);
		if (existing) {
			const title = input.title !== undefined ? input.title : existing.title;
			const projectKey = input.projectKey !== undefined ? input.projectKey : existing.projectKey;
			const projectLabel = input.projectLabel !== undefined ? input.projectLabel : existing.projectLabel;
			this.db
				.prepare(
					`UPDATE sessions SET project_key = ?, project_label = ?, title = ?, updated_at = ? WHERE session_id = ?`,
				)
				.run(projectKey, projectLabel ?? null, title ?? null, now, input.sessionId);
			return {
				...existing,
				projectKey,
				projectLabel: projectLabel ?? null,
				title: title ?? null,
				updatedAt: now,
			};
		}
		this.db
			.prepare(
				`INSERT INTO sessions(session_id, project_key, project_label, title, created_at, updated_at, archived_at)
				 VALUES (?, ?, ?, ?, ?, ?, NULL)`,
			)
			.run(input.sessionId, input.projectKey, input.projectLabel ?? null, input.title ?? null, now, now);
		return {
			sessionId: input.sessionId,
			projectKey: input.projectKey,
			projectLabel: input.projectLabel ?? null,
			title: input.title ?? null,
			createdAt: now,
			updatedAt: now,
			archivedAt: null,
		};
	}

	getSession(sessionId: string): SessionRow | undefined {
		const row = this.db.prepare(`SELECT * FROM sessions WHERE session_id = ?`).get(sessionId) as
			| Record<string, unknown>
			| undefined;
		return row ? mapSessionRow(row) : undefined;
	}

	listSessions(
		filter: {
			projectKey?: string | null;
			includeNullProject?: boolean;
			query?: string;
			archivedMode?: "active_only" | "archived_only" | "all";
		} = {},
	): SessionRow[] {
		const clauses: string[] = [];
		const params: Array<string | number | null> = [];
		const mode = filter.archivedMode ?? "active_only";
		if (mode === "active_only") {
			clauses.push("archived_at IS NULL");
		} else if (mode === "archived_only") {
			clauses.push("archived_at IS NOT NULL");
		}
		if (filter.projectKey !== undefined) {
			if (filter.projectKey === null) {
				clauses.push("project_key IS NULL");
			} else if (filter.includeNullProject) {
				clauses.push("(project_key = ? OR project_key IS NULL)");
				params.push(filter.projectKey);
			} else {
				clauses.push("project_key = ?");
				params.push(filter.projectKey);
			}
		}
		if (filter.query && filter.query.trim().length > 0) {
			const pat = `%${filter.query.trim()}%`;
			clauses.push("(session_id LIKE ? OR COALESCE(title, '') LIKE ? OR COALESCE(project_label, '') LIKE ?)");
			params.push(pat, pat, pat);
		}
		const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.db
			.prepare(`SELECT * FROM sessions ${whereSql} ORDER BY updated_at DESC`)
			.all(...params) as Array<Record<string, unknown>>;
		return rows.map(mapSessionRow);
	}

	setSessionArchived(sessionId: string, archived: boolean, now = new Date().toISOString()): boolean {
		const res = this.db
			.prepare(`UPDATE sessions SET archived_at = ?, updated_at = ? WHERE session_id = ?`)
			.run(archived ? now : null, now, sessionId);
		return Number(res.changes) > 0;
	}

	registerActiveSessionLease(sessionId: string, pid: number, startedAt: string, now = new Date().toISOString()): void {
		this.db
			.prepare(
				`INSERT INTO active_sessions(session_id, pid, started_at, updated_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(session_id, pid) DO UPDATE SET started_at = excluded.started_at, updated_at = excluded.updated_at`,
			)
			.run(sessionId, pid, startedAt, now);
	}

	unregisterActiveSessionLease(sessionId: string, pid: number): void {
		this.db.prepare(`DELETE FROM active_sessions WHERE session_id = ? AND pid = ?`).run(sessionId, pid);
	}

	unregisterAllLeasesForPid(pid: number): void {
		this.db.prepare(`DELETE FROM active_sessions WHERE pid = ?`).run(pid);
	}

	/** Clean stale leases belonging to crashed processes and return remaining live leases. */
	pruneDeadLeases(isAlive: ProcessLivenessChecker = isProcessAlive): ActiveSessionLeaseRow[] {
		const rows = this.db.prepare(`SELECT * FROM active_sessions`).all() as Array<Record<string, unknown>>;
		const live: ActiveSessionLeaseRow[] = [];
		for (const raw of rows) {
			const lease: ActiveSessionLeaseRow = {
				sessionId: String(raw.session_id),
				pid: Number(raw.pid),
				startedAt: String(raw.started_at),
				updatedAt: String(raw.updated_at),
			};
			if (isAlive(lease.pid, lease.startedAt)) {
				live.push(lease);
			} else {
				this.unregisterActiveSessionLease(lease.sessionId, lease.pid);
			}
		}
		return live;
	}

	getLiveSessionLeases(sessionId: string, isAlive: ProcessLivenessChecker = isProcessAlive): ActiveSessionLeaseRow[] {
		this.pruneDeadLeases(isAlive);
		const rows = this.db.prepare(`SELECT * FROM active_sessions WHERE session_id = ?`).all(sessionId) as Array<
			Record<string, unknown>
		>;
		return rows.map((raw) => ({
			sessionId: String(raw.session_id),
			pid: Number(raw.pid),
			startedAt: String(raw.started_at),
			updatedAt: String(raw.updated_at),
		}));
	}

	/** Cascade-clean session records in state.sqlite on `/sessions delete` while preserving candidates, mutations & approval_audits! */
	deleteSessionStateRecords(sessionId: string): void {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			// Delete tool_idempotency_ledger & legacy idempotency_ledger rows tied to this session's runs;
			// STRICTLY preserve approval_audits (Section 2.1 cross-session audit ledger).
			this.db
				.prepare(
					`DELETE FROM tool_idempotency_ledger WHERE run_id IN (SELECT run_id FROM task_runs WHERE session_id = ?)`,
				)
				.run(sessionId);
			this.db
				.prepare(
					`DELETE FROM idempotency_ledger WHERE run_id IN (SELECT run_id FROM task_runs WHERE session_id = ?)`,
				)
				.run(sessionId);
			this.db.prepare(`DELETE FROM active_sessions WHERE session_id = ?`).run(sessionId);
			this.db.prepare(`DELETE FROM task_runs WHERE session_id = ?`).run(sessionId);
			this.db.prepare(`DELETE FROM distill_jobs WHERE session_id = ?`).run(sessionId);
			this.db.prepare(`DELETE FROM distill_watermarks WHERE session_id = ?`).run(sessionId);
			this.db.prepare(`DELETE FROM sessions WHERE session_id = ?`).run(sessionId);

			// Clear dangling session quote pointers in profile_candidates WITHOUT decrementing distinct_sessions
			const cands = this.db
				.prepare(`SELECT candidate_id, evidence_quotes_json FROM profile_candidates`)
				.all() as Array<{
				candidate_id: string;
				evidence_quotes_json: string;
			}>;
			for (const c of cands) {
				try {
					const quotes = JSON.parse(c.evidence_quotes_json) as Array<{ quote: string; session_id: string | null }>;
					let modified = false;
					const cleaned = quotes.map((q) => {
						if (q.session_id === sessionId) {
							modified = true;
							return { quote: q.quote, session_id: null };
						}
						return q;
					});
					if (modified) {
						this.db
							.prepare(`UPDATE profile_candidates SET evidence_quotes_json = ? WHERE candidate_id = ?`)
							.run(JSON.stringify(cleaned), c.candidate_id);
					}
				} catch {
					// Ignore malformed legacy json
				}
			}

			// Nullify dangling source_session_id in profile_mutations while preserving the 20-item undo chain
			this.db
				.prepare(`UPDATE profile_mutations SET source_session_id = NULL WHERE source_session_id = ?`)
				.run(sessionId);

			this.db.exec("COMMIT");
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	// -------------------------------------------------------------------------
	// 2. TaskRuns
	// -------------------------------------------------------------------------

	upsertTaskRun(row: TaskRunRow): void {
		this.db
			.prepare(
				`INSERT INTO task_runs(
					run_id, session_id, parent_run_id, active_task_id, status, end_reason,
					owner_pid, owner_started_at, iterations, active_duration_ms, tokens_used,
					cost_cny, tainted, checkpoint_json, created_at, ended_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(run_id) DO UPDATE SET
					parent_run_id = excluded.parent_run_id,
					active_task_id = excluded.active_task_id,
					status = excluded.status,
					end_reason = excluded.end_reason,
					iterations = excluded.iterations,
					active_duration_ms = excluded.active_duration_ms,
					tokens_used = excluded.tokens_used,
					cost_cny = excluded.cost_cny,
					tainted = excluded.tainted,
					checkpoint_json = excluded.checkpoint_json,
					ended_at = excluded.ended_at`,
			)
			.run(
				row.runId,
				row.sessionId,
				row.parentRunId,
				row.activeTaskId,
				row.status,
				row.endReason,
				row.ownerPid,
				row.ownerStartedAt,
				row.iterations,
				row.activeDurationMs,
				row.tokensUsed,
				row.costCny,
				row.tainted ? 1 : 0,
				row.checkpointJson,
				row.createdAt,
				row.endedAt,
			);
	}

	getTaskRun(runId: string): TaskRunRow | undefined {
		const raw = this.db.prepare(`SELECT * FROM task_runs WHERE run_id = ?`).get(runId) as
			| Record<string, unknown>
			| undefined;
		return raw ? mapTaskRunRow(raw) : undefined;
	}

	listNonTerminalTaskRuns(): TaskRunRow[] {
		const rows = this.db
			.prepare(`SELECT * FROM task_runs WHERE status IN ('running', 'waiting_for_approval') ORDER BY created_at ASC`)
			.all() as Array<Record<string, unknown>>;
		return rows.map(mapTaskRunRow);
	}

	listTaskRunsBySession(sessionId: string): TaskRunRow[] {
		const rows = this.db
			.prepare(`SELECT * FROM task_runs WHERE session_id = ? ORDER BY created_at ASC`)
			.all(sessionId) as Array<Record<string, unknown>>;
		return rows.map(mapTaskRunRow);
	}

	// -------------------------------------------------------------------------
	// 3. Runtime Flags (e.g. persistent `/memory off|on`)
	// -------------------------------------------------------------------------

	getRuntimeFlag(key: string): string | undefined {
		const row = this.db.prepare(`SELECT flag_value FROM runtime_flags WHERE flag_key = ?`).get(key) as
			| { flag_value?: string }
			| undefined;
		return row?.flag_value;
	}

	setRuntimeFlag(key: string, value: string, now = new Date().toISOString()): void {
		this.db
			.prepare(
				`INSERT INTO runtime_flags(flag_key, flag_value, updated_at) VALUES (?, ?, ?)
				 ON CONFLICT(flag_key) DO UPDATE SET flag_value = excluded.flag_value, updated_at = excluded.updated_at`,
			)
			.run(key, value, now);
	}

	isMemoryEnabled(): boolean {
		return this.getRuntimeFlag("memory_enabled") !== "false";
	}

	setMemoryEnabled(enabled: boolean, now = new Date().toISOString()): void {
		this.setRuntimeFlag("memory_enabled", enabled ? "true" : "false", now);
	}

	// -------------------------------------------------------------------------
	// 4. Distill Jobs & Watermarks (M1 & M2 shared queue, separate watermarks)
	// -------------------------------------------------------------------------

	enqueueDistillJob(input: {
		jobId: string;
		sessionId: string;
		startEntryId: string;
		endEntryId: string;
		jobType: DistillJobType;
		now?: string;
	}): { enqueued: boolean; job: DistillJobRow } {
		const now = input.now ?? new Date().toISOString();
		const res = this.db
			.prepare(
				`INSERT OR IGNORE INTO distill_jobs(
					job_id, session_id, start_entry_id, end_entry_id, job_type,
					status, retry_count, rate_limit_backoff_until, rate_limit_since, last_error, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, NULL, ?, ?)`,
			)
			.run(input.jobId, input.sessionId, input.startEntryId, input.endEntryId, input.jobType, now, now);

		const existing = this.db
			.prepare(
				`SELECT * FROM distill_jobs WHERE session_id = ? AND start_entry_id = ? AND end_entry_id = ? AND job_type = ?`,
			)
			.get(input.sessionId, input.startEntryId, input.endEntryId, input.jobType) as Record<string, unknown>;

		return {
			enqueued: Number(res.changes) > 0,
			job: mapDistillJobRow(existing),
		};
	}

	listDistillJobs(
		filter: { status?: DistillJobStatus; jobType?: DistillJobType; sessionId?: string } = {},
	): DistillJobRow[] {
		const clauses: string[] = [];
		const params: string[] = [];
		if (filter.status) {
			clauses.push("status = ?");
			params.push(filter.status);
		}
		if (filter.jobType) {
			clauses.push("job_type = ?");
			params.push(filter.jobType);
		}
		if (filter.sessionId) {
			clauses.push("session_id = ?");
			params.push(filter.sessionId);
		}
		const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.db
			.prepare(`SELECT * FROM distill_jobs ${whereSql} ORDER BY created_at ASC`)
			.all(...params) as Array<Record<string, unknown>>;
		return rows.map(mapDistillJobRow);
	}

	claimNextReadyDistillJob(nowIso = new Date().toISOString()): DistillJobRow | undefined {
		const row = this.db
			.prepare(
				`SELECT * FROM distill_jobs
				 WHERE status = 'pending'
				   AND (rate_limit_backoff_until IS NULL OR rate_limit_backoff_until <= ?)
				 ORDER BY created_at ASC
				 LIMIT 1`,
			)
			.get(nowIso) as Record<string, unknown> | undefined;
		if (!row) return undefined;
		const job = mapDistillJobRow(row);
		this.db
			.prepare(`UPDATE distill_jobs SET status = 'running', updated_at = ? WHERE job_id = ?`)
			.run(nowIso, job.jobId);
		return { ...job, status: "running", updatedAt: nowIso };
	}

	completeDistillJob(jobId: string, nowIso = new Date().toISOString()): void {
		this.db
			.prepare(
				`UPDATE distill_jobs
				 SET status = 'done', rate_limit_backoff_until = NULL, rate_limit_since = NULL, last_error = NULL, updated_at = ?
				 WHERE job_id = ?`,
			)
			.run(nowIso, jobId);
	}

	/**
	 * Record a business failure on a distill job: increments `retry_count` up to `maxRetries` (default 3),
	 * transitioning to `failed` dead-letter status once `retry_count >= maxRetries`.
	 */
	failDistillJobBusiness(jobId: string, errorMsg: string, maxRetries = 3, nowMs = Date.now()): DistillJobStatus {
		const row = this.db.prepare(`SELECT * FROM distill_jobs WHERE job_id = ?`).get(jobId) as
			| Record<string, unknown>
			| undefined;
		if (!row) return "failed";
		const nextRetry = Number(row.retry_count ?? 0) + 1;
		const nowIso = new Date(nowMs).toISOString();
		if (nextRetry >= maxRetries) {
			this.db
				.prepare(
					`UPDATE distill_jobs SET status = 'failed', retry_count = ?, last_error = ?, updated_at = ? WHERE job_id = ?`,
				)
				.run(nextRetry, errorMsg, nowIso, jobId);
			return "failed";
		}
		const backoffUntil = new Date(nowMs + Math.min(30_000, 1000 * 2 ** nextRetry)).toISOString();
		this.db
			.prepare(
				`UPDATE distill_jobs
				 SET status = 'pending', retry_count = ?, rate_limit_backoff_until = ?, last_error = ?, updated_at = ?
				 WHERE job_id = ?`,
			)
			.run(nextRetry, backoffUntil, errorMsg, nowIso, jobId);
		return "pending";
	}

	/**
	 * Defer a distill job due to foreground LLM yield or HTTP 429 WITHOUT incrementing `retry_count`!
	 * Returns `{ throttledOverWindow: true }` if continuously throttled longer than `maxWindowMs` (default 30m).
	 */
	deferDistillJobForRateLimitOrYield(
		jobId: string,
		backoffMs: number,
		reason: string,
		nowMs = Date.now(),
		maxWindowMs = 30 * 60_000,
	): { throttledOverWindow: boolean; rateLimitSince: string; backoffUntil: string } {
		const row = this.db.prepare(`SELECT * FROM distill_jobs WHERE job_id = ?`).get(jobId) as
			| Record<string, unknown>
			| undefined;
		const nowIso = new Date(nowMs).toISOString();
		const existingSince = typeof row?.rate_limit_since === "string" ? row.rate_limit_since : nowIso;
		const sinceMs = Date.parse(existingSince);
		const elapsed = Number.isNaN(sinceMs) ? 0 : nowMs - sinceMs;
		const backoffUntil = new Date(nowMs + Math.max(200, backoffMs)).toISOString();

		this.db
			.prepare(
				`UPDATE distill_jobs
				 SET status = 'pending', rate_limit_backoff_until = ?, rate_limit_since = ?, last_error = ?, updated_at = ?
				 WHERE job_id = ?`,
			)
			.run(backoffUntil, existingSince, reason, nowIso, jobId);

		return {
			throttledOverWindow: elapsed >= maxWindowMs,
			rateLimitSince: existingSince,
			backoffUntil,
		};
	}

	retryFailedDistillJobs(nowIso = new Date().toISOString()): number {
		const res = this.db
			.prepare(
				`UPDATE distill_jobs
				 SET status = 'pending', retry_count = 0, rate_limit_backoff_until = NULL, rate_limit_since = NULL, updated_at = ?
				 WHERE status = 'failed'`,
			)
			.run(nowIso);
		return Number(res.changes);
	}

	clearFailedDistillJobs(): number {
		const res = this.db.prepare(`DELETE FROM distill_jobs WHERE status = 'failed'`).run();
		return Number(res.changes);
	}

	/** Aggregate `distill_jobs` counts by status for `/doctor` health reporting. */
	getDistillQueueStats(): { pending: number; running: number; done: number; failed: number } {
		const rows = this.db.prepare(`SELECT status, COUNT(*) AS cnt FROM distill_jobs GROUP BY status`).all() as Array<{
			status: string;
			cnt: number;
		}>;
		const stats = { pending: 0, running: 0, done: 0, failed: 0 };
		for (const r of rows) {
			if (r.status === "pending") stats.pending = Number(r.cnt);
			else if (r.status === "running") stats.running = Number(r.cnt);
			else if (r.status === "done") stats.done = Number(r.cnt);
			else if (r.status === "failed") stats.failed = Number(r.cnt);
		}
		return stats;
	}

	/** Inherit `m1_profile` and `m2_episode` reviewed watermarks from parent session on `/fork`! */
	inheritWatermarksOnFork(parentSessionId: string, childSessionId: string, nowIso = new Date().toISOString()): void {
		for (const pipeline of ["m1_profile", "m2_episode"] as const) {
			const parentWm = this.getWatermark(parentSessionId, pipeline);
			if (!parentWm) continue;
			this.upsertWatermark({
				sessionId: childSessionId,
				pipeline,
				branchLeafId: parentWm.branchLeafId,
				reviewedEntries: parentWm.reviewedEntries,
				skipReason: parentWm.skipReason,
				now: nowIso,
			});
		}
	}

	getWatermark(sessionId: string, pipeline: WatermarkPipeline): DistillWatermarkRow | undefined {
		const raw = this.db
			.prepare(`SELECT * FROM distill_watermarks WHERE session_id = ? AND pipeline = ?`)
			.get(sessionId, pipeline) as Record<string, unknown> | undefined;
		if (!raw) return undefined;
		return {
			sessionId: String(raw.session_id),
			pipeline: raw.pipeline as WatermarkPipeline,
			branchLeafId: String(raw.branch_leaf_id),
			reviewedEntries: parseStringArrayJson(raw.reviewed_entries_json),
			skipReason: typeof raw.skip_reason === "string" ? raw.skip_reason : null,
			updatedAt: String(raw.updated_at),
		};
	}

	upsertWatermark(input: {
		sessionId: string;
		pipeline: WatermarkPipeline;
		branchLeafId: string;
		reviewedEntries: readonly string[];
		skipReason?: string | null;
		now?: string;
	}): DistillWatermarkRow {
		const now = input.now ?? new Date().toISOString();
		const existing = this.getWatermark(input.sessionId, input.pipeline);
		const mergedSet = new Set<string>(existing?.reviewedEntries ?? []);
		for (const id of input.reviewedEntries) {
			if (id) mergedSet.add(id);
		}
		if (input.branchLeafId) {
			mergedSet.add(input.branchLeafId);
		}
		const mergedList = [...mergedSet];
		const leafId = input.branchLeafId || existing?.branchLeafId || "";
		const skipReason = input.skipReason !== undefined ? input.skipReason : (existing?.skipReason ?? null);

		this.db
			.prepare(
				`INSERT INTO distill_watermarks(session_id, pipeline, branch_leaf_id, reviewed_entries_json, skip_reason, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(session_id, pipeline) DO UPDATE SET
					branch_leaf_id = excluded.branch_leaf_id,
					reviewed_entries_json = excluded.reviewed_entries_json,
					skip_reason = excluded.skip_reason,
					updated_at = excluded.updated_at`,
			)
			.run(input.sessionId, input.pipeline, leafId, JSON.stringify(mergedList), skipReason, now);

		return {
			sessionId: input.sessionId,
			pipeline: input.pipeline,
			branchLeafId: leafId,
			reviewedEntries: mergedList,
			skipReason,
			updatedAt: now,
		};
	}

	// -------------------------------------------------------------------------
	// 5. M1 Profile Candidates & Mutations (20-item reverse snapshot retention)
	// -------------------------------------------------------------------------

	upsertProfileCandidate(row: ProfileCandidateRow): void {
		this.db
			.prepare(
				`INSERT INTO profile_candidates(
					candidate_id, slot_key, normalized_content, content, scope, backstory,
					distinct_sessions, session_ids_json, evidence_quotes_json, first_seen_at, last_seen_at, status
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(candidate_id) DO UPDATE SET
					normalized_content = excluded.normalized_content,
					content = excluded.content,
					scope = excluded.scope,
					backstory = excluded.backstory,
					distinct_sessions = excluded.distinct_sessions,
					session_ids_json = excluded.session_ids_json,
					evidence_quotes_json = excluded.evidence_quotes_json,
					last_seen_at = excluded.last_seen_at,
					status = excluded.status`,
			)
			.run(
				row.candidateId,
				row.slotKey,
				row.normalizedContent,
				row.content,
				row.scope,
				row.backstory,
				row.distinctSessions,
				JSON.stringify(row.sessionIds),
				JSON.stringify(row.evidenceQuotes),
				row.firstSeenAt,
				row.lastSeenAt,
				row.status,
			);
	}

	listProfileCandidates(
		filter: { slotKey?: string; status?: ProfileCandidateRow["status"] } = {},
	): ProfileCandidateRow[] {
		const clauses: string[] = [];
		const params: string[] = [];
		if (filter.slotKey) {
			clauses.push("slot_key = ?");
			params.push(filter.slotKey);
		}
		if (filter.status) {
			clauses.push("status = ?");
			params.push(filter.status);
		}
		const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		const rows = this.db
			.prepare(`SELECT * FROM profile_candidates ${whereSql} ORDER BY last_seen_at DESC`)
			.all(...params) as Array<Record<string, unknown>>;
		return rows.map(mapCandidateRow);
	}

	updateCandidateStatus(candidateId: string, status: ProfileCandidateRow["status"]): void {
		this.db.prepare(`UPDATE profile_candidates SET status = ? WHERE candidate_id = ?`).run(status, candidateId);
	}

	pruneExpiredCandidates(cutoffIso: string): number {
		const res = this.db
			.prepare(`DELETE FROM profile_candidates WHERE status = 'pending' AND last_seen_at < ?`)
			.run(cutoffIso);
		return Number(res.changes);
	}

	recordProfileMutation(row: ProfileMutationRow, maxRetained = 20): void {
		this.db
			.prepare(
				`INSERT INTO profile_mutations(
					mutation_id, slot_key, item_id, op, before_json, after_json,
					archive_id, source_candidate_id, source_session_id, implicit_correction, undone_at, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				row.mutationId,
				row.slotKey,
				row.itemId,
				row.op,
				row.beforeJson,
				row.afterJson,
				row.archiveId,
				row.sourceCandidateId,
				row.sourceSessionId,
				row.implicitCorrection ? 1 : 0,
				row.undoneAt,
				row.createdAt,
			);
		// Retain latest `maxRetained` (default 20) mutations
		this.db
			.prepare(
				`DELETE FROM profile_mutations WHERE mutation_id NOT IN (
					SELECT mutation_id FROM profile_mutations ORDER BY created_at DESC, rowid DESC LIMIT ?
				)`,
			)
			.run(maxRetained);
	}

	getProfileMutation(mutationId?: string): ProfileMutationRow | undefined {
		const raw = mutationId
			? (this.db.prepare(`SELECT * FROM profile_mutations WHERE mutation_id = ?`).get(mutationId) as
					| Record<string, unknown>
					| undefined)
			: (this.db
					.prepare(
						`SELECT * FROM profile_mutations WHERE undone_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`,
					)
					.get() as Record<string, unknown> | undefined);
		return raw ? mapMutationRow(raw) : undefined;
	}

	listProfileMutations(limit = 20): ProfileMutationRow[] {
		const rows = this.db
			.prepare(`SELECT * FROM profile_mutations ORDER BY created_at DESC, rowid DESC LIMIT ?`)
			.all(limit) as Array<Record<string, unknown>>;
		return rows.map(mapMutationRow);
	}

	markProfileMutationUndone(mutationId: string, nowIso = new Date().toISOString()): void {
		this.db
			.prepare(`UPDATE profile_mutations SET undone_at = ?, implicit_correction = 1 WHERE mutation_id = ?`)
			.run(nowIso, mutationId);
	}

	// -------------------------------------------------------------------------
	// 6. Idempotency Ledger & 1C Hook Script Hashes
	// -------------------------------------------------------------------------

	getIdempotencyRecord(
		key: string,
	): { key: string; runId: string; toolName: string; resultSummary: string | null } | undefined {
		const raw = this.db.prepare(`SELECT * FROM idempotency_ledger WHERE idempotency_key = ?`).get(key) as
			| Record<string, unknown>
			| undefined;
		if (!raw) return undefined;
		return {
			key: String(raw.idempotency_key),
			runId: String(raw.run_id),
			toolName: String(raw.tool_name),
			resultSummary: typeof raw.result_summary === "string" ? raw.result_summary : null,
		};
	}

	recordIdempotency(
		key: string,
		runId: string,
		toolName: string,
		resultSummary?: string,
		nowIso = new Date().toISOString(),
	): void {
		this.db
			.prepare(
				`INSERT OR REPLACE INTO idempotency_ledger(idempotency_key, run_id, tool_name, result_summary, created_at)
				 VALUES (?, ?, ?, ?, ?)`,
			)
			.run(key, runId, toolName, resultSummary ?? null, nowIso);
	}

	// -------------------------------------------------------------------------
	// 7. Ch4 `tool_idempotency_ledger`, `approval_audits`, & MCP Snapshot Tables
	// -------------------------------------------------------------------------

	upsertToolIdempotency(input: {
		runId: string;
		toolCallId: string;
		toolName: string;
		argsSha256: string;
		expectedAfterSha256?: string | null;
		status: ToolIdempotencyStatus;
		resultRef?: string | null;
		now?: string;
	}): ToolIdempotencyLedgerRow {
		const now = input.now ?? new Date().toISOString();
		this.db
			.prepare(
				`INSERT INTO tool_idempotency_ledger(
					run_id, tool_call_id, tool_name, args_sha256, expected_after_sha256, status, result_ref, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(run_id, tool_call_id) DO UPDATE SET
					expected_after_sha256 = COALESCE(excluded.expected_after_sha256, tool_idempotency_ledger.expected_after_sha256),
					status = excluded.status,
					result_ref = COALESCE(excluded.result_ref, tool_idempotency_ledger.result_ref),
					updated_at = excluded.updated_at`,
			)
			.run(
				input.runId,
				input.toolCallId,
				input.toolName,
				input.argsSha256,
				input.expectedAfterSha256 ?? null,
				input.status,
				input.resultRef ?? null,
				now,
				now,
			);
		return this.getToolIdempotency(input.runId, input.toolCallId)!;
	}

	getToolIdempotency(runId: string, toolCallId: string): ToolIdempotencyLedgerRow | undefined {
		const raw = this.db
			.prepare(`SELECT * FROM tool_idempotency_ledger WHERE run_id = ? AND tool_call_id = ?`)
			.get(runId, toolCallId) as Record<string, unknown> | undefined;
		return raw ? mapToolIdempotencyRow(raw) : undefined;
	}

	listToolIdempotencyByRun(runId: string): ToolIdempotencyLedgerRow[] {
		const rows = this.db
			.prepare(`SELECT * FROM tool_idempotency_ledger WHERE run_id = ? ORDER BY created_at ASC`)
			.all(runId) as Array<Record<string, unknown>>;
		return rows.map(mapToolIdempotencyRow);
	}

	/** On startup/recovery, convert crashed `in_flight` side-effect rows to `uncertain` (NEVER auto-replay). */
	convergeInFlightIdempotencyToUncertain(runId?: string, nowIso = new Date().toISOString()): number {
		const res = runId
			? this.db
					.prepare(
						`UPDATE tool_idempotency_ledger SET status = 'uncertain', updated_at = ? WHERE status = 'in_flight' AND run_id = ?`,
					)
					.run(nowIso, runId)
			: this.db
					.prepare(
						`UPDATE tool_idempotency_ledger SET status = 'uncertain', updated_at = ? WHERE status = 'in_flight'`,
					)
					.run(nowIso);
		return Number(res.changes);
	}

	/** Prune old `tool_idempotency_ledger` rows past retention cutoff (preserving active `uncertain` rows). */
	pruneToolIdempotencyOlderThan(cutoffIso: string): number {
		const res = this.db
			.prepare(`DELETE FROM tool_idempotency_ledger WHERE status IN ('succeeded', 'failed') AND updated_at < ?`)
			.run(cutoffIso);
		return Number(res.changes);
	}

	insertApprovalAudit(row: ApprovalAuditRow): void {
		this.db
			.prepare(
				`INSERT OR REPLACE INTO approval_audits(
					ticket_id, schema_version, run_id, session_id, policy_version, tool_name, target_scope,
					canonical_args_sha256, trigger_source, decision, user_reason, wait_duration_ms,
					pre_state_sha256, command_preview, affected_paths_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				row.ticketId,
				row.schemaVersion,
				row.runId,
				row.sessionId,
				row.policyVersion,
				row.toolName,
				row.targetScope,
				row.canonicalArgsSha256,
				row.triggerSource,
				row.decision,
				row.userReason,
				row.waitDurationMs,
				row.preStateSha256,
				row.commandPreview,
				row.affectedPathsJson,
				row.createdAt,
			);
	}

	getApprovalAudit(ticketId: string): ApprovalAuditRow | undefined {
		const raw = this.db.prepare(`SELECT * FROM approval_audits WHERE ticket_id = ?`).get(ticketId) as
			| Record<string, unknown>
			| undefined;
		return raw ? mapApprovalAuditRow(raw) : undefined;
	}

	listApprovalAuditsByRun(runId: string): ApprovalAuditRow[] {
		const rows = this.db
			.prepare(`SELECT * FROM approval_audits WHERE run_id = ? ORDER BY created_at ASC`)
			.all(runId) as Array<Record<string, unknown>>;
		return rows.map(mapApprovalAuditRow);
	}

	listAllApprovalAudits(limit = 500): ApprovalAuditRow[] {
		const rows = this.db
			.prepare(`SELECT * FROM approval_audits ORDER BY created_at DESC LIMIT ?`)
			.all(limit) as Array<Record<string, unknown>>;
		return rows.map(mapApprovalAuditRow).reverse();
	}

	upsertMcpSnapshot(row: McpSnapshotRow): void {
		this.db
			.prepare(
				`INSERT INTO mcp_snapshots(
					server_name, schema_version, version, transport, description, schema_sha256,
					tools_json, search_keywords_json, trusted_read_only, reviewed_at, revoked_at, revoked_reason, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(server_name) DO UPDATE SET
					schema_version = excluded.schema_version,
					version = excluded.version,
					transport = excluded.transport,
					description = excluded.description,
					schema_sha256 = excluded.schema_sha256,
					tools_json = excluded.tools_json,
					search_keywords_json = excluded.search_keywords_json,
					trusted_read_only = excluded.trusted_read_only,
					reviewed_at = excluded.reviewed_at,
					revoked_at = excluded.revoked_at,
					revoked_reason = excluded.revoked_reason,
					updated_at = excluded.updated_at`,
			)
			.run(
				row.serverName,
				row.schemaVersion,
				row.version,
				row.transport,
				row.description,
				row.schemaSha256,
				row.toolsJson,
				row.searchKeywordsJson,
				row.trustedReadOnly ? 1 : 0,
				row.reviewedAt,
				row.revokedAt,
				row.revokedReason,
				row.updatedAt,
			);
	}

	getMcpSnapshot(serverName: string): McpSnapshotRow | undefined {
		const raw = this.db.prepare(`SELECT * FROM mcp_snapshots WHERE server_name = ?`).get(serverName) as
			| Record<string, unknown>
			| undefined;
		return raw ? mapMcpSnapshotRow(raw) : undefined;
	}

	listMcpSnapshots(): McpSnapshotRow[] {
		const rows = this.db.prepare(`SELECT * FROM mcp_snapshots ORDER BY server_name ASC`).all() as Array<
			Record<string, unknown>
		>;
		return rows.map(mapMcpSnapshotRow);
	}

	markMcpSnapshotRevoked(serverName: string, reason: string, nowIso = new Date().toISOString()): boolean {
		const res = this.db
			.prepare(`UPDATE mcp_snapshots SET revoked_at = ?, revoked_reason = ?, updated_at = ? WHERE server_name = ?`)
			.run(nowIso, reason, nowIso, serverName);
		return Number(res.changes) > 0;
	}

	upsertMcpToolPermission(row: McpToolPermissionRow): void {
		this.db
			.prepare(
				`INSERT INTO mcp_tool_permissions(
					server_name, tool_name, risk_level, sidecar_policy, original_schema_sha256, updated_at
				) VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(server_name, tool_name) DO UPDATE SET
					risk_level = excluded.risk_level,
					sidecar_policy = excluded.sidecar_policy,
					original_schema_sha256 = excluded.original_schema_sha256,
					updated_at = excluded.updated_at`,
			)
			.run(row.serverName, row.toolName, row.riskLevel, row.sidecarPolicy, row.originalSchemaSha256, row.updatedAt);
	}

	getMcpToolPermission(serverName: string, toolName: string): McpToolPermissionRow | undefined {
		const raw = this.db
			.prepare(`SELECT * FROM mcp_tool_permissions WHERE server_name = ? AND tool_name = ?`)
			.get(serverName, toolName) as Record<string, unknown> | undefined;
		return raw ? mapMcpToolPermissionRow(raw) : undefined;
	}

	listMcpToolPermissions(serverName?: string): McpToolPermissionRow[] {
		const rows = serverName
			? (this.db
					.prepare(`SELECT * FROM mcp_tool_permissions WHERE server_name = ? ORDER BY tool_name ASC`)
					.all(serverName) as Array<Record<string, unknown>>)
			: (this.db
					.prepare(`SELECT * FROM mcp_tool_permissions ORDER BY server_name ASC, tool_name ASC`)
					.all() as Array<Record<string, unknown>>);
		return rows.map(mapMcpToolPermissionRow);
	}

	/** Reset any manually lowered MCP tool permission back to `high_impact + always` when its schema changed! */
	resetMcpToolPermissionToHighImpact(
		serverName: string,
		toolName: string,
		newSchemaSha256: string,
		nowIso = new Date().toISOString(),
	): void {
		this.upsertMcpToolPermission({
			serverName,
			toolName,
			riskLevel: "high_impact",
			sidecarPolicy: "always",
			originalSchemaSha256: newSchemaSha256,
			updatedAt: nowIso,
		});
	}
}

/**
 * Disaster recovery for corrupted `state/state.sqlite` (`/doctor` Section 3.5):
 * 1. Backs up corrupted `state.sqlite` (and `-wal`/`-shm` if present) to `state.sqlite.corrupt.<ts>.bak`
 * 2. Initializes a clean WAL `state.sqlite`
 * 3. Scans `evidence/sessions/*.jsonl` to restore `sessions` registration (`project_key`) and baseline `distill_watermarks`
 * 4. Never touches `knowledge/` or `%APPDATA%` credentials!
 */
export function rebuildCorruptedStateDb(options: {
	stateDbPath: string;
	sessionsDir: string;
	workspaceRoot: string;
	now?: Date;
}): {
	backupPath: string | null;
	restoredSessions: number;
	db: StateDatabase;
} {
	const now = options.now ?? new Date();
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	let backupPath: string | null = null;

	if (existsSync(options.stateDbPath)) {
		backupPath = `${options.stateDbPath}.corrupt.${stamp}.bak`;
		copyFileSync(options.stateDbPath, backupPath);
		rmSync(options.stateDbPath, { force: true });
	}
	for (const suffix of ["-wal", "-shm"]) {
		const side = `${options.stateDbPath}${suffix}`;
		if (existsSync(side)) {
			rmSync(side, { force: true });
		}
	}

	const db = new StateDatabase(options.stateDbPath);
	let restoredSessions = 0;

	if (existsSync(options.sessionsDir)) {
		const files = readdirSync(options.sessionsDir).filter((f) => f.endsWith(".jsonl"));
		for (const file of files) {
			const fullPath = join(options.sessionsDir, file);
			try {
				const raw = readFileSync(fullPath, "utf8");
				const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
				if (lines.length === 0) continue;
				const first = JSON.parse(lines[0] ?? "{}") as {
					type?: string;
					id?: string;
					cwd?: string;
					timestamp?: string;
				};
				const sessionId =
					typeof first.id === "string" && first.id.trim().length > 0 ? first.id.trim() : basename(file, ".jsonl");
				const sessionCwd =
					typeof first.cwd === "string" && first.cwd.trim().length > 0 ? first.cwd : options.workspaceRoot;
				const proj = computeProjectIdentity(sessionCwd, options.workspaceRoot);
				const createdAt = typeof first.timestamp === "string" ? first.timestamp : now.toISOString();

				let lastEntryId = "";
				let lastTs = createdAt;
				let title: string | null = null;
				const entryIds: string[] = [];
				for (let i = 1; i < lines.length; i++) {
					try {
						const entry = JSON.parse(lines[i] ?? "{}") as {
							id?: string;
							timestamp?: string;
							type?: string;
							name?: string;
							message?: { role?: string; content?: unknown };
						};
						if (typeof entry.id === "string" && entry.id.length > 0) {
							lastEntryId = entry.id;
							entryIds.push(entry.id);
						}
						if (typeof entry.timestamp === "string") {
							lastTs = entry.timestamp;
						}
						if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
							title = entry.name.trim();
						} else if (!title && entry.type === "message" && entry.message?.role === "user") {
							const rawContent = entry.message.content;
							const text =
								typeof rawContent === "string"
									? rawContent
									: Array.isArray(rawContent)
										? rawContent
												.map((b: { type?: string; text?: string }) =>
													b.type === "text" ? (b.text ?? "") : "",
												)
												.join(" ")
										: "";
							title = text.replace(/\s+/g, " ").trim().slice(0, 48) || null;
						}
					} catch {
						// Skip malformed trailing line
					}
				}

				db.upsertSession({
					sessionId,
					projectKey: proj.projectKey,
					projectLabel: proj.projectLabel,
					title,
					now: lastTs,
				});
				if (lastEntryId) {
					db.upsertWatermark({
						sessionId,
						pipeline: "m1_profile",
						branchLeafId: lastEntryId,
						reviewedEntries: entryIds,
						skipReason: "restored_from_corrupt_state_db",
						now: now.toISOString(),
					});
					db.upsertWatermark({
						sessionId,
						pipeline: "m2_episode",
						branchLeafId: lastEntryId,
						reviewedEntries: entryIds,
						skipReason: "restored_from_corrupt_state_db",
						now: now.toISOString(),
					});
				}
				restoredSessions += 1;
			} catch {
				// Skip unreadable session file during emergency recovery
			}
		}
	}

	return { backupPath, restoredSessions, db };
}

function parseStringArrayJson(raw: unknown): string[] {
	if (typeof raw !== "string") return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
}

function mapSessionRow(raw: Record<string, unknown>): SessionRow {
	return {
		sessionId: String(raw.session_id),
		projectKey: typeof raw.project_key === "string" ? raw.project_key : null,
		projectLabel: typeof raw.project_label === "string" ? raw.project_label : null,
		title: typeof raw.title === "string" ? raw.title : null,
		createdAt: String(raw.created_at),
		updatedAt: String(raw.updated_at),
		archivedAt: typeof raw.archived_at === "string" ? raw.archived_at : null,
	};
}

function mapTaskRunRow(raw: Record<string, unknown>): TaskRunRow {
	return {
		runId: String(raw.run_id),
		sessionId: String(raw.session_id),
		parentRunId: typeof raw.parent_run_id === "string" ? raw.parent_run_id : null,
		activeTaskId: typeof raw.active_task_id === "string" ? raw.active_task_id : null,
		status: String(raw.status),
		endReason: typeof raw.end_reason === "string" ? raw.end_reason : null,
		ownerPid: Number(raw.owner_pid),
		ownerStartedAt: String(raw.owner_started_at),
		iterations: Number(raw.iterations ?? 0),
		activeDurationMs: Number(raw.active_duration_ms ?? 0),
		tokensUsed: Number(raw.tokens_used ?? 0),
		costCny: Number(raw.cost_cny ?? 0),
		tainted: Number(raw.tainted ?? 0) === 1,
		checkpointJson: typeof raw.checkpoint_json === "string" ? raw.checkpoint_json : null,
		createdAt: String(raw.created_at),
		endedAt: typeof raw.ended_at === "string" ? raw.ended_at : null,
	};
}

function mapDistillJobRow(raw: Record<string, unknown>): DistillJobRow {
	return {
		jobId: String(raw.job_id),
		sessionId: String(raw.session_id),
		startEntryId: String(raw.start_entry_id),
		endEntryId: String(raw.end_entry_id),
		jobType: raw.job_type as DistillJobType,
		status: raw.status as DistillJobStatus,
		retryCount: Number(raw.retry_count ?? 0),
		rateLimitBackoffUntil: typeof raw.rate_limit_backoff_until === "string" ? raw.rate_limit_backoff_until : null,
		rateLimitSince: typeof raw.rate_limit_since === "string" ? raw.rate_limit_since : null,
		lastError: typeof raw.last_error === "string" ? raw.last_error : null,
		createdAt: String(raw.created_at),
		updatedAt: String(raw.updated_at),
	};
}

function mapCandidateRow(raw: Record<string, unknown>): ProfileCandidateRow {
	let quotes: Array<{ quote: string; session_id: string | null }> = [];
	if (typeof raw.evidence_quotes_json === "string") {
		try {
			const parsed = JSON.parse(raw.evidence_quotes_json);
			if (Array.isArray(parsed)) {
				quotes = parsed;
			}
		} catch {
			quotes = [];
		}
	}
	return {
		candidateId: String(raw.candidate_id),
		slotKey: String(raw.slot_key),
		normalizedContent: String(raw.normalized_content),
		content: String(raw.content),
		scope: typeof raw.scope === "string" ? raw.scope : null,
		backstory: typeof raw.backstory === "string" ? raw.backstory : null,
		distinctSessions: Number(raw.distinct_sessions ?? 1),
		sessionIds: parseStringArrayJson(raw.session_ids_json),
		evidenceQuotes: quotes,
		firstSeenAt: String(raw.first_seen_at),
		lastSeenAt: String(raw.last_seen_at),
		status: (raw.status as ProfileCandidateRow["status"]) ?? "pending",
	};
}

function mapMutationRow(raw: Record<string, unknown>): ProfileMutationRow {
	return {
		mutationId: String(raw.mutation_id),
		slotKey: String(raw.slot_key),
		itemId: String(raw.item_id),
		op: raw.op as ProfileMutationRow["op"],
		beforeJson: typeof raw.before_json === "string" ? raw.before_json : null,
		afterJson: typeof raw.after_json === "string" ? raw.after_json : null,
		archiveId: typeof raw.archive_id === "string" ? raw.archive_id : null,
		sourceCandidateId: typeof raw.source_candidate_id === "string" ? raw.source_candidate_id : null,
		sourceSessionId: typeof raw.source_session_id === "string" ? raw.source_session_id : null,
		implicitCorrection: Number(raw.implicit_correction ?? 0) === 1,
		undoneAt: typeof raw.undone_at === "string" ? raw.undone_at : null,
		createdAt: String(raw.created_at),
	};
}

function mapToolIdempotencyRow(raw: Record<string, unknown>): ToolIdempotencyLedgerRow {
	return {
		runId: String(raw.run_id),
		toolCallId: String(raw.tool_call_id),
		toolName: String(raw.tool_name),
		argsSha256: String(raw.args_sha256),
		expectedAfterSha256: typeof raw.expected_after_sha256 === "string" ? raw.expected_after_sha256 : null,
		status: raw.status as ToolIdempotencyStatus,
		resultRef: typeof raw.result_ref === "string" ? raw.result_ref : null,
		createdAt: String(raw.created_at),
		updatedAt: String(raw.updated_at),
	};
}

function mapApprovalAuditRow(raw: Record<string, unknown>): ApprovalAuditRow {
	return {
		ticketId: String(raw.ticket_id),
		schemaVersion: Number(raw.schema_version ?? 1),
		runId: String(raw.run_id),
		sessionId: String(raw.session_id),
		policyVersion: String(raw.policy_version),
		toolName: String(raw.tool_name),
		targetScope: String(raw.target_scope),
		canonicalArgsSha256: String(raw.canonical_args_sha256),
		triggerSource: String(raw.trigger_source),
		decision: String(raw.decision),
		userReason: typeof raw.user_reason === "string" ? raw.user_reason : null,
		waitDurationMs: Number(raw.wait_duration_ms ?? 0),
		preStateSha256: typeof raw.pre_state_sha256 === "string" ? raw.pre_state_sha256 : null,
		commandPreview: typeof raw.command_preview === "string" ? raw.command_preview : null,
		affectedPathsJson: typeof raw.affected_paths_json === "string" ? raw.affected_paths_json : null,
		createdAt: String(raw.created_at),
	};
}

function mapMcpSnapshotRow(raw: Record<string, unknown>): McpSnapshotRow {
	return {
		serverName: String(raw.server_name),
		schemaVersion: Number(raw.schema_version ?? 1),
		version: String(raw.version),
		transport: String(raw.transport),
		description: typeof raw.description === "string" ? raw.description : "",
		schemaSha256: String(raw.schema_sha256),
		toolsJson: String(raw.tools_json),
		searchKeywordsJson: typeof raw.search_keywords_json === "string" ? raw.search_keywords_json : "[]",
		trustedReadOnly: Number(raw.trusted_read_only ?? 0) === 1,
		reviewedAt: String(raw.reviewed_at),
		revokedAt: typeof raw.revoked_at === "string" ? raw.revoked_at : null,
		revokedReason: typeof raw.revoked_reason === "string" ? raw.revoked_reason : null,
		updatedAt: String(raw.updated_at),
	};
}

function mapMcpToolPermissionRow(raw: Record<string, unknown>): McpToolPermissionRow {
	return {
		serverName: String(raw.server_name),
		toolName: String(raw.tool_name),
		riskLevel: raw.risk_level as McpToolPermissionRow["riskLevel"],
		sidecarPolicy: raw.sidecar_policy as McpToolPermissionRow["sidecarPolicy"],
		originalSchemaSha256: String(raw.original_schema_sha256),
		updatedAt: String(raw.updated_at),
	};
}
