// Harness internal Layer 3 approval primitive (`requestHumanApproval`) + non-blocking `request_human_input`
// using native `terminate: true` and `message_end` batch prescan (Sections 4.1.1, 4.1.2, 4.3.3).
// Removes LLM-facing `request_human_approval` completely!

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { AssistantError } from "../errors.ts";
import type { AssistantRuntime } from "../extension.ts";
import { appendJsonlAtomic } from "../runtime/file-lock.ts";
import { normalizeWindowsPath } from "../runtime/path-utils.ts";
import { CURRENT_SCHEMA_VERSIONS } from "../runtime/schema-version.ts";
import type { StateDatabase } from "../runtime/state-db.ts";
import { generateUlid } from "../runtime/ulid.ts";

export const SECURITY_POLICY_VERSION = "pa-sec-policy-v2";
export const DEFAULT_APPROVAL_POLICY_VERSION = SECURITY_POLICY_VERSION;

export type TargetScopeKind =
	| "workspace_notes"
	| "workspace_experience"
	| "cwd"
	| "external_host_path"
	| "host_network"
	| "external_mcp"
	| "host_system";

export type HitlAuditKind = "approval" | "input" | "security_confirm" | "mcp_revoke";

export type ApprovalChoiceOutcome =
	| "approve_once"
	| "allow_branch_domain"
	| "allow_run_script"
	| "reject"
	| "abort_task";

export interface ApprovalTicket {
	approvalId: string;
	runId: string;
	toolCallId?: string;
	policyVersion: string;
	tool: string;
	canonicalArgsHash: string;
	targetScope: string;
	preStateSha256: string | null;
	decision: "approved" | "rejected" | "aborted" | "stale_invalidated" | "headless_denied";
	approver: string;
	triggerSource: string;
	waitDurationMs: number;
	reason?: string;
	decidedAt: string;
	consumed: boolean;
}

export interface ApprovalTicketBinding {
	tool: string;
	args: Record<string, unknown>;
	targetScope: string;
	runId?: string;
	toolCallId?: string;
	cwd?: string;
}

export type ApprovalTicketVerification = { valid: true; ticket: ApprovalTicket } | { valid: false; reason: string };

export interface HitlAuditRecord {
	schema_version?: number;
	id: string;
	timestamp: string;
	sessionId: string;
	runId?: string;
	policyVersion?: string;
	tool?: string;
	canonicalArgsHash?: string;
	targetScope?: string;
	triggerSource?: string;
	waitDurationMs?: number;
	preStateSha256?: string | null;
	approver?: string;
	kind: HitlAuditKind;
	actionSummary: string;
	approved?: boolean;
	decision?: string;
	response?: string;
	reason?: string;
	riskLevel?: "low" | "medium" | "high";
	affectedPaths?: string[];
	commandPreview?: string;
}

export interface ApprovalRequest {
	sessionId: string;
	runId?: string;
	toolCallId?: string;
	policyVersion?: string;
	tool?: string;
	args?: Record<string, unknown>;
	targetScope?: string;
	cwd?: string;
	triggerSource?: string;
	approver?: string;
	kind?: HitlAuditKind;
	actionSummary: string;
	executionEnv?: string;
	riskLevel?: "low" | "medium" | "high";
	affectedPaths?: string[];
	commandPreview?: string;
	diffPreview?: string;
	scriptPreview?: string;
	scriptModifiedInSession?: boolean;
	preStateSha256?: string | null;
	/** Show `[S]` branch exact hostname allowance option for tainted egress approvals. */
	allowBranchDomainHostname?: string;
	/** Show `[R]` same-run script exemption option for eligible non-tainted host-fallback scripts. */
	allowRunScriptExemptionLabel?: string;
}

export interface ApprovalDecision {
	approved: boolean;
	outcome: ApprovalChoiceOutcome | "headless_denied" | "deduplicated_reject";
	reason?: string;
	auditId: string;
	waitDurationMs: number;
	ticket?: ApprovalTicket;
}

const RequestHumanInputParams = Type.Object({
	question: Type.String({ description: "向用户提出的问题" }),
	options: Type.Optional(Type.Array(Type.String(), { description: "可选候选答案列表" })),
	context: Type.Optional(Type.String({ description: "提问背景或影响说明" })),
});

const PATH_ARG_KEYS = new Set(["path", "newPath", "file_path", "repo_path", "saveTo", "output_path"]);

/**
 * Recursively canonicalize arguments per Section 4.3.3:
 * sorted object keys, Unicode NFC strings, strip `undefined` keys, and normalize path fields on Windows.
 */
export function canonicalizeArgsStrict(value: unknown, cwd?: string, keyName?: string): unknown {
	if (typeof value === "string") {
		const nfc = value.normalize("NFC");
		if (keyName && PATH_ARG_KEYS.has(keyName) && nfc.trim().length > 0) {
			try {
				return normalizeWindowsPath(nfc, cwd);
			} catch {
				return nfc.replace(/\\/g, "/");
			}
		}
		return nfc;
	}
	if (Array.isArray(value)) {
		return value.map((item) => canonicalizeArgsStrict(item, cwd));
	}
	if (typeof value === "object" && value !== null) {
		const sorted: Record<string, unknown> = {};
		const keys = Object.keys(value as Record<string, unknown>).sort((a, b) => a.localeCompare(b));
		for (const k of keys) {
			const v = (value as Record<string, unknown>)[k];
			if (v === undefined) continue;
			sorted[k] = canonicalizeArgsStrict(v, cwd, k);
		}
		return sorted;
	}
	return value;
}

/** Compute deterministic SHA-256 binding hash for `{ tool, canonicalArgs, targetScope }`. */
export function computeActionArgsHash(
	tool: string,
	args: Record<string, unknown>,
	targetScope: string,
	cwd?: string,
): string {
	const canonicalJson = JSON.stringify(canonicalizeArgsStrict(args, cwd));
	return createHash("sha256")
		.update(tool.normalize("NFC"))
		.update("\0")
		.update(canonicalJson)
		.update("\0")
		.update(targetScope.normalize("NFC").replace(/\\/g, "/"))
		.digest("hex");
}

/** Compute SHA-256 of an existing file on disk (returns `null` when file does not exist). */
export function computeFilePreStateSha256(absPath: string): string | null {
	if (!existsSync(absPath)) return null;
	try {
		return createHash("sha256").update(readFileSync(absPath)).digest("hex");
	} catch {
		return null;
	}
}

/**
 * Re-verify file hash inside `pi`'s `withFileMutationQueue` right before mutation (TOCTOU guard, Section 4.3.3).
 * Throws `FILE_STALE_READ` if disk changed while waiting for approval.
 */
export async function executeWithToctouFileCheck<T>(
	absPath: string,
	expectedPreStateSha256: string | null,
	fn: () => Promise<T> | T,
	onStaleInvalidated?: (actualSha: string | null) => void,
): Promise<T> {
	return withFileMutationQueue(absPath, async () => {
		const actual = computeFilePreStateSha256(absPath);
		if (actual !== expectedPreStateSha256) {
			onStaleInvalidated?.(actual);
			throw new AssistantError(
				"FILE_STALE_READ",
				`TOCTOU 复核失败：等待审批期间文件 ${absPath} 已被外部修改（审批票据已作废），请重新 read 后重试。`,
				{ details: { absPath, expectedPreStateSha256, actualSha256: actual } },
			);
		}
		return fn();
	});
}

export interface HitlAuditStoreOptions {
	stateDb?: StateDatabase;
	tracesDir?: string;
	mirrorFeedbackJsonl?: boolean;
}

const APPROVE_ONCE_LABEL = "[Y] 批准执行 (Approve Once)";
const ALLOW_BRANCH_DOMAIN_PREFIX = "[S] 本会话分支放行精确域名: ";
const REJECT_LABEL = "[N] 拒绝本次操作 (Reject)";
const ABORT_TASK_LABEL = "[Esc] 中止整次任务 (Abort Task)";

/**
 * Dual-write approval & HITL audit store (`state.sqlite` `approval_audits` + `evidence/traces/approval-audits.jsonl`
 * + optional `evidence/feedback/hitl-audit.jsonl` mirror for downstream readers).
 * Enforces one-time ULID tickets, per-`runId` rejection deduplication, and synchronous `ctx.abort()` on task abort.
 */
export class HitlAuditStore {
	private readonly auditFilePath: string;
	private readonly traceAuditPath: string | undefined;
	private readonly stateDb: StateDatabase | undefined;
	private readonly mirrorFeedbackJsonl: boolean;
	private readonly issuedTickets = new Map<string, ApprovalTicket>();
	private readonly rejectedByRun = new Set<string>();

	constructor(feedbackDir: string, options: HitlAuditStoreOptions = {}) {
		this.auditFilePath = join(feedbackDir, "hitl-audit.jsonl");
		this.traceAuditPath = options.tracesDir ? join(options.tracesDir, "approval-audits.jsonl") : undefined;
		this.stateDb = options.stateDb;
		this.mirrorFeedbackJsonl = options.mirrorFeedbackJsonl ?? true;
	}

	/** Check whether identical `(runId, tool, canonicalArgsHash)` was already rejected in this run. */
	wasRejectedInRun(runId: string, tool: string, canonicalArgsHash: string): boolean {
		return this.rejectedByRun.has(`${runId}\0${tool}\0${canonicalArgsHash}`);
	}

	/** Record an approval/HITL audit entry (dual-writes SQLite `approval_audits` + traces JSONL). */
	record(entry: Omit<HitlAuditRecord, "id" | "timestamp"> & { id?: string; timestamp?: string }): HitlAuditRecord {
		const id = entry.id ?? generateUlid("tkt");
		const timestamp = entry.timestamp ?? new Date().toISOString();
		const full: HitlAuditRecord = {
			schema_version: CURRENT_SCHEMA_VERSIONS.approval,
			...entry,
			id,
			timestamp,
		};

		if (this.mirrorFeedbackJsonl) {
			mkdirSync(join(this.auditFilePath, ".."), { recursive: true });
			appendJsonlAtomic(this.auditFilePath, full);
		}
		if (this.traceAuditPath) {
			mkdirSync(join(this.traceAuditPath, ".."), { recursive: true });
			appendJsonlAtomic(this.traceAuditPath, full);
		}
		if (this.stateDb) {
			this.stateDb.insertApprovalAudit({
				ticketId: id,
				schemaVersion: CURRENT_SCHEMA_VERSIONS.approval,
				runId: entry.runId ?? "run-untracked",
				sessionId: entry.sessionId,
				policyVersion: entry.policyVersion ?? SECURITY_POLICY_VERSION,
				toolName: entry.tool ?? "manual_action",
				targetScope: entry.targetScope ?? "host_system",
				canonicalArgsSha256: entry.canonicalArgsHash ?? "",
				triggerSource: entry.triggerSource ?? entry.kind,
				decision:
					entry.decision ??
					(entry.approved === true ? "approved" : entry.approved === false ? "rejected" : "input"),
				userReason: entry.reason ?? null,
				waitDurationMs: entry.waitDurationMs ?? 0,
				preStateSha256: entry.preStateSha256 ?? null,
				commandPreview: entry.commandPreview ?? null,
				affectedPathsJson: entry.affectedPaths ? JSON.stringify(entry.affectedPaths) : null,
				createdAt: timestamp,
			});
		}
		return full;
	}

	/** Read all recorded HITL audit entries (prefers SQLite when attached, falls back to JSONL). */
	readAll(): HitlAuditRecord[] {
		if (this.stateDb) {
			const rows = this.stateDb.listAllApprovalAudits(1000);
			if (rows.length > 0) {
				return rows.map((r) => ({
					schema_version: r.schemaVersion,
					id: r.ticketId,
					timestamp: r.createdAt,
					sessionId: r.sessionId,
					runId: r.runId,
					policyVersion: r.policyVersion,
					tool: r.toolName,
					canonicalArgsHash: r.canonicalArgsSha256,
					targetScope: r.targetScope,
					triggerSource: r.triggerSource,
					waitDurationMs: r.waitDurationMs,
					preStateSha256: r.preStateSha256,
					kind: "approval",
					actionSummary: r.commandPreview ?? r.toolName,
					approved: r.decision === "approved",
					decision: r.decision,
					reason: r.userReason ?? undefined,
					affectedPaths: r.affectedPathsJson ? (JSON.parse(r.affectedPathsJson) as string[]) : undefined,
					commandPreview: r.commandPreview ?? undefined,
				}));
			}
		}
		if (!existsSync(this.auditFilePath)) return [];
		const lines = readFileSync(this.auditFilePath, "utf8").split(/\r?\n/);
		const records: HitlAuditRecord[] = [];
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				records.push(JSON.parse(trimmed) as HitlAuditRecord);
			} catch {
				// Skip malformed line cleanly.
			}
		}
		return records;
	}

	findByRunId(runId: string): HitlAuditRecord[] {
		return this.readAll().filter((rec) => rec.runId === runId);
	}

	/** Mark an issued ticket as invalidated due to TOCTOU drift. */
	markTicketStaleInvalidated(ticketId: string, sessionId: string, runId: string, tool: string): void {
		const ticket = this.issuedTickets.get(ticketId);
		if (ticket) {
			ticket.consumed = true;
			ticket.decision = "stale_invalidated";
		}
		this.record({
			id: generateUlid("tkt"),
			sessionId,
			runId,
			policyVersion: SECURITY_POLICY_VERSION,
			tool,
			targetScope: ticket?.targetScope ?? "cwd",
			canonicalArgsHash: ticket?.canonicalArgsHash ?? "",
			triggerSource: "toctou_recheck",
			kind: "security_confirm",
			actionSummary: `审批票据 ${ticketId} 因磁盘文件漂移作废 (stale_invalidated)`,
			approved: false,
			decision: "stale_invalidated",
			reason: "FILE_STALE_READ",
		});
	}

	/** Verify one-time ULID ticket bound to exact `{ tool, canonicalArgs, targetScope, runId }`. */
	verifyApprovalTicket(
		approvalId: string,
		binding: ApprovalTicketBinding,
		consume = true,
	): ApprovalTicketVerification {
		const inMem = this.issuedTickets.get(approvalId);
		if (inMem) {
			if (inMem.consumed) {
				return { valid: false, reason: `审批票据 "${approvalId}" 已消费作废（一次性票据不可重用）。` };
			}
			if (inMem.decision !== "approved") {
				return { valid: false, reason: `审批票据 "${approvalId}" 状态为 ${inMem.decision}，禁止执行。` };
			}
			if (binding.runId && inMem.runId && inMem.runId !== binding.runId) {
				return { valid: false, reason: `审批票据 "${approvalId}" 绑定于 runId=${inMem.runId}，禁止跨 run 复用。` };
			}
			const expectedHash = computeActionArgsHash(binding.tool, binding.args, binding.targetScope, binding.cwd);
			if (inMem.tool !== binding.tool || inMem.canonicalArgsHash !== expectedHash) {
				return {
					valid: false,
					reason: `参数绑定校验失败：执行动作或参数已发生变更（审批票据 ${approvalId} 已自动失效）。`,
				};
			}
			if (consume) {
				inMem.consumed = true;
			}
			return { valid: true, ticket: inMem };
		}

		// Fallback lookup from persisted audit log (used across offline unit tests reading prior record)
		const record = this.readAll().find((rec) => rec.id === approvalId);
		if (!record) {
			return { valid: false, reason: `未找到审批票据 "${approvalId}"，必须重新发起人工审批。` };
		}
		if (record.approved !== true) {
			return { valid: false, reason: `审批票据 "${approvalId}" 未获批准，禁止执行。` };
		}
		if (!record.tool || !record.canonicalArgsHash || !record.targetScope) {
			return { valid: false, reason: `审批票据 "${approvalId}" 缺少动作参数绑定快照，已失效。` };
		}
		if (binding.runId && record.runId && record.runId !== binding.runId) {
			return { valid: false, reason: `审批票据 "${approvalId}" 绑定于 runId=${record.runId}，不能跨运行复用。` };
		}
		const expectedHash = computeActionArgsHash(binding.tool, binding.args, binding.targetScope, binding.cwd);
		if (record.tool !== binding.tool || record.canonicalArgsHash !== expectedHash) {
			return {
				valid: false,
				reason: `参数绑定校验失败：执行动作或参数已发生变更（审批票据 ${approvalId} 已自动失效），必须重新审批。`,
			};
		}
		const ticket: ApprovalTicket = {
			approvalId: record.id,
			runId: record.runId ?? "",
			policyVersion: record.policyVersion ?? SECURITY_POLICY_VERSION,
			tool: record.tool,
			canonicalArgsHash: record.canonicalArgsHash,
			targetScope: record.targetScope,
			preStateSha256: record.preStateSha256 ?? null,
			decision: "approved",
			approver: record.approver ?? "local-user",
			triggerSource: record.triggerSource ?? record.kind,
			waitDurationMs: record.waitDurationMs ?? 0,
			reason: record.reason,
			decidedAt: record.timestamp,
			consumed: consume,
		};
		this.issuedTickets.set(approvalId, ticket);
		return { valid: true, ticket };
	}

	/**
	 * Harness-internal Layer 3 approval primitive (`requestHumanApproval`):
	 * - Deduplicates identical rejected requests within the same `runId`
	 * - Supports full un-truncated previews (commands, diffs, target scripts)
	 * - Supports `[Y]` approve, `[N]` reject (with optional reason), `[Esc]` abort entire task (calls `ctx.abort()`!)
	 * - Records exact `wait_duration_ms` and dual-writes to `approval_audits` + `traces`.
	 */
	async promptForApproval(
		ctx: Pick<ExtensionContext, "hasUI" | "ui"> & { abort?: () => void },
		req: ApprovalRequest,
	): Promise<ApprovalDecision> {
		const runId = req.runId ?? "run-untracked";
		const policyVersion = req.policyVersion ?? SECURITY_POLICY_VERSION;
		const approver = req.approver ?? "local-user";
		const tool = req.tool ?? "manual_action";
		const targetScope = req.targetScope ?? req.affectedPaths?.join(",") ?? "host_system";
		const boundArgs: Record<string, unknown> = req.args ?? {
			actionSummary: req.actionSummary,
			commandPreview: req.commandPreview ?? null,
			affectedPaths: req.affectedPaths ?? [],
		};
		const canonicalArgsHash = computeActionArgsHash(tool, boundArgs, targetScope, req.cwd);
		const ticketId = generateUlid("tkt");
		const triggerSource = req.triggerSource ?? req.kind ?? "security_confirm";

		// Same-run rejection deduplication: never nag user twice for identical rejected args!
		if (runId !== "run-untracked" && this.wasRejectedInRun(runId, tool, canonicalArgsHash)) {
			const audit = this.record({
				id: ticketId,
				sessionId: req.sessionId,
				runId,
				policyVersion,
				tool,
				canonicalArgsHash,
				targetScope,
				triggerSource,
				waitDurationMs: 0,
				preStateSha256: req.preStateSha256 ?? null,
				approver,
				kind: req.kind ?? "security_confirm",
				actionSummary: req.actionSummary,
				approved: false,
				decision: "rejected",
				reason: "USER_REJECTED：本 run 内相同参数操作已被用户拒绝，已去重直接返回。",
				riskLevel: req.riskLevel,
				affectedPaths: req.affectedPaths,
				commandPreview: req.commandPreview,
			});
			return {
				approved: false,
				outcome: "deduplicated_reject",
				reason: audit.reason,
				auditId: audit.id,
				waitDurationMs: 0,
			};
		}

		// Headless fail-closed
		if (!ctx.hasUI) {
			const audit = this.record({
				id: ticketId,
				sessionId: req.sessionId,
				runId,
				policyVersion,
				tool,
				canonicalArgsHash,
				targetScope,
				triggerSource,
				waitDurationMs: 0,
				preStateSha256: req.preStateSha256 ?? null,
				approver,
				kind: req.kind ?? "approval",
				actionSummary: req.actionSummary,
				approved: false,
				decision: "headless_denied",
				reason: "非交互模式默认拒绝高风险操作（fail-closed）",
				riskLevel: req.riskLevel,
				affectedPaths: req.affectedPaths,
				commandPreview: req.commandPreview,
			});
			return {
				approved: false,
				outcome: "headless_denied",
				reason: audit.reason,
				auditId: audit.id,
				waitDurationMs: 0,
				ticket: {
					approvalId: audit.id,
					runId,
					toolCallId: req.toolCallId,
					policyVersion,
					tool,
					canonicalArgsHash,
					targetScope,
					preStateSha256: req.preStateSha256 ?? null,
					decision: "headless_denied",
					approver,
					triggerSource,
					waitDurationMs: 0,
					reason: audit.reason,
					decidedAt: audit.timestamp,
					consumed: true,
				},
			};
		}

		// Build full un-truncated preview header (anti-concealment)
		const titleLines = [
			`[层 3 人工确认 | 风险=${req.riskLevel ?? "high"} | 环境=${req.executionEnv ?? "host"} | 来源=${triggerSource}]`,
			`摘要: ${req.actionSummary}`,
			`作用域: ${targetScope}`,
		];
		if (req.commandPreview) {
			titleLines.push(`完整命令:\n${req.commandPreview}`);
		}
		if (req.affectedPaths && req.affectedPaths.length > 0) {
			titleLines.push(`影响路径: ${req.affectedPaths.join(", ")}`);
		}
		if (req.scriptPreview) {
			const modifiedTag = req.scriptModifiedInSession ? " [⚠️ 本会话新建/修改过的脚本]" : "";
			titleLines.push(`目标脚本全文${modifiedTag}:\n${req.scriptPreview}`);
		}
		if (req.diffPreview) {
			titleLines.push(`完整变更 Diff:\n${req.diffPreview}`);
		}

		const choices: string[] = [APPROVE_ONCE_LABEL];
		if (req.allowBranchDomainHostname) {
			choices.push(`${ALLOW_BRANCH_DOMAIN_PREFIX}${req.allowBranchDomainHostname}`);
		}
		if (req.allowRunScriptExemptionLabel) {
			choices.push(req.allowRunScriptExemptionLabel);
		}
		choices.push(REJECT_LABEL, ABORT_TASK_LABEL);

		const waitStartedAt = Date.now();
		const choice = await ctx.ui.select(titleLines.join("\n"), choices);
		const waitDurationMs = Math.max(0, Date.now() - waitStartedAt);

		let outcome: ApprovalChoiceOutcome;
		if (choice === APPROVE_ONCE_LABEL) {
			outcome = "approve_once";
		} else if (
			req.allowBranchDomainHostname &&
			choice === `${ALLOW_BRANCH_DOMAIN_PREFIX}${req.allowBranchDomainHostname}`
		) {
			outcome = "allow_branch_domain";
		} else if (req.allowRunScriptExemptionLabel && choice === req.allowRunScriptExemptionLabel) {
			outcome = "allow_run_script";
		} else if (choice === ABORT_TASK_LABEL || choice === undefined) {
			outcome = "abort_task";
		} else {
			outcome = "reject";
		}

		const approved =
			outcome === "approve_once" || outcome === "allow_branch_domain" || outcome === "allow_run_script";
		let reason: string | undefined;
		if (outcome === "reject") {
			const inputReason = await ctx.ui.input("拒绝原因（可选，将回流 1C /evolve）", "留空跳过");
			reason = inputReason?.trim() || "用户拒绝";
			if (runId !== "run-untracked") {
				this.rejectedByRun.add(`${runId}\0${tool}\0${canonicalArgsHash}`);
			}
		} else if (outcome === "abort_task") {
			reason = "用户中止整次任务 (abort_task)";
			// Synchronously invoke ctx.abort() to cancel queued read-only calls in the same batch!
			ctx.abort?.();
		}

		const decisionLabel: ApprovalTicket["decision"] = approved
			? "approved"
			: outcome === "abort_task"
				? "aborted"
				: "rejected";

		const audit = this.record({
			id: ticketId,
			sessionId: req.sessionId,
			runId,
			policyVersion,
			tool,
			canonicalArgsHash,
			targetScope,
			triggerSource,
			waitDurationMs,
			preStateSha256: req.preStateSha256 ?? null,
			approver,
			kind: req.kind ?? "approval",
			actionSummary: req.actionSummary,
			approved,
			decision: decisionLabel,
			reason,
			riskLevel: req.riskLevel,
			affectedPaths: req.affectedPaths,
			commandPreview: req.commandPreview,
		});

		const ticket: ApprovalTicket = {
			approvalId: audit.id,
			runId,
			toolCallId: req.toolCallId,
			policyVersion,
			tool,
			canonicalArgsHash,
			targetScope,
			preStateSha256: req.preStateSha256 ?? null,
			decision: decisionLabel,
			approver,
			triggerSource,
			waitDurationMs,
			reason,
			decidedAt: audit.timestamp,
			consumed: false,
		};
		this.issuedTickets.set(ticket.approvalId, ticket);

		return { approved, outcome, reason, auditId: audit.id, waitDurationMs, ticket };
	}

	getAuditFilePath(): string {
		return this.auditFilePath;
	}
}

/** Harness-internal Layer 3 approval primitive (replaces removed LLM tool `request_human_approval`). */
export async function requestHumanApproval(
	hitlStore: HitlAuditStore,
	ctx: Pick<ExtensionContext, "hasUI" | "ui"> & { abort?: () => void },
	req: ApprovalRequest,
	onWaitStateChange?: (state: "waiting_for_approval" | "running", reason: string) => void,
): Promise<ApprovalDecision> {
	onWaitStateChange?.("waiting_for_approval", req.actionSummary);
	try {
		const decision = await hitlStore.promptForApproval(ctx, req);
		onWaitStateChange?.("running", decision.approved ? "人工已批准" : decision.outcome);
		return decision;
	} catch (error) {
		onWaitStateChange?.("running", "审批异常返回");
		throw error;
	}
}

export interface AttachHitlOptions {
	stateDb?: StateDatabase;
	getActiveRunId?: () => string | undefined;
	onWaitStateChange?: (state: "waiting_for_approval" | "waiting_for_input" | "running", reason: string) => void;
	onHeadlessAskDenied?: (question: string) => void;
}

/**
 * Attach Harness HitlAuditStore and ONLY the non-blocking `request_human_input` tool onto pi:
 * - LLM-facing `request_human_approval` is REMOVED per Section 4.1.1!
 * - `message_end` prescans assistant tool calls: when `request_human_input` is present, marks ALL sibling calls
 *   (including read-only calls & 2nd+ duplicate ask calls) for deterministic `{ block: true, terminate: true }`
 *   in `tool_call`, so `agent-loop`'s `shouldTerminateToolBatch` stops the turn with ZERO extra LLM iterations!
 */
export function attachHitlTools(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	options: AttachHitlOptions = {},
): HitlAuditStore {
	const auditStore = new HitlAuditStore(runtime.workspace.feedbackDir, {
		stateDb: options.stateDb ?? runtime.stateDb,
		tracesDir: runtime.workspace.tracesDir,
	});

	// Sibling tool call IDs suppressed because `request_human_input` appeared in the same assistant turn
	const terminatedSiblingCalls = new Set<string>();

	pi.on("session_start", () => {
		terminatedSiblingCalls.clear();
	});

	pi.on("message_end", (event) => {
		const msg = event.message as {
			role?: string;
			content?: Array<{ type?: string; id?: string; name?: string }>;
		};
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return;

		const toolCalls = msg.content.filter((b) => b.type === "toolCall" && typeof b.id === "string");
		const firstAsk = toolCalls.find((tc) => tc.name === "request_human_input");
		if (!firstAsk) return;

		for (const tc of toolCalls) {
			if (tc.id && tc.id !== firstAsk.id) {
				terminatedSiblingCalls.add(tc.id);
			}
		}
	});

	pi.on("tool_call", (event) => {
		if (terminatedSiblingCalls.delete(event.toolCallId)) {
			return {
				block: true,
				reason: "已向用户发起提问，本轮终止其余调用",
				terminate: true,
			};
		}
		// Hard defense-in-depth block if anything ever tries to call removed `request_human_approval`
		if (event.toolName === "request_human_approval") {
			return {
				block: true,
				reason: "TOOL_DISABLED：request_human_approval 已移除，层 3 授权由 Harness 自动触发。",
			};
		}
		return undefined;
	});

	pi.registerTool({
		name: "request_human_input",
		label: "Request Human Input",
		description: "向用户发起非阻塞提问并确定性结束本轮对话（禁止同批调用其他工具）。适用于需求歧义澄清或方案确认。",
		promptSnippet: "向用户提出问题并结束本轮等待回复（零阻塞 terminate: true）",
		executionMode: "sequential",
		parameters: RequestHumanInputParams,
		renderResult(result) {
			const details = result.details as
				| { question?: string; options?: string[]; context?: string; headlessDenied?: boolean }
				| undefined;
			const lines: string[] = [];
			if (details?.headlessDenied) {
				lines.push("[Headless 已拒绝提问 — headless_approval_denied]");
			}
			if (details?.context) {
				lines.push(`背景：${details.context}`);
			}
			if (details?.question) {
				lines.push(`问题：${details.question}`);
			}
			if (details?.options && details.options.length > 0) {
				lines.push("选项：");
				for (let i = 0; i < details.options.length; i++) {
					lines.push(`  ${i + 1}. ${details.options[i]}`);
				}
			}
			const fallback =
				result.content
					.filter((b): b is { type: "text"; text: string } => b.type === "text")
					.map((b) => b.text)
					.join("\n") || "(已向用户提问)";
			return new Text(lines.length > 0 ? lines.join("\n") : fallback, 0, 0);
		},
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const runId = options.getActiveRunId?.();
			const question = params.question.trim();
			const optsList = params.options?.map((o) => o.trim()).filter(Boolean);
			const contextText = params.context?.trim();

			if (!ctx.hasUI) {
				const audit = auditStore.record({
					sessionId: ctx.sessionManager.getSessionId(),
					runId,
					tool: "request_human_input",
					targetScope: "host_system",
					triggerSource: "request_human_input",
					kind: "input",
					actionSummary: question,
					approved: false,
					decision: "headless_denied",
					reason: "headless_approval_denied：无人值守模式无法收集用户输入",
				});
				options.onHeadlessAskDenied?.(question);
				return {
					content: [
						{
							type: "text",
							text: `headless_approval_denied (audit_id=${audit.id})：无人值守模式拒绝挂起提问。问题：${question}`,
						},
					],
					details: {
						question,
						options: optsList,
						context: contextText,
						headlessDenied: true,
						auditId: audit.id,
					},
					terminate: true,
				};
			}

			// Synchronously mark calledAskTool = true and record audit; NEVER await user input!
			options.onWaitStateChange?.("waiting_for_input", question);
			const audit = auditStore.record({
				sessionId: ctx.sessionManager.getSessionId(),
				runId,
				tool: "request_human_input",
				targetScope: "host_system",
				triggerSource: "request_human_input",
				kind: "input",
				actionSummary: question,
				decision: "asked_user",
				response: contextText,
			});

			const formatted = [
				`已向用户发起提问（audit_id=${audit.id}），请等待用户下一条消息回复。`,
				...(contextText ? [`背景：${contextText}`] : []),
				`问题：${question}`,
				...(optsList && optsList.length > 0
					? [`选项：${optsList.map((o, i) => `${i + 1}. ${o}`).join(" | ")}`]
					: []),
			].join("\n");

			return {
				content: [{ type: "text", text: formatted }],
				details: {
					question,
					options: optsList,
					context: contextText,
					asked: true,
					auditId: audit.id,
				},
				terminate: true,
			};
		},
	});

	return auditStore;
}
