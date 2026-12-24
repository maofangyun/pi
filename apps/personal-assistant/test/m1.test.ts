// Milestone 1 offline deterministic unit tests (Chapter 1, 1A scope):
// - Windows path normalization, project_key identity, Hard Deny-list priority over cwd Allow-list, & high-risk cwd Layer 3 escalation
// - TypeBox layered config (defaults < global < workspace < CLI), workspace forbidden-override redlines, safe diagnostic mode, Hot-Reload vs Session-Locked, & 28 AssistantErrorCodes
// - Four-zone workspace initialization, knowledge/ single Git repo (main, local identity, path-scoped commits), StateDatabase WAL & corrupted-DB self-healing rebuild, & WorkspaceWriterLock
// - Streamlined TaskRun state machine, waiting_for_approval duration timer pause, 25-iter / 15m / token-OR-cost budget guardrails, parentRunId inheritance, superseded closure, request_human_input gate, & orphan convergence
// - Single-blob DPAPI CredentialStore batch decrypt + mtime cross-instance refresh + stripCredentialsFromEnv, SharedOllamaClient 4-level priority preemption & <= 1,750T budget, AsyncCloudBackoffCoordinator, & DeepSeek reasoning_content protocol tests.

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message, Model } from "@earendil-works/pi-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	AssistantConfigError,
	LayeredConfigManager,
	loadAssistantConfig,
	loadAssistantConfigSafe,
	saveGlobalConfigFile,
} from "../src/config.ts";
import { ASSISTANT_STATUS_CUSTOM_TYPE, foldFrozenStatusIntoUserMessages } from "../src/context/status-bar.ts";
import { TodoStore } from "../src/context/todo.ts";
import { ALL_ASSISTANT_ERROR_CODES, getErrorCodeMeta, normalizeToAssistantError } from "../src/errors.ts";
import { AsyncCloudBackoffCoordinator, ModelRouter } from "../src/runtime/model-router.ts";
import { isLoopbackOllamaUrl, OLLAMA_PRIORITY, SharedOllamaClient } from "../src/runtime/ollama-client.ts";
import {
	computeProjectIdentity,
	evaluateWriteBoundary,
	isHighRiskCwd,
	normalizeWindowsPath,
} from "../src/runtime/path-utils.ts";
import {
	checkIndexSignatureCompatibility,
	checkSchemaVersion,
	SchemaVersionError,
} from "../src/runtime/schema-version.ts";
import { rebuildCorruptedStateDb, StateDatabase } from "../src/runtime/state-db.ts";
import { evaluateRunCompletionOutcome, TaskRunManager, TaskRunTransitionError } from "../src/runtime/task-run.ts";
import { generateUlid } from "../src/runtime/ulid.ts";
import { isProcessAlive, WorkspaceWriterLock } from "../src/runtime/writer-lock.ts";
import {
	BUILTIN_PROVIDER_ENV_BLACKLIST,
	type CredentialCipher,
	CredentialStore,
	stripCredentialsFromEnv,
} from "../src/secrets/credential-store.ts";
import { commitKnowledgePaths, initWorkspace } from "../src/workspace.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("M1.1 Windows Path Normalization, Project Identity & Hard Deny-list Priority (§1.3)", () => {
	it("normalizes Windows extended prefixes, drive letters, trailing slashes, and junctions deterministically", () => {
		expect(normalizeWindowsPath("C:\\")).toBe("c:/");
		expect(normalizeWindowsPath("D:\\Projects\\Demo\\")).toBe("d:/projects/demo");
		expect(normalizeWindowsPath("\\\\?\\D:\\Projects\\Demo\\Sub\\")).toBe("d:/projects/demo/sub");
		expect(normalizeWindowsPath("\\\\?\\UNC\\Server01\\Share\\Docs\\")).toBe("//server01/share/docs");

		const dir = createTempDir("pa-m1-junction-");
		const realTarget = join(dir, "RealTargetDir");
		const junctionLink = join(dir, "JunctionAlias");
		mkdirSync(realTarget, { recursive: true });
		writeFileSync(join(realTarget, "note.md"), "# hello\n", "utf8");
		symlinkSync(realTarget, junctionLink, "junction");

		expect(normalizeWindowsPath(join(junctionLink, "note.md"))).toBe(
			normalizeWindowsPath(join(realTarget, "note.md")),
		);
	});

	it("computes project_key=null for workspace/drive-root/home/AppData and resolves Git root for repo subdirs", () => {
		const sandbox = createTempDir("pa-m1-projkey-");
		const fakeHome = join(sandbox, "UserHome");
		const fakeAppData = join(fakeHome, "AppData", "Roaming");
		const fakeLocalAppData = join(fakeHome, "AppData", "Local");
		const wsRoot = join(sandbox, "assistant-workspace");
		const gitRepo = join(sandbox, "repos", "my-service");
		const gitSub = join(gitRepo, "packages", "core");
		const plainProj = join(sandbox, "plain-project");

		for (const p of [fakeHome, join(fakeHome, "Desktop"), fakeAppData, fakeLocalAppData, wsRoot, gitSub, plainProj]) {
			mkdirSync(p, { recursive: true });
		}
		mkdirSync(join(gitRepo, ".git"), { recursive: true });

		const mockEnv: NodeJS.ProcessEnv = {
			USERPROFILE: fakeHome,
			APPDATA: fakeAppData,
			LOCALAPPDATA: fakeLocalAppData,
			WINDIR: "C:\\Windows",
		};

		// Null project_key directories
		expect(computeProjectIdentity(wsRoot, wsRoot, mockEnv).projectKey).toBeNull();
		expect(computeProjectIdentity(join(wsRoot, "knowledge", "notes"), wsRoot, mockEnv).projectKey).toBeNull();
		expect(computeProjectIdentity("C:\\", wsRoot, mockEnv).projectKey).toBeNull();
		expect(computeProjectIdentity(fakeHome, wsRoot, mockEnv).projectKey).toBeNull();
		expect(computeProjectIdentity(join(fakeHome, "Desktop"), wsRoot, mockEnv).projectKey).toBeNull();
		expect(computeProjectIdentity(fakeAppData, wsRoot, mockEnv).projectKey).toBeNull();

		// Git subdirectory -> normalized Git repo root
		const gitId = computeProjectIdentity(gitSub, wsRoot, mockEnv);
		expect(gitId.projectKey).toBe(normalizeWindowsPath(gitRepo));
		expect(gitId.projectLabel).toBe("my-service");

		// Concrete non-Git project directory -> normalized cwd
		const plainId = computeProjectIdentity(plainProj, wsRoot, mockEnv);
		expect(plainId.projectKey).toBe(normalizeWindowsPath(plainProj));
		expect(plainId.projectLabel).toBe("plain-project");
	});

	it("enforces Hard Deny-list absolute priority over cwd Allow-list and escalates high-risk cwds to Layer 3", () => {
		const sandbox = createTempDir("pa-m1-bounds-");
		const fakeHome = join(sandbox, "Home");
		const fakeAppData = join(fakeHome, "AppData", "Roaming");
		const fakePiDir = join(fakeHome, ".pi", "agent");
		const wsRoot = join(sandbox, "ws");
		const repoCwd = join(sandbox, "repo");
		mkdirSync(repoCwd, { recursive: true });
		initWorkspace(wsRoot);

		const env: NodeJS.ProcessEnv = {
			USERPROFILE: fakeHome,
			APPDATA: fakeAppData,
			LOCALAPPDATA: join(fakeHome, "AppData", "Local"),
			PI_CODING_AGENT_DIR: fakePiDir,
			WINDIR: "C:\\Windows",
		};
		const ctx = { cwd: repoCwd, workspaceRoot: wsRoot, env };

		// Regular source file inside normal cwd -> allowed
		expect(evaluateWriteBoundary(join(repoCwd, "src", "index.ts"), ctx).kind).toBe("allow_cwd");

		// Hard Deny-list INSIDE cwd -> MUST be denied despite being inside cwd!
		for (const protectedRel of [
			".git/hooks/pre-commit",
			".git/config",
			".pi/settings.json",
			".vscode/tasks.json",
			".vscode/settings.json",
			".env",
			".env.production",
		]) {
			const res = evaluateWriteBoundary(join(repoCwd, protectedRel), ctx);
			expect(res.kind).toBe("deny");
			if (res.kind === "deny") {
				expect(res.code).toBe("SECURITY_BLOCKED");
			}
		}

		// Workspace zones & system trust roots -> strictly enforced even if cwd === wsRoot!
		const wsCtx = { cwd: wsRoot, workspaceRoot: wsRoot, env };
		expect(evaluateWriteBoundary(join(wsRoot, "assistant.config.json"), wsCtx).kind).toBe("deny");
		expect(evaluateWriteBoundary(join(wsRoot, "evidence", "raw_docs", "a.pdf"), wsCtx).kind).toBe("deny");
		expect(evaluateWriteBoundary(join(wsRoot, "state", "state.sqlite"), wsCtx).kind).toBe("deny");
		expect(evaluateWriteBoundary(join(wsRoot, "index", "knowledge.sqlite"), wsCtx).kind).toBe("deny");
		expect(evaluateWriteBoundary(join(wsRoot, "knowledge", "memory", "profile", "identity.yaml"), wsCtx).kind).toBe(
			"deny",
		);
		expect(evaluateWriteBoundary(join(fakeAppData, "pi-assistant", "credentials.dat"), wsCtx).kind).toBe("deny");
		expect(evaluateWriteBoundary(join(fakePiDir, "trust.json"), wsCtx).kind).toBe("deny");

		// Controlled workspace zones
		expect(evaluateWriteBoundary(join(wsRoot, "knowledge", "notes", "topic.md"), ctx).kind).toBe("allow_notes");
		expect(evaluateWriteBoundary(join(wsRoot, "knowledge", "experience", "sop.md"), ctx).kind).toBe(
			"require_diff_approval",
		);

		// High-risk cwds (drive root, %USERPROFILE%, ancestor of assistant-workspace) escalate arbitrary writes to Layer 3
		expect(isHighRiskCwd("D:\\", wsRoot, env).highRisk).toBe(true);
		expect(isHighRiskCwd(fakeHome, wsRoot, env).highRisk).toBe(true);
		expect(isHighRiskCwd(sandbox, wsRoot, env).highRisk).toBe(true); // ancestor of wsRoot!
		const ancestorWrite = evaluateWriteBoundary(join(sandbox, "random.txt"), {
			cwd: sandbox,
			workspaceRoot: wsRoot,
			env,
		});
		expect(ancestorWrite.kind).toBe("require_layer3_approval");
	});
});

describe("M1.2 TypeBox Layered Config, Forbidden Workspace Overrides, Safe Diagnostic Mode & 28 Error Codes (§1.6)", () => {
	it("merges Defaults < Global < Workspace < CLI, blocks forbidden workspace overrides, and enters diagnostic mode on corrupt config", () => {
		const dir = createTempDir("pa-m1-cfg-");
		const globalCfgPath = join(dir, "appdata", "assistant.config.json");
		const wsDir = join(dir, "workspace");
		mkdirSync(wsDir, { recursive: true });

		saveGlobalConfigFile(
			{
				workspacePath: wsDir,
				models: {
					primary: {
						provider: "deepseek",
						modelId: "deepseek-reasoner",
						thinking: "medium",
						baseUrl: "https://api.deepseek.com",
						credentialRef: "pi-assistant/deepseek",
						contextWindow: 128_000,
						maxOutputTokens: 32_768,
					},
				},
				runtime: {
					maxIterations: 20,
					maxDurationSec: 600,
					maxTokensPerRun: 150_000,
					maxCostCnyPerRun: 1.5,
					disabledTools: [],
				},
			},
			globalCfgPath,
		);

		// Valid workspace override (e.g. thinking level & maxIterations) + CLI override
		writeFileSync(
			join(wsDir, "assistant.config.json"),
			JSON.stringify({
				runtime: { maxIterations: 12 },
			}),
			"utf8",
		);

		const merged = loadAssistantConfig({
			globalConfigPath: globalCfgPath,
			runtimeOverride: {
				models: { primary: { thinking: "low" } },
			},
		});
		expect(merged.workspacePath).toBe(wsDir);
		expect(merged.runtime.maxIterations).toBe(12); // workspace overrode global (20 -> 12)
		expect(merged.models.primary.thinking).toBe("low"); // CLI overrode global ("medium" -> "low")

		// Forbidden workspace security/endpoint overrides MUST throw CONFIG_INVALID!
		for (const illegalWsPatch of [
			{ workspacePath: "D:/hijack" },
			{ credentialsPath: "D:/steal.dat" },
			{ flags: { sidecar: false } },
			{ models: { primary: { baseUrl: "https://evil-mitm.example.com/v1" } } },
		]) {
			writeFileSync(join(wsDir, "assistant.config.json"), JSON.stringify(illegalWsPatch), "utf8");
			expect(() => loadAssistantConfig({ globalConfigPath: globalCfgPath })).toThrow(AssistantConfigError);
		}

		// Corrupted JSON enters safe diagnostic fallback without crashing startup so /doctor & /setup remain runnable
		writeFileSync(join(wsDir, "assistant.config.json"), "{ invalid-json-syntax ", "utf8");
		const safeLoad = loadAssistantConfigSafe({ globalConfigPath: globalCfgPath, workspaceDir: wsDir });
		expect(safeLoad.ok).toBe(false);
		if (!safeLoad.ok) {
			expect(safeLoad.kind).toBe("diagnostic_fallback");
			expect(safeLoad.error.code).toBe("CONFIG_INVALID");
			expect(safeLoad.fallbackConfig.workspacePath).toBe(wsDir);
		}

		// Hot-Reload vs Session-Locked separation protects Prompt Cache prefix mid-session
		rmSync(join(wsDir, "assistant.config.json"), { force: true });
		const cleanCfg = loadAssistantConfig({ globalConfigPath: globalCfgPath });
		const mgr = new LayeredConfigManager(cleanCfg);
		const initialLocked = mgr.getSessionLockedSnapshot();
		expect(initialLocked.userProfileMaxTokens).toBe(1500);

		const hotRes = mgr.applyRuntimePatch({
			runtime: { maxIterations: 30 },
			context: { userProfileMaxTokens: 900 },
		});
		expect(hotRes.updatedHotReload).toBe(true);
		expect(hotRes.requiresNextSession).toBe(true);
		expect(mgr.getLiveConfig().runtime.maxIterations).toBe(30); // Hot-Reload took effect immediately
		expect(mgr.getSessionLockedSnapshot().userProfileMaxTokens).toBe(1500); // Session-Locked stayed frozen!
	});

	it("defines all 35 standard AssistantErrorCodes and normalizes Node/SQLite/timeout boundaries cleanly", () => {
		expect(ALL_ASSISTANT_ERROR_CODES).toHaveLength(35);
		for (const code of ALL_ASSISTANT_ERROR_CODES) {
			const meta = getErrorCodeMeta(code);
			expect(meta.retryable).toEqual(expect.any(Boolean));
			expect(meta.recoveryHint.length).toBeGreaterThan(2);
		}

		const enoent = Object.assign(new Error("no such file"), { code: "ENOENT" });
		expect(normalizeToAssistantError(enoent).code).toBe("IO_ERROR");

		const sqliteBusy = new Error("database is locked (SQLITE_BUSY)");
		expect(normalizeToAssistantError(sqliteBusy).code).toBe("LOCK_TIMEOUT");
	});
});

describe("M1.3 Four-Zone Workspace, Single knowledge/ Git Repo, StateDatabase Self-Healing & Single-Writer Lock (§1.3)", () => {
	it("initializes four zones, single knowledge/ Git repo on main with local fallback identity, and path-scoped commits", () => {
		const wsDir = createTempDir("pa-m1-ws-");
		const init = initWorkspace(wsDir);

		expect(existsSync(init.paths.evidenceDir)).toBe(true);
		expect(existsSync(init.paths.rawDocsDir)).toBe(true);
		expect(existsSync(init.paths.parsedCacheDir)).toBe(true);
		expect(existsSync(init.paths.knowledgeDir)).toBe(true);
		expect(existsSync(init.paths.notesDir)).toBe(true);
		expect(existsSync(init.paths.experienceDir)).toBe(true);
		expect(existsSync(init.paths.profileDir)).toBe(true);
		expect(existsSync(init.paths.eventsDir)).toBe(true);
		expect(existsSync(init.paths.stateDir)).toBe(true);
		expect(existsSync(init.paths.indexDir)).toBe(true);
		expect(init.gitInitialized).toBe(true);
		expect(init.gitBranch).toBe("main");

		// Root workspace itself MUST NOT be a git repository (only knowledge/ is!)
		expect(existsSync(join(wsDir, ".git"))).toBe(false);
		expect(existsSync(join(init.paths.knowledgeDir, ".git"))).toBe(true);

		const gitignore = readFileSync(join(init.paths.knowledgeDir, ".gitignore"), "utf8");
		expect(gitignore).toContain("*.lock");
		expect(gitignore).toContain("~$*");

		// Path-scoped commit leaves dirty unrelated note untouched
		const noteA = join(init.paths.notesDir, "a.md");
		const noteB = join(init.paths.notesDir, "b.md");
		writeFileSync(noteA, "# Note A\n", "utf8");
		writeFileSync(noteB, "# Note B (work in progress)\n", "utf8");

		const commitRes = commitKnowledgePaths(init.paths.knowledgeDir, [noteA], "notes: add a.md");
		expect(commitRes.committed).toBe(true);

		const porcelain = execFileSync("git", ["status", "--porcelain"], {
			cwd: init.paths.knowledgeDir,
			encoding: "utf8",
		});
		expect(porcelain).not.toContain("notes/a.md");
		expect(porcelain).toContain("notes/b.md");
	});

	it("backs up corrupted state.sqlite and reconstructs session registry from evidence/sessions/*.jsonl", () => {
		const wsDir = createTempDir("pa-m1-statedb-");
		const { paths } = initWorkspace(wsDir);

		// Seed 2 raw session JSONL headers in evidence/sessions/
		writeFileSync(
			join(paths.sessionsDir, "sess-alpha.jsonl"),
			[
				JSON.stringify({
					type: "session",
					id: "sess-alpha",
					cwd: wsDir,
					timestamp: "2026-11-01T08:00:00.000Z",
				}),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-11-01T08:01:00.000Z",
					message: { role: "user", content: "测试坏库自愈恢复标题" },
				}),
			].join("\n"),
			"utf8",
		);

		// Write garbage bytes to state/state.sqlite
		writeFileSync(paths.stateDbPath, "NOT_A_VALID_SQLITE_HEADER_CORRUPTED_BYTES", "utf8");

		const rebuilt = rebuildCorruptedStateDb({
			stateDbPath: paths.stateDbPath,
			sessionsDir: paths.sessionsDir,
			workspaceRoot: paths.root,
		});
		try {
			expect(rebuilt.backupPath).toBeDefined();
			expect(existsSync(rebuilt.backupPath!)).toBe(true);
			expect(rebuilt.restoredSessions).toBe(1);
			expect(rebuilt.db.checkIntegrity().ok).toBe(true);
			expect(rebuilt.db.getSession("sess-alpha")?.title).toContain("测试坏库自愈恢复标题");
		} finally {
			rebuilt.db.close();
		}
	});

	it("enforces single-writer lock, read-only secondary degradation, anti-PID-reuse passive takeover, and quit-only release", () => {
		const dir = createTempDir("pa-m1-wlock-");
		const lockPath = join(dir, "state", "writer.lock");
		const aliveProcesses = new Map<number, string>([
			[1001, "2026-11-28T09:00:00.000Z"],
			[2002, "2026-11-28T09:05:00.000Z"],
		]);
		const mockAlive = (pid: number, startedAt?: string) => {
			const actualStart = aliveProcesses.get(pid);
			if (!actualStart) return false;
			return !startedAt || actualStart === startedAt;
		};

		const inst1 = new WorkspaceWriterLock({
			lockFilePath: lockPath,
			pid: 1001,
			startedAt: "2026-11-28T09:00:00.000Z",
			isAlive: mockAlive,
		});
		const inst2 = new WorkspaceWriterLock({
			lockFilePath: lockPath,
			pid: 2002,
			startedAt: "2026-11-28T09:05:00.000Z",
			isAlive: mockAlive,
		});

		const acq1 = inst1.acquireOrPassiveTakeover();
		expect(acq1.kind).toBe("writer");
		expect(inst1.isWriter()).toBe(true);

		// Second concurrent instance degrades to read-only
		const acq2 = inst2.acquireOrPassiveTakeover();
		expect(acq2.kind).toBe("readonly");
		if (acq2.kind === "readonly") {
			expect(acq2.statusBanner).toContain("Memory: read-only");
		}
		expect(() => inst2.assertWriterOrThrow()).toThrowError(expect.objectContaining({ code: "LOCK_TIMEOUT" }));

		// Session switches (/new, /resume, /fork, /reload) MUST NOT release writer.lock!
		for (const nonExitReason of ["new", "resume", "fork", "reload"]) {
			expect(inst1.releaseOnShutdown(nonExitReason)).toBe(false);
			expect(inst1.isWriter()).toBe(true);
		}

		// Simulate OS PID reuse after crash: PID 1001 now belongs to a NEW process started at 10:00!
		aliveProcesses.set(1001, "2026-11-28T10:00:00.000Z");
		const takeover = inst2.acquireOrPassiveTakeover();
		expect(takeover.kind).toBe("writer");
		if (takeover.kind === "writer") {
			expect(takeover.tookOverFromPid).toBe(1001);
		}

		// True process quit releases lock file cleanly
		expect(inst2.releaseOnShutdown("quit")).toBe(true);
		expect(existsSync(lockPath)).toBe(false);

		// Real OS check for current process
		expect(isProcessAlive(process.pid)).toBe(true);
		expect(isProcessAlive(process.pid, "1999-01-01T00:00:00.000Z")).toBe(false);
	});
});

describe("M1.4 Streamlined TaskRun State Machine, Approval Timer Pause, Budgets, Inheritance & Orphan Convergence (§1.4)", () => {
	it("pauses active duration timer during waiting_for_approval, allows waiting_for_approval -> cancelled, and enforces 1A budgets", () => {
		const mgr = new TaskRunManager({
			getBudgetLimits: () => ({
				maxIterations: 25,
				maxDurationMs: 15 * 60_000, // 900,000ms
				maxTokensPerRun: 200_000,
				maxCostCnyPerRun: 2.0,
			}),
		});

		const t0 = new Date("2026-11-28T10:00:00.000Z");
		const run = mgr.createRun("s-timer", "审批计时暂停测试", { now: t0 });
		expect(run.status).toBe("running");

		// Run actively for 5 minutes -> enter waiting_for_approval for 30 minutes -> resume for 2 minutes
		const t5m = new Date(t0.getTime() + 5 * 60_000);
		mgr.enterApprovalWait(run.runId, { hasUI: true, now: t5m });
		expect(mgr.getRun(run.runId)?.status).toBe("waiting_for_approval");

		const t35m = new Date(t0.getTime() + 35 * 60_000); // 30 minutes spent waiting for human!
		expect(mgr.getActiveDurationMs(run.runId, t35m)).toBe(5 * 60_000);

		mgr.resumeFromApprovalWait(run.runId, t35m);
		const t37m = new Date(t0.getTime() + 37 * 60_000);
		const updated = mgr.recordBudgetDelta(run.runId, { iterations: 1, tokensUsed: 1000 }, t37m);
		// Active duration is strictly 7m (< 15m), NOT 37m!
		expect(updated.status).toBe("running");
		expect(updated.budgetUsage.activeDurationMs).toBe(7 * 60_000);

		// waiting_for_approval -> cancelled (user aborted entire task at approval dialog)
		const runAbort = mgr.createRun("s-timer", "审批取消整轮任务", { now: t0 });
		mgr.enterApprovalWait(runAbort.runId, { hasUI: true, now: t5m });
		const cancelled = mgr.transition(runAbort.runId, "cancelled", { endReason: "user_aborted", now: t35m });
		expect(cancelled.status).toBe("cancelled");
		expect(cancelled.endReason).toBe("user_aborted");

		// Invalid transition from terminal state throws TaskRunTransitionError
		expect(() => mgr.transition(runAbort.runId, "running")).toThrow(TaskRunTransitionError);

		// Budget guardrail 1: 25 LLM iterations -> budget_exceeded / max_iterations
		const rIter = mgr.createRun("s-b1", "迭代超限", { now: t0 });
		const hitIter = mgr.recordBudgetDelta(rIter.runId, { iterations: 25 }, t0);
		expect(hitIter.status).toBe("budget_exceeded");
		expect(hitIter.endReason).toBe("max_iterations");

		// Budget guardrail 2: costCny >= 2.0 (OR token limit) -> budget_exceeded / cost_or_token_limit
		const rCost = mgr.createRun("s-b2", "费用超限", { now: t0 });
		const hitCost = mgr.recordBudgetDelta(rCost.runId, { tokensUsed: 50_000, costCny: 2.05 }, t0);
		expect(hitCost.status).toBe("budget_exceeded");
		expect(hitCost.endReason).toBe("cost_or_token_limit");
	});

	it("inherits unfinished activeTaskId via parentRunId, closes superseded tasks with system attribution, gates asked_user on request_human_input, and converges orphan runs", () => {
		const wsDir = createTempDir("pa-m1-runs-");
		const { paths } = initWorkspace(wsDir);
		const db = new StateDatabase(paths.stateDbPath);
		try {
			const todoStore = new TodoStore();
			const mgr = new TaskRunManager({
				stateDb: db,
				ownerPid: 55555,
				ownerStartedAt: "2026-11-28T08:00:00.000Z",
			});

			// Run 1 starts task-A and halts with budget_exceeded while t2 is still pending
			const r1 = mgr.createRun("sess-chain", "清洗三季度报表");
			const taskA = generateUlid("task");
			todoStore.rewrite(
				[
					{ id: "t1", title: "读取原始 CSV", status: "completed" },
					{ id: "t2", title: "校验金额并生成报告", status: "pending" },
				],
				new Date(),
				taskA,
			);
			mgr.bindTaskId(r1.runId, taskA);
			mgr.transition(r1.runId, "budget_exceeded", { endReason: "max_iterations" });

			// Run 2 in same session automatically links parentRunId=r1.runId and inherits activeTaskId=taskA!
			const r2 = mgr.createRun("sess-chain", "继续完成", { todos: todoStore.getItems() });
			expect(r2.parentRunId).toBe(r1.runId);
			expect(r2.activeTaskId).toBe(taskA);

			// User pivots to a brand-new topic -> TodoStore supersedes taskA with cancelled_by="system", reason="superseded"
			const taskB = generateUlid("task");
			const bindRes = mgr.bindTaskId(r2.runId, taskB);
			expect(bindRes.supersededTaskId).toBe(taskA);
			todoStore.supersedeTask(taskA);
			todoStore.rewrite([{ id: "b1", title: "查询差旅政策", status: "completed" }], new Date(), taskB);

			const oldItem = todoStore.getItems().find((i) => i.id === "t2");
			expect(oldItem?.status).toBe("cancelled");
			expect(oldItem?.cancelled_by).toBe("system");
			expect(oldItem?.cancel_reason).toBe("superseded");

			// System-superseded items from taskA DO NOT pollute taskB's all_done completion!
			const cleanOutcome = evaluateRunCompletionOutcome({
				todos: todoStore.getItems(),
				activeTaskId: taskB,
				requestHumanInputCalled: false,
			});
			expect(cleanOutcome).toEqual({ status: "completed", endReason: "all_done" });

			// Deterministic request_human_input gate: plain text question WITHOUT calling tool with open todo -> incomplete_todo (NOT awaiting_user_reply!)
			expect(
				evaluateRunCompletionOutcome({
					todos: [
						{
							id: "x1",
							taskId: "tk",
							title: "待完成步骤",
							status: "in_progress",
							updatedAt: "2026-11-28T00:00:00Z",
						},
					],
					activeTaskId: "tk",
					requestHumanInputCalled: false,
				}),
			).toEqual({ status: "partially_completed", endReason: "incomplete_todo" });

			expect(
				evaluateRunCompletionOutcome({
					todos: [
						{
							id: "x1",
							taskId: "tk",
							title: "待完成步骤",
							status: "in_progress",
							updatedAt: "2026-11-28T00:00:00Z",
						},
					],
					activeTaskId: "tk",
					requestHumanInputCalled: true,
				}),
			).toEqual({ status: "partially_completed", endReason: "awaiting_user_reply" });

			// Leave r2 in `running` for dead PID 55555 -> new process reconciles orphan run to failed / process_crashed
			const mgrRestarted = new TaskRunManager({
				stateDb: db,
				ownerPid: 66666,
				ownerStartedAt: "2026-11-28T09:00:00.000Z",
			});
			const converged = mgrRestarted.reconcileOrphanRuns((pid) => pid === 66666);
			expect(converged.map((r) => r.runId)).toContain(r2.runId);
			expect(db.getTaskRun(r2.runId)?.status).toBe("failed");
			expect(db.getTaskRun(r2.runId)?.endReason).toBe("process_crashed");
		} finally {
			db.close();
		}
	});
});

describe("M1.5 DPAPI Single-Blob Credentials, SharedOllamaClient 4-Level Preemption, Cloud Backoff & DeepSeek Protocol (§1.5)", () => {
	it("decrypts multiple credentials in ONE batch DPAPI call, auto-refreshes across instances on mtime change, and strips full provider env blacklist", () => {
		const dir = createTempDir("pa-m1-dpapi-");
		const credPath = join(dir, "credentials.dat");
		let encryptCount = 0;
		let decryptCount = 0;

		const countingCipher: CredentialCipher = {
			encrypt(plain) {
				encryptCount += 1;
				return `blob:${Buffer.from(plain, "utf8").toString("base64")}`;
			},
			decrypt(cipher) {
				decryptCount += 1;
				if (!cipher.startsWith("blob:")) throw new Error("invalid dpapi blob");
				return Buffer.from(cipher.slice(5), "base64").toString("utf8");
			},
		};

		const writerStore = new CredentialStore({ filePath: credPath, cipher: countingCipher });
		writerStore.set("pi-assistant/deepseek", "sk-ds-111");
		writerStore.set("pi-assistant/rerank", "rk-sf-222");
		writerStore.set("pi-assistant/glm-judge", "glm-333");

		// Reader instance unlocks ALL 3 keys in a SINGLE decrypt invocation!
		decryptCount = 0;
		const readerStore = new CredentialStore({ filePath: credPath, cipher: countingCipher });
		expect(readerStore.get("pi-assistant/deepseek")).toBe("sk-ds-111");
		expect(readerStore.get("pi-assistant/rerank")).toBe("rk-sf-222");
		expect(readerStore.get("pi-assistant/glm-judge")).toBe("glm-333");
		expect(decryptCount).toBe(1);
		expect(encryptCount).toBeGreaterThanOrEqual(3);

		// Writer updates key (1 read-modify-write decrypt) & bumps mtime -> reader detects mtime drift and batch-refreshes (1 reader decrypt)!
		writerStore.set("pi-assistant/deepseek", "sk-ds-rotated-999");
		const futureTime = new Date(Date.now() + 5000);
		utimesSync(credPath, futureTime, futureTime);

		expect(readerStore.get("pi-assistant/deepseek")).toBe("sk-ds-rotated-999");
		expect(decryptCount).toBe(3);

		// Subprocess env sanitizer strips EVERY provider blacklist variable + *_TOKEN / *_SECRET
		const dirtyEnv: NodeJS.ProcessEnv = { PATH: "C:\\Windows\\System32", SYSTEMROOT: "C:\\Windows" };
		for (const key of BUILTIN_PROVIDER_ENV_BLACKLIST) {
			dirtyEnv[key] = "secret-val";
		}
		dirtyEnv.CUSTOM_WEBHOOK_SECRET = "shh";
		const stripped = stripCredentialsFromEnv(dirtyEnv);
		expect(stripped.PATH).toBe("C:\\Windows\\System32");
		for (const key of BUILTIN_PROVIDER_ENV_BLACKLIST) {
			expect(stripped[key]).toBeUndefined();
		}
		expect(stripped.CUSTOM_WEBHOOK_SECRET).toBeUndefined();
	});

	it("enforces Ollama loopback proxy bypass, <= 1,750T client budget, P1/P2/P3 preemption over P4 micro-batches,quit-only VRAM unload, and 429 async backoff", async () => {
		expect(isLoopbackOllamaUrl("http://127.0.0.1:11434")).toBe(true);
		expect(isLoopbackOllamaUrl("http://localhost:11434")).toBe(true);
		expect(isLoopbackOllamaUrl("http://[::1]:11434")).toBe(true);
		expect(isLoopbackOllamaUrl("https://remote-ollama.example.com")).toBe(false);

		const executionOrder: string[] = [];
		const unloadEndpoints: string[] = [];
		let releaseFirstP4Batch!: () => void;
		const firstP4Started = new Promise<void>((resolve) => {
			let resolved = false;
			const client = new SharedOllamaClient(
				{ baseUrl: "http://127.0.0.1:11434", embedMicroBatchSize: 2 },
				{
					transport: async (req) => {
						expect(req.bypassProxy).toBe(true);
						const bodyObj = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
						if (bodyObj.keep_alive === 0) {
							unloadEndpoints.push(req.url);
							return { status: 200, body: "{}" };
						}
						if (req.url.endsWith("/api/embed")) {
							const inputs = (bodyObj.input as string[]) ?? [];
							const tag = inputs[0] ?? "";
							if (tag === "bg-0" && !resolved) {
								resolved = true;
								executionOrder.push("P4:batch1:start");
								resolve();
								await new Promise<void>((r) => {
									releaseFirstP4Batch = r;
								});
								executionOrder.push("P4:batch1:done");
							} else {
								executionOrder.push(`EMBED:${inputs.join(",")}`);
							}
							return {
								status: 200,
								body: JSON.stringify({ embeddings: inputs.map(() => [0.1, 0.2, 0.3, 0.4]) }),
							};
						}
						// /api/chat (P1 Sidecar / P2 intent-router)
						expect(bodyObj.think).toBe(false);
						executionOrder.push(`CHAT:${String((bodyObj.messages as Array<{ content: string }>)[0]?.content)}`);
						return {
							status: 200,
							body: JSON.stringify({ message: { content: JSON.stringify({ allow: true }) } }),
						};
					},
				},
			);

			// Attach client to outer test via global temp reference
			(globalThis as unknown as { __testOllamaClient: SharedOllamaClient }).__testOllamaClient = client;
		});

		const client = (globalThis as unknown as { __testOllamaClient: SharedOllamaClient }).__testOllamaClient;

		// Start a 4-item background P4 job (2 micro-batches of 2: [bg-0, bg-1] then [bg-2, bg-3])
		const bgPromise = client.embedBackgroundBatch(["bg-0", "bg-1", "bg-2", "bg-3"], { microBatchSize: 2 });
		await firstP4Started;

		// While P4 micro-batch #1 is in flight, queue P3 foreground query AND P1 Sidecar review!
		const p3Promise = client.embedQuery("fg-query");
		const p1Promise = client.generateStructured<{ allow: boolean }>({
			priority: OLLAMA_PRIORITY.P1_SIDECAR,
			systemPrompt: "P1-SIDECAR",
			userPrompt: "x ".repeat(4000), // > 1,750T -> truncated deterministically on client!
			jsonSchema: { type: "object", properties: { allow: { type: "boolean" } }, required: ["allow"] },
		});

		releaseFirstP4Batch();
		const [, p1Res] = await Promise.all([p3Promise, p1Promise, bgPromise]);

		// Verify P1 Sidecar ran BEFORE P3 foreground embed, and BOTH preempted P4 micro-batch #2 (bg-2,bg-3)!
		expect(p1Res.truncatedInput).toBe(true);
		expect(p1Res.inputTokensEstimate).toBeLessThanOrEqual(1500);
		expect(executionOrder).toEqual([
			"P4:batch1:start",
			"P4:batch1:done",
			"CHAT:P1-SIDECAR",
			"EMBED:fg-query",
			"EMBED:bg-2,bg-3",
		]);

		// Session transitions DO NOT unload VRAM; ONLY reason === "quit" sends keep_alive: 0!
		expect(await client.unloadOnShutdown("new")).toBe(false);
		expect(unloadEndpoints).toHaveLength(0);
		expect(await client.unloadOnShutdown("quit")).toBe(true);
		expect(unloadEndpoints).toHaveLength(2);

		// AsyncCloudBackoffCoordinator yields during foreground streaming & backs off independently on 429
		const coord = new AsyncCloudBackoffCoordinator({ maxThrottleWindowMs: 10_000 });
		coord.setForegroundStreaming(true);
		expect(coord.canDispatchBackgroundNow(1000)).toEqual({
			allowed: false,
			reason: "foreground_streaming",
			retryAfterMs: 1500,
		});
		coord.setForegroundStreaming(false);
		expect(coord.canDispatchBackgroundNow(1000).allowed).toBe(true);

		const b1 = coord.recordRateLimit429(1000);
		expect(b1.backoffMs).toBe(2000);
		expect(coord.canDispatchBackgroundNow(2000)).toMatchObject({ allowed: false, reason: "rate_limit_backoff" });
		expect(coord.canDispatchBackgroundNow(3500).allowed).toBe(true);

		// Schema version & Index signature checks
		expect(checkSchemaVersion("profile", 1).status).toBe("current");
		expect(() => checkSchemaVersion("profile", 9)).toThrow(SchemaVersionError);
		expect(
			checkIndexSignatureCompatibility(
				{ embedModel: "bge-m3", embeddingDim: 1024, tokenizerVersion: "v1", chunkParamsVersion: "v1" },
				{ embedModel: "bge-m3", embeddingDim: 1024, tokenizerVersion: "v2", chunkParamsVersion: "v1" },
			).compatible,
		).toBe(false);
	});

	it("verifies DeepSeek reasoning_content wire protocol across multi-step tool_calls, cross-turn user folding, /thinking switches, and C2 compaction", () => {
		const dir = createTempDir("pa-m1-ds-");
		const cfg = loadAssistantConfig({ workspaceDir: dir });
		cfg.models.sampling = { temperature: 0.6, topP: 0.95 };
		const router = new ModelRouter(cfg);

		// When thinking is enabled, ModelRouter MUST strip temperature & topP
		expect(router.route("main_decision").thinking).toBe("high");
		expect(router.route("main_decision").temperature).toBeUndefined();
		expect(router.route("main_decision").topP).toBeUndefined();

		router.setThinkingLevel("off");
		expect(router.route("main_decision").temperature).toBe(0.6);

		const deepseekModel: Model<"openai-completions"> = {
			id: "deepseek-reasoner",
			name: "DeepSeek Reasoner",
			api: "openai-completions",
			provider: "deepseek",
			baseUrl: "https://api.deepseek.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 32_768,
		};

		const deepseekCompat = {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			supportsUsageInStreaming: true,
			supportsFinishReason: true,
			maxTokensField: "max_tokens" as const,
			requiresToolResultName: false,
			requiresAssistantAfterToolResult: false,
			requiresNonNullAssistantContent: true,
			requiresToolsWithToolHistory: false,
			requiresThinkingAsText: false,
			requiresReasoningContentOnAssistantMessages: true,
			thinkingFormat: "deepseek" as const,
			openRouterRouting: {},
			vercelGatewayRouting: {},
			chatTemplateKwargs: {},
			chatTemplateArgs: {},
			zaiToolStream: false,
			supportsThinkingTokenBudget: false,
			thinkingTokenBudgetField: undefined,
			supportsStrictMode: false,
			supportsOpenAIGrammarTools: false,
			supportsMidConvoSystemMessages: false,
			supportsMidConvoToolAdditions: false,
			cacheControlFormat: undefined,
			sendSessionAffinityHeaders: false,
			sessionAffinityFormat: "openai" as const,
			supportsLongCacheRetention: true,
		};

		const emptyUsage = {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		// Case 1: Same-turn multi-step tool_calls MUST preserve reasoning_content on every assistant tool_calls turn
		const sameTurnAgentMsgs: AgentMessage[] = [
			{ role: "user", content: "对比两份财报", timestamp: 1 },
			{
				role: "custom",
				customType: ASSISTANT_STATUS_CUSTOM_TYPE,
				content: "<agent_status>\nTime: 2026-11-28 10:00 (周六)\n</agent_status>",
				display: false,
				timestamp: 2,
			},
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "先读取 Q1 财报。", thinkingSignature: "reasoning_content" },
					{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "q1.md" } },
				],
				api: "openai-completions",
				provider: "deepseek",
				model: "deepseek-reasoner",
				usage: emptyUsage,
				stopReason: "toolUse",
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read",
				content: [{ type: "text", text: "Q1 营收 100 万" }],
				isError: false,
				timestamp: 4,
			},
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "再读取 Q2 财报。", thinkingSignature: "reasoning_content" },
					{ type: "toolCall", id: "call_2", name: "read", arguments: { path: "q2.md" } },
				],
				api: "openai-completions",
				provider: "deepseek",
				model: "deepseek-reasoner",
				usage: emptyUsage,
				stopReason: "toolUse",
				timestamp: 5,
			},
			{
				role: "toolResult",
				toolCallId: "call_2",
				toolName: "read",
				content: [{ type: "text", text: "Q2 营收 150 万" }],
				isError: false,
				timestamp: 6,
			},
		];

		const folded1 = foldFrozenStatusIntoUserMessages(sameTurnAgentMsgs);
		const llm1: Message[] = convertToLlm(folded1);
		const wire1 = convertMessages(
			deepseekModel,
			normalizeContext({ systemPrompt: "SYS", messages: llm1 }),
			deepseekCompat,
		);

		// Status bar folded into user message -> zero adjacent user messages!
		expect(wire1.filter((m) => m.role === "user")).toHaveLength(1);
		expect(String(wire1.find((m) => m.role === "user")?.content)).toContain("<agent_status>");

		const assistantWire1 = wire1.filter((m) => m.role === "assistant") as unknown as Array<{
			reasoning_content?: string;
			tool_calls?: unknown[];
		}>;
		expect(assistantWire1).toHaveLength(2);
		expect(assistantWire1[0]?.reasoning_content).toBe("先读取 Q1 财报。");
		expect(assistantWire1[1]?.reasoning_content).toBe("再读取 Q2 财报。");

		// Case 2 & 3: New user turn after /thinking off <-> high switch + C2 compaction summary + non-thinking tool_call turn
		const crossTurnAndSwitchMsgs: AgentMessage[] = [
			{
				role: "compactionSummary",
				summary: "## Goal\n对比财报\n<external_state_snapshot></external_state_snapshot>",
				tokensBefore: 65_000,
				timestamp: 10,
			},
			...sameTurnAgentMsgs,
			{
				role: "assistant",
				content: [{ type: "text", text: "Q2 比 Q1 增长 50%。" }],
				api: "openai-completions",
				provider: "deepseek",
				model: "deepseek-reasoner",
				usage: emptyUsage,
				stopReason: "stop",
				timestamp: 7,
			},
			{ role: "user", content: "切到非思考模式写个文件，再切回思考模式继续", timestamp: 8 },
			{
				role: "custom",
				customType: ASSISTANT_STATUS_CUSTOM_TYPE,
				content: "<agent_status>\nTime: 2026-11-28 10:05 (周六)\n</agent_status>",
				display: false,
				timestamp: 9,
			},
			// Assistant message produced while `/thinking off` was active (NO thinking block, only toolCall!)
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "call_off_1", name: "write", arguments: { path: "out.md", content: "ok" } },
				],
				api: "openai-completions",
				provider: "deepseek",
				model: "deepseek-reasoner",
				usage: emptyUsage,
				stopReason: "toolUse",
				timestamp: 11,
			},
			{
				role: "toolResult",
				toolCallId: "call_off_1",
				toolName: "write",
				content: [{ type: "text", text: "written" }],
				isError: false,
				timestamp: 12,
			},
		];

		const wire2 = convertMessages(
			deepseekModel,
			normalizeContext({
				systemPrompt: "SYS",
				messages: convertToLlm(foldFrozenStatusIntoUserMessages(crossTurnAndSwitchMsgs)),
			}),
			deepseekCompat,
		);
		const assistantWire2 = wire2.filter((m) => m.role === "assistant") as unknown as Array<{
			reasoning_content?: string;
			tool_calls?: unknown[];
		}>;
		expect(assistantWire2.length).toBeGreaterThanOrEqual(3);
		// Every single assistant message (including the /thinking off tool_call turn!) carries a string reasoning_content (never undefined -> zero HTTP 400!)
		for (const msg of assistantWire2) {
			expect(typeof msg.reasoning_content).toBe("string");
		}
		expect(assistantWire2[assistantWire2.length - 1]?.reasoning_content).toBe("");
	});
});
