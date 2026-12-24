// Unified command security & execution pipeline `runControlledCommand` (Sections 1.4, 4.3.3, 4.3.4, 4.5.2).
// Shared by BOTH `bash` (Docker or Git Bash host-fallback) AND `todo.verify_cmd` (sync + regression rerun).

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateTail } from "@earendil-works/pi-coding-agent";
import type { AssistantConfig } from "../config.ts";
import { sha256Hex } from "../runtime/idempotency-ledger.ts";
import { normalizeWindowsPath } from "../runtime/path-utils.ts";
import type { DockerSandboxExecutor } from "../sandbox/docker-executor.ts";
import { stripCredentialsFromEnv } from "../secrets/credential-store.ts";
import { type HitlAuditStore, requestHumanApproval, SECURITY_POLICY_VERSION } from "../tools/hitl.ts";
import type { WorkspacePaths } from "../workspace.ts";
import {
	analyzeHostBashCommand,
	detectGitBashPath,
	HOST_EXEC_POLICY_VERSION,
	isEligibleForStrictReadOnlyHostWhitelist,
	type RunScriptExemptionStore,
} from "./host-exec-policy.ts";
import {
	applySidecarTruncationGuard,
	buildSidecarPayload,
	type SidecarCircuitBreaker,
	type SidecarReviewerFn,
	type SidecarVerdictCache,
} from "./sidecar.ts";

const DEFAULT_CMD_TIMEOUT_MS = 60_000;
const MAX_CMD_TIMEOUT_MS = 300_000;
const MAX_CAPTURE_BYTES = 10 * 1024 * 1024;
const C1_PREVIEW_MAX_BYTES = 8192;
const C1_PREVIEW_MAX_LINES = 200;

export interface ControlledCommandRequest {
	command: string;
	cwd: string;
	timeoutMs?: number;
	allowNetwork?: boolean;
	triggerSource: string;
	toolCallId?: string;
	signal?: AbortSignal;
	/** Optional task context for Layer 3 dialog & audit. */
	ctx?: Pick<ExtensionContext, "hasUI" | "ui" | "sessionManager"> & { abort?: () => void };
}

export interface ControlledCommandOutcome {
	ok: boolean;
	exitCode: number | null;
	output: string;
	timedOut?: boolean;
	aborted?: boolean;
	rejectedByUser?: boolean;
	securityBlocked?: boolean;
	headlessDenied?: boolean;
	errorCode?: "SECURITY_BLOCKED" | "SIDECAR_FAIL_CLOSED" | "SANDBOX_UNAVAILABLE" | "USER_REJECTED" | "TOOL_TIMEOUT";
	executionEnv: "docker" | "host_fallback";
}

export interface ControlledCommandDeps {
	config: AssistantConfig;
	workspace: WorkspacePaths;
	hitlStore: HitlAuditStore;
	sidecarReviewer: SidecarReviewerFn;
	sidecarCache: SidecarVerdictCache;
	securityBreaker: SidecarCircuitBreaker;
	scriptExemptions: RunScriptExemptionStore;
	dockerExecutor?: DockerSandboxExecutor;
	getActiveRunId: () => string | undefined;
	isTainted: () => boolean;
	markTainted?: (source: string, reason?: string) => void;
	wasScriptModifiedInSession?: (normPath: string) => boolean;
	onWaitStateChange?: (state: "waiting_for_approval" | "running", reason: string) => void;
	onSecurityBreakerTripped?: (runId: string | undefined, reasons: string[]) => void;
	hostProcessRunner?: HostBashRunner;
	gitBashProbe?: () => ReturnType<typeof detectGitBashPath>;
}

export type HostBashRunner = (params: {
	bashPath: string;
	command: string;
	cwd: string;
	env: Record<string, string>;
	timeoutMs: number;
	signal?: AbortSignal;
}) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;

/**
 * Default Windows Git Bash runner enforcing:
 * - UTF-8 encoding hygiene (`PYTHONUTF8=1`, `PYTHONIOENCODING=utf-8`, `LANG=C.UTF-8`)
 * - Non-interactive guards (`PAGER=cat`, `GIT_PAGER=cat`, `GIT_TERMINAL_PROMPT=0`, `stdin: ignore`)
 * - Credential-stripped env
 * - Windows process tree kill (`taskkill /pid <pid> /T /F`) on timeout or abort
 * - 10MB memory capture hard cap to prevent OOM.
 */
export const defaultHostBashRunner: HostBashRunner = (params) =>
	new Promise((resolvePromise) => {
		const child = spawn(params.bashPath, ["--noprofile", "--norc", "-c", params.command], {
			cwd: params.cwd,
			env: params.env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});

		let stdoutBytes = 0;
		let stderrBytes = 0;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let truncatedOomGuard = false;
		let timedOut = false;
		let settled = false;

		const killTree = () => {
			const pid = child.pid;
			if (!pid) return;
			if (process.platform === "win32") {
				try {
					execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
						stdio: "ignore",
						timeout: 5000,
					});
				} catch {
					try {
						child.kill("SIGKILL");
					} catch {
						// Ignore already-exited process
					}
				}
			} else {
				try {
					child.kill("SIGKILL");
				} catch {
					// Ignore already-exited process
				}
			}
		};

		const finish = (exitCode: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			params.signal?.removeEventListener("abort", onAbort);
			const stdout = Buffer.concat(stdoutChunks).toString("utf8");
			let stderr = Buffer.concat(stderrChunks).toString("utf8");
			if (truncatedOomGuard) {
				stderr += "\n[输出流达 10MB 内存硬上限，已截断防 OOM]";
			}
			resolvePromise({ exitCode, stdout, stderr, timedOut });
		};

		const onAbort = () => {
			timedOut = true;
			killTree();
		};
		params.signal?.addEventListener("abort", onAbort, { once: true });

		const timer = setTimeout(() => {
			timedOut = true;
			killTree();
		}, params.timeoutMs);

		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdoutBytes >= MAX_CAPTURE_BYTES) {
				truncatedOomGuard = true;
				return;
			}
			const take = Math.min(chunk.byteLength, MAX_CAPTURE_BYTES - stdoutBytes);
			stdoutChunks.push(chunk.subarray(0, take));
			stdoutBytes += take;
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderrBytes >= MAX_CAPTURE_BYTES) {
				truncatedOomGuard = true;
				return;
			}
			const take = Math.min(chunk.byteLength, MAX_CAPTURE_BYTES - stderrBytes);
			stderrChunks.push(chunk.subarray(0, take));
			stderrBytes += take;
		});
		child.on("error", (err) => {
			stderrChunks.push(Buffer.from(`\nGit Bash spawn error: ${err.message}`, "utf8"));
			finish(-1);
		});
		child.on("close", (code) => {
			finish(code);
		});
	});

/** Build clean UTF-8 Windows Git Bash environment (all provider credentials stripped!). */
export function buildHostFallbackEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const clean = stripCredentialsFromEnv(baseEnv);
	return {
		...clean,
		PYTHONUTF8: "1",
		PYTHONIOENCODING: "utf-8",
		LANG: "C.UTF-8",
		PAGER: "cat",
		GIT_PAGER: "cat",
		GIT_TERMINAL_PROMPT: "0",
	};
}

/**
 * Execute any `bash` or `todo.verify_cmd` command through the unified 4-layer security pipeline.
 */
export async function runControlledCommand(
	req: ControlledCommandRequest,
	deps: ControlledCommandDeps,
): Promise<ControlledCommandOutcome> {
	const useDocker = deps.config.flags.dockerSandbox && Boolean(deps.dockerExecutor);
	const executionEnv: "docker" | "host_fallback" = useDocker ? "docker" : "host_fallback";
	const runId = deps.getActiveRunId() ?? "run-untracked";
	const sessionId = req.ctx?.sessionManager.getSessionId() ?? "session-untracked";
	const hasUI = Boolean(req.ctx?.hasUI);
	const tainted = deps.isTainted();
	const timeoutMs = Math.min(MAX_CMD_TIMEOUT_MS, Math.max(1000, req.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS));

	// 0. Check consecutive security breaker before running anything
	if (deps.securityBreaker.isTripped()) {
		const reasons = deps.securityBreaker.getRecentReasons();
		deps.onSecurityBreakerTripped?.(runId, reasons);
		return {
			ok: false,
			exitCode: 126,
			output: `SECURITY_BLOCKED：连续 ${deps.securityBreaker.getConsecutiveRejections()} 次安全硬阻断触发熔断（${reasons.join("；")}）。`,
			securityBlocked: true,
			errorCode: "SECURITY_BLOCKED",
			executionEnv,
		};
	}

	// 1. Headless mode strictly refuses host-fallback `bash` / `verify_cmd`!
	if (!hasUI && executionEnv === "host_fallback") {
		deps.securityBreaker.recordRejection("headless_host_fallback_denied");
		return {
			ok: false,
			exitCode: 126,
			output:
				"SANDBOX_UNAVAILABLE：Headless 无人值守模式禁止在无 Docker 隔离的宿主机降级态执行命令（fail-closed）。",
			headlessDenied: true,
			securityBlocked: true,
			errorCode: "SANDBOX_UNAVAILABLE",
			executionEnv,
		};
	}

	// 2. Deterministic Bash lexical + Layer 1 path boundary analysis
	const analysis = analyzeHostBashCommand(req.command, {
		cwd: req.cwd,
		workspaceRoot: deps.workspace.root,
		extraReadDenyGlobs: deps.config.security.extraReadDenyGlobs,
	});
	if (analysis.risk === "blocked") {
		const reasonText = `SECURITY_BLOCKED（${HOST_EXEC_POLICY_VERSION}）：${analysis.reasons.join("；")}`;
		if (deps.securityBreaker.recordRejection(reasonText)) {
			deps.onSecurityBreakerTripped?.(runId, deps.securityBreaker.getRecentReasons());
		}
		deps.hitlStore.record({
			sessionId,
			runId,
			policyVersion: SECURITY_POLICY_VERSION,
			tool: "bash",
			targetScope: executionEnv === "docker" ? "cwd" : "host_system",
			triggerSource: req.triggerSource,
			kind: "security_confirm",
			actionSummary: reasonText,
			approved: false,
			decision: "security_blocked",
			reason: reasonText,
			riskLevel: "high",
			commandPreview: req.command,
		});
		return {
			ok: false,
			exitCode: 126,
			output: reasonText,
			securityBlocked: true,
			errorCode: "SECURITY_BLOCKED",
			executionEnv,
		};
	}

	// 3. Determine whether Layer 3 confirmation is required (before Sidecar deduplication)
	const deterministicHighRisk = analysis.risk === "high" || Boolean(req.allowNetwork);
	const readOnlyWhitelistCandidate =
		executionEnv === "host_fallback" &&
		!deterministicHighRisk &&
		isEligibleForStrictReadOnlyHostWhitelist(analysis, {
			tainted,
			cwd: req.cwd,
			workspaceRoot: deps.workspace.root,
			extraReadDenyGlobs: deps.config.security.extraReadDenyGlobs,
		});

	const scriptExemptionCandidate =
		executionEnv === "host_fallback" &&
		!deterministicHighRisk &&
		!tainted &&
		Boolean(analysis.localScriptPath && existsSync(analysis.localScriptPath));

	let sidecarFailClosed = false;
	let sidecarRequiresApproval = false;
	const reasons: string[] = [...analysis.reasons];

	// 4. Layer 4 Sidecar (always runs for bash / verify_cmd unless deterministic high-risk ALREADY triggers Layer 3 popup!)
	if (!deterministicHighRisk) {
		if (!deps.config.flags.sidecar) {
			sidecarRequiresApproval = true;
			reasons.push("Sidecar 已关闭（Sidecar: off (manual-approval)），强制回落层 3 人工确认。");
		} else {
			const payload = buildSidecarPayload(
				req.triggerSource.startsWith("todo.verify_cmd") ? "todo.verify_cmd" : "bash",
				{ command: req.command, allow_network: Boolean(req.allowNetwork) },
				req.cwd,
				deps.workspace,
				{
					executionEnv,
					targetScope: executionEnv === "docker" ? "cwd" : "host_system",
					tainted,
				},
			);
			const argsSha = sha256Hex(JSON.stringify({ command: req.command, allowNetwork: Boolean(req.allowNetwork) }));
			let verdict = deps.sidecarCache.get(payload, runId, argsSha);
			if (!verdict) {
				try {
					verdict = await deps.sidecarReviewer(payload);
				} catch (err) {
					verdict = {
						verdict: "require_approval",
						risk_categories: ["sidecar_fail_closed"],
						reason: `SIDECAR_FAIL_CLOSED: ${err instanceof Error ? err.message : String(err)}`,
						failClosed: true,
						decision: "confirm",
						risk: "high",
					};
				}
				verdict = applySidecarTruncationGuard(payload, verdict);
				deps.sidecarCache.set(payload, runId, argsSha, verdict);
			}

			if (verdict.verdict === "block") {
				const blockText = `SECURITY_BLOCKED（Sidecar 硬阻断）：${verdict.reason}`;
				if (deps.securityBreaker.recordRejection(blockText)) {
					deps.onSecurityBreakerTripped?.(runId, deps.securityBreaker.getRecentReasons());
				}
				deps.hitlStore.record({
					sessionId,
					runId,
					policyVersion: SECURITY_POLICY_VERSION,
					tool: "bash",
					targetScope: executionEnv === "docker" ? "cwd" : "host_system",
					triggerSource: req.triggerSource,
					kind: "security_confirm",
					actionSummary: blockText,
					approved: false,
					decision: "security_blocked",
					reason: blockText,
					riskLevel: "high",
					commandPreview: req.command,
				});
				return {
					ok: false,
					exitCode: 126,
					output: blockText,
					securityBlocked: true,
					errorCode: "SECURITY_BLOCKED",
					executionEnv,
				};
			}

			if (verdict.failClosed) {
				sidecarFailClosed = true;
				sidecarRequiresApproval = true;
				reasons.push(verdict.reason);
			} else if (verdict.verdict === "require_approval") {
				sidecarRequiresApproval = true;
				reasons.push(`Sidecar 建议人工确认：${verdict.reason}`);
			}
		}
	}

	// Headless Sidecar Fail-Closed hard block
	if (!hasUI && sidecarFailClosed) {
		deps.securityBreaker.recordRejection("SIDECAR_FAIL_CLOSED");
		return {
			ok: false,
			exitCode: 126,
			output: `SIDECAR_FAIL_CLOSED：${reasons.join("；")}`,
			securityBlocked: true,
			headlessDenied: true,
			errorCode: "SIDECAR_FAIL_CLOSED",
			executionEnv,
		};
	}

	// Check exemptions (invalidated whenever Sidecar fail-closed or branch tainted!)
	const exemptByReadOnlyWhitelist =
		readOnlyWhitelistCandidate &&
		!sidecarFailClosed &&
		!sidecarRequiresApproval &&
		!tainted &&
		deps.config.flags.sidecar;
	const exemptByRunScript =
		scriptExemptionCandidate &&
		!sidecarFailClosed &&
		!sidecarRequiresApproval &&
		!tainted &&
		deps.config.flags.sidecar &&
		Boolean(analysis.localScriptPath && deps.scriptExemptions.isExempt(runId, req.cwd, analysis.localScriptPath));

	const needsLayer3 =
		deterministicHighRisk ||
		sidecarRequiresApproval ||
		(executionEnv === "host_fallback" && !exemptByReadOnlyWhitelist && !exemptByRunScript);

	if (needsLayer3) {
		let scriptPreview: string | undefined;
		let scriptModifiedInSession = false;
		if (executionEnv === "host_fallback" && analysis.localScriptPath && existsSync(analysis.localScriptPath)) {
			try {
				scriptPreview = readFileSync(analysis.localScriptPath, "utf8");
				scriptModifiedInSession = Boolean(
					deps.wasScriptModifiedInSession?.(normalizeWindowsPath(analysis.localScriptPath, req.cwd)),
				);
			} catch {
				scriptPreview = undefined;
			}
		}

		const fallbackNotice =
			executionEnv === "host_fallback"
				? "⚠️ 无 Docker 宿主机降级态：脚本具备宿主机联网能力与当前 Windows 用户本地文件系统读写权限，无容器隔离。"
				: req.allowNetwork
					? `⚠️ Docker 沙箱申请临时开放网络出口（tainted=${tainted ? "true" : "false"}）。`
					: undefined;

		const summaryParts = [
			...(fallbackNotice ? [fallbackNotice] : []),
			...(reasons.length > 0 ? reasons : [`执行命令（${executionEnv}）`]),
		];

		const allowRunScriptLabel =
			scriptExemptionCandidate && !sidecarFailClosed && deps.config.flags.sidecar && analysis.localScriptPath
				? "[R] 本轮免重复确认此脚本 (绑定 runId + cwd + script sha256)"
				: undefined;

		const decision = await requestHumanApproval(
			deps.hitlStore,
			req.ctx ?? { hasUI: false, ui: {} as ExtensionContext["ui"] },
			{
				sessionId,
				runId,
				toolCallId: req.toolCallId,
				policyVersion: SECURITY_POLICY_VERSION,
				tool: "bash",
				args: { command: req.command, allow_network: Boolean(req.allowNetwork) },
				targetScope: req.allowNetwork ? "host_network" : executionEnv === "docker" ? "cwd" : "host_system",
				cwd: req.cwd,
				triggerSource: req.triggerSource,
				executionEnv,
				kind: "security_confirm",
				actionSummary: summaryParts.join(" | "),
				riskLevel: "high",
				commandPreview: req.command,
				scriptPreview,
				scriptModifiedInSession,
				allowRunScriptExemptionLabel: allowRunScriptLabel,
			},
			deps.onWaitStateChange,
		);

		if (decision.outcome === "abort_task") {
			return {
				ok: false,
				exitCode: 130,
				output: "用户中止了整次任务 (user_aborted)。",
				aborted: true,
				errorCode: "USER_REJECTED",
				executionEnv,
			};
		}

		if (!decision.approved) {
			return {
				ok: false,
				exitCode: 126,
				output: `USER_REJECTED（audit_id=${decision.auditId}）：${decision.reason ?? "用户拒绝执行该命令"}`,
				rejectedByUser: true,
				headlessDenied: decision.outcome === "headless_denied",
				errorCode: "USER_REJECTED",
				executionEnv,
			};
		}

		if (decision.outcome === "allow_run_script" && analysis.localScriptPath) {
			deps.scriptExemptions.grant(runId, req.cwd, analysis.localScriptPath);
		}
	}

	// Execution passed security checks -> reset consecutive security block breaker
	deps.securityBreaker.recordAllow();

	if (req.allowNetwork) {
		deps.markTainted?.("bash:allow_network", "沙箱临时放行网络出口");
	}

	// 5. Execute in Docker OR fail-closed Git Bash host-fallback
	if (useDocker && deps.dockerExecutor) {
		const res = await deps.dockerExecutor.execute(
			{ command: req.command, timeoutMs, allowNetwork: Boolean(req.allowNetwork) },
			req.signal,
		);
		const rawOut = [res.stdout, res.stderr ? `[stderr]\n${res.stderr}` : ""].filter(Boolean).join("\n\n");
		const trunc = truncateTail(rawOut, { maxBytes: C1_PREVIEW_MAX_BYTES, maxLines: C1_PREVIEW_MAX_LINES });
		return {
			ok: res.ok,
			exitCode: res.exitCode,
			output: res.timedOut
				? `[TOOL_TIMEOUT] Docker 沙箱超时已终止 (${timeoutMs}ms)\n${trunc.content}`
				: trunc.content || "(无输出)",
			timedOut: res.timedOut,
			errorCode: res.timedOut ? "TOOL_TIMEOUT" : undefined,
			executionEnv: "docker",
		};
	}

	const probe = deps.gitBashProbe ? deps.gitBashProbe() : detectGitBashPath();
	if (!probe.available || !probe.path) {
		return {
			ok: false,
			exitCode: 127,
			output: `SANDBOX_UNAVAILABLE：${probe.reason ?? "Git Bash 不可用"}`,
			errorCode: "SANDBOX_UNAVAILABLE",
			executionEnv: "host_fallback",
		};
	}

	const runner = deps.hostProcessRunner ?? defaultHostBashRunner;
	const hostRes = await runner({
		bashPath: probe.path,
		command: req.command,
		cwd: req.cwd,
		env: buildHostFallbackEnv(),
		timeoutMs,
		signal: req.signal,
	});
	const rawOut = [hostRes.stdout, hostRes.stderr ? `[stderr]\n${hostRes.stderr}` : ""].filter(Boolean).join("\n\n");
	const trunc = truncateTail(rawOut, { maxBytes: C1_PREVIEW_MAX_BYTES, maxLines: C1_PREVIEW_MAX_LINES });
	return {
		ok: !hostRes.timedOut && hostRes.exitCode === 0,
		exitCode: hostRes.timedOut ? 124 : hostRes.exitCode,
		output: hostRes.timedOut
			? `[TOOL_TIMEOUT] 宿主机命令执行超时已强杀进程树 (${timeoutMs}ms)\n${trunc.content}`
			: trunc.content || "(无输出)",
		timedOut: hostRes.timedOut,
		errorCode: hostRes.timedOut ? "TOOL_TIMEOUT" : undefined,
		executionEnv: "host_fallback",
	};
}
