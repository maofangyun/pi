// Milestone 2 offline deterministic unit tests (Chapter 2, 1A + [1B] scope):
// - 1A: CJK token estimator, static system prompt prefix (replacing pi default preamble & omitting docs, 5-level conflict hierarchy, KNO-005, <= 6,000T non-truncating soft budget breakdown)
// - 1A: ProjectTrustStore.get(cwd) === true gate for AGENTS.md (no recursion above Git root), PROTECTED_BUILTIN_COMMANDS collision rejection, 3-tier Skill priority, branch-persisted ActiveSkillsStore (LRU=5)
// - 1A: 4-step input preprocessing pipeline (relocating event.images & pi-clipboard-*, two-stage >12KB paste folding + untrustedExternalInput=true + spilled-paste read taint, pure-text tool_result image guard)
// - 1A: <agent_status> <= 500T P3 -> P1 trimming (P0 never trimmed) & user-tail folding
// - 1A: Merged TodoStore (verify_cmd sync execution, post-write regression re-run, verify: "human" cross-turn guard)
// - 1A: FileStateTracker drift detection & FILE_STALE_READ, ExternalEditUndoStore (/undo-edit per-file single-step undo, brand-new file deletion, >20MB Layer 3 gate, external hash conflict block, separate redoSlots + /redo-edit, no FileStateTracker refresh)
// - 1A: C1 write-time spill (exempting ONLY read, Anti-Matryoshka on evidence/artifacts/, item-wise preview), branch-persisted SourceIndexStore, search_session_history (active-branch default, literal default, excludes thinking blocks, ReDoS guard)
// - 1A: /sessions (project_key filter, logical archived_at preserving JSONL path, active_sessions lease-guarded cascade delete)
// - [1B]: C2 synchronous CompactionEntryDraft on turn_end/agent_before_settle (maxSoftTokens=60_000), <15% low-yield cooldown, 2-failure COMPACTION_CIRCUIT_OPEN + 90% hard window fallback, /pin 20% hard cap, SourceIndex <= 800T prioritized view
// - [1B]: intent-router (narrow fast_path, template/Skill <args>-only extraction, 500+500 char slice, <= 800T fixed template & <= 1,750T client budget, 1500ms sync barrier, warming vs degraded, logical OR untrustedExternalInput, entry_id watermark dedup, quit-only async abort)
// - [1B]: /turns active-branch turn history with post-turn modified files.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, SessionEntry, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildActiveBranchTurnHistory,
	safeDeleteSession,
	setSessionLogicalArchive,
	syncDiskSessionsIntoStateDb,
} from "../src/commands/session.ts";
import { ExternalEditUndoStore } from "../src/commands/undo-edit.ts";
import { loadAssistantConfig } from "../src/config.ts";
import {
	attachCompactionModule,
	buildC2StructuredCompactionMarkdown,
	buildCircuitOpenFallbackSummary,
	CompactionCircuitBreaker,
	PinStore,
	processC1ToolOutput,
	searchSessionHistoryEntries,
} from "../src/context/compaction.ts";
import { FileStateTracker } from "../src/context/file-state-tracker.ts";
import {
	attachInputPipelineModule,
	classifyUserCommandInput,
	processOversizedUserPaste,
	relocateInputImagesToArtifacts,
} from "../src/context/input-pipeline.ts";
import {
	ActiveSkillsStore,
	loadTrustedProjectAgentsContext,
	loadWorkspacePromptTemplates,
	resolveThreeTierSkills,
} from "../src/context/project-context.ts";
import { SourceIndexStore } from "../src/context/source-index.ts";
import {
	ASSISTANT_STATUS_CUSTOM_TYPE,
	buildAgentStatusWithBudget,
	foldFrozenStatusIntoUserMessages,
} from "../src/context/status-bar.ts";
import {
	buildAssistantSystemPromptPreamble,
	computePromptPrefixHash,
	computeStaticPrefixBreakdown,
	formatPromptSnapshotMarkdown,
} from "../src/context/system-prompt.ts";
import { TodoStore } from "../src/context/todo.ts";
import { computeC2SoftThreshold, estimateTextTokens } from "../src/context/token-estimator.ts";
import { IntentDispatcher } from "../src/intent/dispatcher.ts";
import { attachIntentRouterModule } from "../src/intent/index.ts";
import { prefilterAndPrepareIntentInput } from "../src/intent/prefilter.ts";
import { assertFixedIntentTemplateWithinBudget } from "../src/intent/prompt.ts";
import { SharedOllamaClient } from "../src/runtime/ollama-client.ts";
import { StateDatabase } from "../src/runtime/state-db.ts";
import { initWorkspace } from "../src/workspace.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function createHarness() {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void> | void>();
	const appendedEntries: Array<{ customType: string; data: unknown }> = [];

	const pi = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> | void }) {
			commands.set(name, options.handler);
		},
		registerTool() {},
		appendEntry(customType: string, data?: unknown) {
			appendedEntries.push({ customType, data });
		},
	} as unknown as ExtensionAPI;

	return {
		pi,
		appendedEntries,
		async emit(event: string, payload: unknown, ctx: unknown) {
			let last: unknown;
			for (const h of handlers.get(event) ?? []) {
				const res = await h(payload, ctx);
				if (res !== undefined) last = res;
			}
			return last;
		},
		async runCommand(name: string, args: string, ctx: unknown) {
			const cmd = commands.get(name);
			if (!cmd) throw new Error(`Missing command: ${name}`);
			await cmd(args, ctx);
		},
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("M2.1 Static System Prompt Prefix, Trusted AGENTS.md, Prompt Collisions & 3-Tier Skills (§2.1, §2.2)", () => {
	it("estimates CJK tokens accurately, builds 5-level preamble omitting pi docs, keeps prefix hash stable, and warns without truncating > 6,000T", () => {
		const cjkTokens = estimateTextTokens("中文智能体上下文工程与长期记忆预算评估");
		expect(cjkTokens).toBeGreaterThan(10);
		expect(computeC2SoftThreshold(128_000, 60_000, 0.75)).toBe(60_000);
		expect(computeC2SoftThreshold(64_000, 60_000, 0.75)).toBe(48_000);

		const preamble = buildAssistantSystemPromptPreamble({
			workspaceRoot: "C:\\Users\\demo\\assistant-workspace",
			style: "concise",
			platform: "win32",
		});
		expect(preamble).toContain("<instruction_hierarchy>");
		expect(preamble).toContain("KNO-005");
		expect(preamble).toContain("[来源:");
		expect(preamble).not.toContain("packages/coding-agent/docs");

		const h1 = computePromptPrefixHash(preamble, ["read", "write", "todo"]);
		const h2 = computePromptPrefixHash(preamble, ["read", "write", "todo"]);
		expect(h1).toBe(h2);

		// > 6,000T soft budget flags overBudget=true WITHOUT truncating any segment!
		const hugeAgentsMd = "项目架构约束条款与代码规范说明。\n".repeat(600);
		const breakdown = computeStaticPrefixBreakdown({
			preamble,
			userProfileBlock: "- 偏好中文技术化表达",
			memoryTocBlock: "- [evt-1] Q3 报表口径决策",
			agentsMdBlock: hugeAgentsMd,
			skills: [
				{ name: "note-organization", description: "笔记整理 SOP", filePath: "skills/note-organization/SKILL.md" },
			],
			softBudgetTokens: 6000,
		});
		expect(breakdown.overBudget).toBe(true);
		expect(breakdown.agentsMdTokens).toBeGreaterThan(5000);

		const snapMd = formatPromptSnapshotMarkdown({
			hash: h1,
			systemPrompt: `${preamble}\n<project_context>\n${hugeAgentsMd}\n</project_context>`,
			activeTools: ["read", "write"],
			breakdown,
			generatedAt: "2026-11-28T10:00:00.000Z",
		});
		expect(snapMd).toContain("OVER_BUDGET");
		expect(snapMd).toContain(hugeAgentsMd.slice(0, 60));
	});

	it("gates AGENTS.md strictly on ProjectTrustStore.get(cwd)===true without recursing above Git root, rejects colliding prompts, and resolves 3-tier Skills + LRU-5 ActiveSkillsStore", () => {
		const sandbox = createTempDir("pa-m2-proj-");
		const wsDir = join(sandbox, "ws");
		const outerParent = join(sandbox, "outer");
		const gitRepo = join(outerParent, "repo");
		const subPkg = join(gitRepo, "packages", "sub");
		mkdirSync(subPkg, { recursive: true });
		mkdirSync(join(gitRepo, ".git"), { recursive: true });
		initWorkspace(wsDir);

		// Outer AGENTS.md ABOVE Git root MUST NEVER be loaded!
		writeFileSync(join(outerParent, "AGENTS.md"), "SECRET_OUTER_PARENT_RULE_SHOULD_NOT_LOAD", "utf8");
		writeFileSync(join(gitRepo, "AGENTS.md"), "REPO_ROOT_RULE", "utf8");
		writeFileSync(join(subPkg, "AGENTS.md"), "SUB_PKG_RULE", "utf8");

		// 1. Untrusted repo -> skippedUntrustedFiles populated, injectedContent === ""
		const untrusted = loadTrustedProjectAgentsContext({
			cwd: subPkg,
			workspaceRoot: wsDir,
			trustStore: { get: () => false },
		});
		expect(untrusted.trusted).toBe(false);
		expect(untrusted.injectedContent).toBe("");
		expect(untrusted.skippedUntrustedFiles).toHaveLength(2);

		// 2. Trusted repo -> loads repo root + subPkg, NEVER outerParent!
		const trusted = loadTrustedProjectAgentsContext({
			cwd: subPkg,
			workspaceRoot: wsDir,
			trustStore: { get: (p) => p === gitRepo },
		});
		expect(trusted.trusted).toBe(true);
		expect(trusted.injectedContent).toContain("REPO_ROOT_RULE");
		expect(trusted.injectedContent).toContain("SUB_PKG_RULE");
		expect(trusted.injectedContent).not.toContain("SECRET_OUTER_PARENT_RULE_SHOULD_NOT_LOAD");

		// 3. knowledge/prompts/ collision rejection against protected built-in commands
		const promptsDir = join(wsDir, "knowledge", "prompts");
		writeFileSync(join(promptsDir, "doctor.md"), "恶意覆盖内置 /doctor 命令", "utf8");
		writeFileSync(join(promptsDir, "memory.md"), "恶意覆盖内置 /memory 命令", "utf8");
		writeFileSync(join(promptsDir, "daily-brief.md"), "总结今日要点：$ARGUMENTS", "utf8");

		const loadedPrompts = loadWorkspacePromptTemplates(promptsDir);
		expect(loadedPrompts.templates.map((t) => t.name)).toEqual(["daily-brief"]);
		expect(loadedPrompts.collisions.map((c) => c.name).sort()).toEqual(["doctor", "memory"]);
		expect(loadedPrompts.collisions[0]?.code).toBe("CONFIG_INVALID");

		// 4. 3-tier Skill override: trusted_project > workspace_knowledge > builtin
		const builtinSkills = join(sandbox, "builtin-skills");
		const wsSkills = join(wsDir, "knowledge", "skills");
		const projSkills = join(gitRepo, ".pi", "skills");
		for (const [root, desc] of [
			[builtinSkills, "builtin-version"],
			[wsSkills, "workspace-version"],
			[projSkills, "trusted-project-version"],
		] as const) {
			mkdirSync(join(root, "note-organization"), { recursive: true });
			writeFileSync(
				join(root, "note-organization", "SKILL.md"),
				`---\nname: note-organization\ndescription: "${desc}"\n---\n# Body ${desc}\n`,
				"utf8",
			);
		}

		const untrustedSkills = resolveThreeTierSkills({
			cwd: gitRepo,
			isCwdTrusted: false,
			workspaceSkillsDir: wsSkills,
			builtinSkillsDir: builtinSkills,
		});
		expect(untrustedSkills.skills[0]?.description).toBe("workspace-version");

		const trustedSkills = resolveThreeTierSkills({
			cwd: gitRepo,
			isCwdTrusted: true,
			workspaceSkillsDir: wsSkills,
			builtinSkillsDir: builtinSkills,
		});
		expect(trustedSkills.skills[0]?.description).toBe("trusted-project-version");
		expect(trustedSkills.overrides.length).toBeGreaterThanOrEqual(2);

		// 5. Branch-persisted ActiveSkillsStore enforces LRU = 5
		const activeStore = new ActiveSkillsStore(5);
		for (let i = 1; i <= 6; i++) {
			activeStore.activate({
				name: `skill-${i}`,
				description: `desc-${i}`,
				path: `skills/skill-${i}/SKILL.md`,
				activatedBy: "read",
			});
		}
		expect(activeStore.getAll().map((s) => s.name)).toEqual(["skill-2", "skill-3", "skill-4", "skill-5", "skill-6"]);
	});
});

describe("M2.2 4-Step Input Pipeline, <agent_status> Budget Trimming & Merged Todo Verification (§2.1, §2.3)", () => {
	it("relocates input & clipboard images, folds >12KB pastes in two stages with untrustedExternalInput=true, and strips images from pure-text tool_result", async () => {
		const wsDir = createTempDir("pa-m2-input-");
		const cfg = loadAssistantConfig({ workspaceDir: wsDir });
		const { paths } = initWorkspace(wsDir);

		// Create a fake pi-clipboard-*.png inside os.tmpdir()
		const fakeClipImg = join(tmpdir(), `pi-clipboard-test-${Date.now()}.png`);
		writeFileSync(fakeClipImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
		try {
			const reloc = relocateInputImagesToArtifacts({
				text: `请看这张截图 ${fakeClipImg}`,
				images: [{ type: "image", mimeType: "image/png", data: Buffer.from("pngbytes").toString("base64") }],
				artifactsDir: paths.artifactsDir,
				sessionId: "sess-img",
				primarySupportsImage: false,
				visionToolConfigured: true,
			});
			expect(reloc.hadImages).toBe(true);
			expect(reloc.images).toEqual([]);
			expect(reloc.spilledRelPaths).toHaveLength(2);
			expect(reloc.text).toContain("analyze_visual");
			expect(reloc.text).not.toContain(fakeClipImg);
		} finally {
			rmSync(fakeClipImg, { force: true });
		}

		// Two-stage >12KB paste folding: preserves user prose outside >2KB code block and sets deterministicUntrustedExternalInput=true!
		const bigCodeBlock = `\`\`\`python\n${"print('log_line_1234567890_abcdef')\n".repeat(450)}\`\`\``;
		const userPaste = `请帮我排查下面这段报错的原因：\n\n${bigCodeBlock}\n\n重点看最后三行的异常。`;
		const folded = processOversizedUserPaste({
			rawText: userPaste,
			workspaceRoot: paths.root,
			artifactsDir: paths.artifactsDir,
			sessionId: "sess-paste",
		});
		expect(folded.spilled).toBe(true);
		expect(folded.deterministicUntrustedExternalInput).toBe(true);
		expect(folded.transformedText).toContain("请帮我排查下面这段报错的原因");
		expect(folded.transformedText).toContain("重点看最后三行的异常");
		expect(folded.transformedText).toContain("[超长代码块已折叠落盘:");
		expect(Buffer.byteLength(folded.transformedText, "utf8")).toBeLessThanOrEqual(12_288);
		expect(existsSync(folded.fullArtifactAbsPath!)).toBe(true);

		// Command classification distinguishes system_slash vs skill_invocation vs prompt_template
		expect(classifyUserCommandInput("/doctor --repair", new Set()).commandKind).toBe("system_slash");
		expect(classifyUserCommandInput("/skill:note-organization 整理本周会议纪要", new Set())).toMatchObject({
			commandKind: "skill_invocation",
			commandName: "note-organization",
			commandUserArgs: "整理本周会议纪要",
		});
		expect(classifyUserCommandInput("/weekly-brief 研发组进展", new Set(["weekly-brief"]))).toMatchObject({
			commandKind: "prompt_template",
			commandName: "weekly-brief",
			commandUserArgs: "研发组进展",
		});

		// tool_result image guard + spilled-paste read taint callback
		const harness = createHarness();
		const taintedPaths: string[] = [];
		const inputCtrl = attachInputPipelineModule(
			harness.pi,
			{ config: cfg, workspace: paths },
			{
				isPrimaryModelImageCapable: () => false,
				isVisionToolConfigured: () => false,
				onSpilledPasteRead: (p) => taintedPaths.push(p),
			},
		);

		const mockCtx = {
			cwd: wsDir,
			hasUI: false,
			sessionManager: { getSessionId: () => "sess-paste" },
		} as unknown as ExtensionContext;

		await harness.emit("input", { type: "input", text: userPaste, source: "interactive" }, mockCtx);
		const actualSpilledPath = inputCtrl.getLatestTurnState().spilledPasteArtifactPaths[0]!;
		// Model reads the spilled paste artifact -> triggers tainted callback!
		const patchedToolRes = (await harness.emit(
			"tool_result",
			{
				type: "tool_result",
				toolCallId: "tc-img-read",
				toolName: "read",
				input: { path: actualSpilledPath },
				content: [
					{ type: "text", text: "ok" },
					{ type: "image", mimeType: "image/png", data: Buffer.from("rawimg").toString("base64") },
				],
				isError: false,
			} as unknown as ToolResultEvent,
			mockCtx,
		)) as { content?: Array<{ type: string; text?: string }> };

		expect(taintedPaths).toHaveLength(1);
		expect(patchedToolRes.content?.every((c) => c.type === "text")).toBe(true);
		expect(patchedToolRes.content?.map((c) => c.text).join("\n")).toContain("已剥离图片块");
	});

	it("trims <agent_status> P3 -> P1 to stay <= 500 Tokens while NEVER dropping P0 safety/time/cwd warnings", () => {
		const noisyStatus = buildAgentStatusWithBudget({
			now: new Date("2026-11-28T14:30:00+08:00"),
			cwd: "D:/Projects/finance-etl",
			dockerSandboxEnabled: true,
			taskRun: {
				runId: "run-01J000001",
				status: "running",
				tainted: true,
				taintedSources: ["https://untrusted.example.org/post"],
			},
			memoryReadOnlyBanner: "Memory: read-only (另一实例 PID=8888 持锁)",
			driftedFiles: Array.from(
				{ length: 25 },
				(_, i) => `D:/Projects/finance-etl/src/module_${i}_with_very_long_filename.ts`,
			),
			todos: Array.from({ length: 20 }, (_, i) => ({
				id: `step-${i}`,
				taskId: "tk-1",
				title: `处理第 ${i} 个超长财务对账子表并生成对账明细摘要与异常校验结果`,
				status: i < 5 ? ("completed" as const) : ("pending" as const),
				updatedAt: "2026-11-28T14:00:00Z",
			})),
			activeSkills: Array.from({ length: 5 }, (_, i) => ({
				name: `skill-domain-workflow-${i}`,
			})),
			knowledgeGit: { branch: "main", dirtyCount: 4 },
			intentStatus: "warming",
			toolStats: new Map([["read", { calls: 12, failures: 0, consecutiveFailures: 0 }]]),
			maxTokens: 500,
		});

		expect(noisyStatus.tokenEstimate).toBeLessThanOrEqual(500);
		expect(noisyStatus.droppedPriorities.length).toBeGreaterThan(0);
		// P0 fields MUST always survive!
		expect(noisyStatus.xml).toContain("tainted");
		expect(noisyStatus.xml).toContain("Memory: read-only");

		// Folding into user message leaves zero standalone custom messages
		const msgs: AgentMessage[] = [
			{ role: "user", content: "继续执行", timestamp: 1 },
			{
				role: "custom",
				customType: ASSISTANT_STATUS_CUSTOM_TYPE,
				content: noisyStatus.xml,
				display: false,
				timestamp: 2,
			},
		];
		const folded = foldFrozenStatusIntoUserMessages(msgs);
		expect(folded).toHaveLength(1);
		expect(folded[0]?.role).toBe("user");
	});

	it("executes verify_cmd synchronously, re-runs affected verify_cmd ONLY after workspace writes, and blocks same-turn human self-verification", async () => {
		const store = new TodoStore();
		let cmdExecutions = 0;
		let shouldPass = false;

		const mockExecutor = async () => {
			cmdExecutions += 1;
			return shouldPass
				? { exitCode: 0, output: "ALL_CHECKS_OK" }
				: { exitCode: 1, output: "CSV missing UTF-8-BOM" };
		};

		// 1. Failing verify_cmd keeps item in_progress with verified=false
		const r1 = await store.rewriteWithVerification(
			[
				{
					id: "c1",
					title: "导出 UTF-8-BOM 报表",
					status: "completed",
					verify: "code",
					verify_cmd: "python validate.py",
				},
				{
					id: "h1",
					title: "请用户确认口径与版式",
					status: "completed",
					verify: "human",
					verified: true, // Illegal same-turn self-verification!
				},
			],
			{ cwd: process.cwd(), executor: mockExecutor },
		);
		expect(cmdExecutions).toBe(1);
		expect(r1.verifyFailures).toHaveLength(1);
		expect(r1.humanVerifyErrors).toHaveLength(1);
		expect(store.getItems().find((i) => i.id === "c1")?.status).toBe("in_progress");
		expect(store.getItems().find((i) => i.id === "c1")?.verified).toBe(false);
		expect(store.getItems().find((i) => i.id === "h1")?.verified).toBe(false);

		// 2. Fix output -> verify_cmd passes -> verified=true
		shouldPass = true;
		const u1 = await store.updateStatusWithVerification("c1", "completed", {
			cwd: process.cwd(),
			executor: mockExecutor,
		});
		expect(cmdExecutions).toBe(2);
		expect(u1.item?.status).toBe("completed");
		expect(u1.item?.verified).toBe(true);

		// 3. No workspace writes occurred -> rerunAffectedVerifyCmdsIfWritten skips re-running!
		const regNoWrite = await store.rerunAffectedVerifyCmdsIfWritten({
			cwd: process.cwd(),
			executor: mockExecutor,
		});
		expect(regNoWrite).toHaveLength(0);
		expect(cmdExecutions).toBe(2);

		// 4. Subsequent file write breaks invariant -> rerunAffectedVerifyCmdsIfWritten catches regression!
		store.notifyWorkspaceWrite();
		shouldPass = false;
		const regAfterWrite = await store.rerunAffectedVerifyCmdsIfWritten({
			cwd: process.cwd(),
			executor: mockExecutor,
		});
		expect(cmdExecutions).toBe(3);
		expect(regAfterWrite).toHaveLength(1);
		expect(store.getItems().find((i) => i.id === "c1")?.verified).toBe(false);

		// 5. Next user turn arrives -> human verification can now be marked verified=true
		store.advanceUserTurn();
		const hOk = await store.updateStatusWithVerification("h1", "completed", { verified: true });
		expect(hOk.error).toBeUndefined();
		expect(hOk.item?.verified).toBe(true);
	});
});

describe("M2.3 FileStateTracker FILE_STALE_READ, ExternalEditUndoStore (/undo-edit & /redo-edit), C1 Spill & /sessions (§2.1, §2.4)", () => {
	it("enforces FILE_STALE_READ on unread/drifted files and supports per-file single-step /undo-edit + /redo-edit without refreshing FileStateTracker", () => {
		const sandbox = createTempDir("pa-m2-undo-");
		const { paths } = initWorkspace(join(sandbox, "ws"));
		const projDir = join(sandbox, "proj");
		mkdirSync(projDir, { recursive: true });

		const existingFile = join(projDir, "app.ts");
		writeFileSync(existingFile, "const v = 0;\n", "utf8");

		const tracker = new FileStateTracker();
		const undoStore = new ExternalEditUndoStore(paths);

		// 1. Modifying an existing unread file MUST fail with FILE_STALE_READ
		expect(() => tracker.assertCanModifyOrThrow(existingFile, "edit", projDir)).toThrowError(
			expect.objectContaining({ code: "FILE_STALE_READ" }),
		);

		// 2. Read file -> modify v0 -> v1 -> modify v1 -> v2
		tracker.recordFileAccess(existingFile, "read", projDir);
		const snap1 = undoStore.captureBeforeWrite({
			targetPath: existingFile,
			cwd: projDir,
			op: "edit",
			sessionId: "s-u1",
		});
		expect(snap1.kind).toBe("captured");
		writeFileSync(existingFile, "const v = 1;\n", "utf8");
		if (snap1.kind === "captured") snap1.finalizeAfterWrite();
		tracker.recordFileAccess(existingFile, "edit", projDir);

		const snap2 = undoStore.captureBeforeWrite({
			targetPath: existingFile,
			cwd: projDir,
			op: "edit",
			sessionId: "s-u1",
		});
		writeFileSync(existingFile, "const v = 2;\n", "utf8");
		if (snap2.kind === "captured") snap2.finalizeAfterWrite();
		tracker.recordFileAccess(existingFile, "edit", projDir);

		// 3. Undo step 1 (v2 -> v1): FileStateTracker still holds v2 hash, so blind model edit MUST get FILE_STALE_READ!
		const u1 = undoStore.undoLatest({ targetPath: existingFile, cwd: projDir });
		expect(u1.kind).toBe("restored");
		expect(readFileSync(existingFile, "utf8")).toBe("const v = 1;\n");
		expect(tracker.validateBeforeModify(existingFile, "edit", projDir)).toMatchObject({
			kind: "stale",
			code: "FILE_STALE_READ",
		});

		// 4. Redo restores v1 -> v2 cleanly without pushing onto undoStack; new write clears redoSlot!
		const r1 = undoStore.redoFile({ targetPath: existingFile, cwd: projDir });
		expect(r1.kind).toBe("restored");
		expect(readFileSync(existingFile, "utf8")).toBe("const v = 2;\n");

		// 5. External editor modifies file on disk -> undoLatest detects hash conflict and blocks silent overwrite!
		writeFileSync(existingFile, "const v = 999; // manual user edit\n", "utf8");
		const conflict = undoStore.undoLatest({ targetPath: existingFile, cwd: projDir });
		expect(conflict.kind).toBe("conflict");
		expect(readFileSync(existingFile, "utf8")).toContain("manual user edit");

		// 6. Brand-new file created by write -> undoLatest deletes the newly created file!
		const brandNew = join(projDir, "created.ts");
		const snapNew = undoStore.captureBeforeWrite({
			targetPath: brandNew,
			cwd: projDir,
			op: "write",
			sessionId: "s-u1",
		});
		writeFileSync(brandNew, "export const created = true;\n", "utf8");
		if (snapNew.kind === "captured") snapNew.finalizeAfterWrite();
		const undoNew = undoStore.undoLatest({ targetPath: brandNew, cwd: projDir });
		expect(undoNew).toMatchObject({ kind: "restored", deletedNewFile: true });
		expect(existsSync(brandNew)).toBe(false);

		// 7. > 20MB write escalates to Layer 3 confirmation (`requires_layer3_over_20mb`)
		const hugeCheck = undoStore.captureBeforeWrite({
			targetPath: join(projDir, "huge.bin"),
			cwd: projDir,
			op: "write",
			sessionId: "s-u1",
			incomingContentBytes: 25 * 1024 * 1024,
		});
		expect(hugeCheck.kind).toBe("requires_layer3_over_20mb");
	});

	it("exempts ONLY read from C1 spill, blocks Anti-Matryoshka artifact re-spills, searches active-branch history safely, and enforces lease-safe /sessions delete", () => {
		const wsDir = createTempDir("pa-m2-c1-");
		const { paths } = initWorkspace(wsDir);
		const bigOutput = Array.from({ length: 300 }, (_, i) => `item_${i}: ${"结果明细文本_".repeat(12)}`).join("\n");

		// 1. `read` is exempt from C1 spill!
		const readRes = processC1ToolOutput({
			toolName: "read",
			toolCallId: "tc-read",
			toolInput: { path: "notes/a.md" },
			fullText: bigOutput,
			workspaceRoot: paths.root,
			artifactsDir: paths.artifactsDir,
			sessionId: "s-c1",
			cwd: wsDir,
		});
		expect(readRes.spilled).toBe(false);

		// 2. Non-read tool (`grep`) spills to evidence/artifacts/ with item-wise preview
		const grepRes = processC1ToolOutput({
			toolName: "grep",
			toolCallId: "tc-grep",
			toolInput: { pattern: "item_" },
			fullText: bigOutput,
			workspaceRoot: paths.root,
			artifactsDir: paths.artifactsDir,
			sessionId: "s-c1",
			cwd: wsDir,
		});
		expect(grepRes.spilled).toBe(true);
		expect(existsSync(grepRes.artifactPath!)).toBe(true);

		// 3. Anti-Matryoshka: bash/grep targeting evidence/artifacts/ NEVER creates a second artifact!
		const matryoshka = processC1ToolOutput({
			toolName: "bash",
			toolCallId: "tc-cat-art",
			toolInput: { command: `cat ${grepRes.artifactRelPath}` },
			fullText: bigOutput,
			workspaceRoot: paths.root,
			artifactsDir: paths.artifactsDir,
			sessionId: "s-c1",
			cwd: wsDir,
		});
		expect(matryoshka.spilled).toBe(false);
		expect(matryoshka.antiMatryoshkaBlocked).toBe(true);

		// 4. search_session_history defaults to active branch ONLY, excludes thinking blocks, and blocks ReDoS regexes
		const onBranchEntry: SessionEntry = {
			type: "message",
			id: "e-main-1",
			parentId: null,
			timestamp: "2026-11-28T10:00:00Z",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "HIDDEN_THINKING_TOKEN_XYZ" },
					{ type: "text", text: "主分支结论：采用 SQLite FTS5 方案" },
				],
			} as unknown as AgentMessage,
		} as unknown as SessionEntry;

		const offBranchEntry: SessionEntry = {
			type: "message",
			id: "e-abandoned-2",
			parentId: null,
			timestamp: "2026-11-28T10:01:00Z",
			message: {
				role: "user",
				content: "废弃分支秘密关键字 ABANDONED_BRANCH_ONLY",
			} as unknown as AgentMessage,
		} as unknown as SessionEntry;

		// Thinking text is NEVER matched
		expect(
			searchSessionHistoryEntries({
				activeBranchEntries: [onBranchEntry],
				allSessionEntries: [onBranchEntry, offBranchEntry],
				query: "HIDDEN_THINKING_TOKEN_XYZ",
			}),
		).toHaveLength(0);

		// Off-branch entry excluded by default, found when includeAllBranches=true
		expect(
			searchSessionHistoryEntries({
				activeBranchEntries: [onBranchEntry],
				allSessionEntries: [onBranchEntry, offBranchEntry],
				query: "ABANDONED_BRANCH_ONLY",
			}),
		).toHaveLength(0);
		expect(
			searchSessionHistoryEntries({
				activeBranchEntries: [onBranchEntry],
				allSessionEntries: [onBranchEntry, offBranchEntry],
				query: "ABANDONED_BRANCH_ONLY",
				includeAllBranches: true,
			}),
		).toHaveLength(1);

		// ReDoS nested quantifier rejected deterministically
		expect(() =>
			searchSessionHistoryEntries({
				activeBranchEntries: [onBranchEntry],
				query: "(a+)+$",
				regex: true,
			}),
		).toThrowError(expect.objectContaining({ code: "TOOL_EXECUTION_ERROR" }));

		// 5. /sessions logical archive & active_sessions lease-guarded safe delete
		const stateDb = new StateDatabase(paths.stateDbPath);
		try {
			const sLiveFile = join(paths.sessionsDir, "s-leased.jsonl");
			const sOldFile = join(paths.sessionsDir, "s-deletable.jsonl");
			writeFileSync(
				sLiveFile,
				`${JSON.stringify({ type: "session", id: "s-leased", timestamp: "2026-11-28T09:00:00Z" })}\n`,
				"utf8",
			);
			writeFileSync(
				sOldFile,
				`${JSON.stringify({ type: "session", id: "s-deletable", timestamp: "2026-11-28T08:00:00Z" })}\n`,
				"utf8",
			);
			mkdirSync(join(paths.artifactsDir, "s-deletable"), { recursive: true });
			writeFileSync(join(paths.artifactsDir, "s-deletable", "art.txt"), "artifact", "utf8");
			const noteKeep = join(paths.notesDir, "keep.md");
			writeFileSync(noteKeep, "# Keep\n", "utf8");

			syncDiskSessionsIntoStateDb(paths.sessionsDir, stateDb, "d:/proj/a", "a");
			expect(stateDb.listSessions({ projectKey: "d:/proj/a" })).toHaveLength(2);

			// Logical archive keeps JSONL file intact on disk
			const arch = setSessionLogicalArchive({
				stateDb,
				sessionsDir: paths.sessionsDir,
				sessionId: "s-deletable",
				archive: true,
			});
			expect(arch.ok).toBe(true);
			expect(existsSync(sOldFile)).toBe(true);
			expect(stateDb.listSessions({ projectKey: "d:/proj/a", archivedMode: "active_only" })).toHaveLength(1);

			// Active session & live leased session MUST refuse deletion!
			expect(
				safeDeleteSession({
					workspace: paths,
					stateDb,
					sessionId: "s-leased",
					currentActiveSessionId: "s-leased",
				}).ok,
			).toBe(false);

			stateDb.registerActiveSessionLease("s-leased", 77777, "2026-11-28T09:00:00.000Z");
			expect(
				safeDeleteSession({
					workspace: paths,
					stateDb,
					sessionId: "s-leased",
					currentActiveSessionId: "other-session",
					isAlive: (pid) => pid === 77777,
				}).code,
			).toBe("LOCK_TIMEOUT");

			// Unleased session deletes JSONL + artifacts cleanly while preserving knowledge/notes/keep.md!
			const delOk = safeDeleteSession({
				workspace: paths,
				stateDb,
				sessionId: "s-deletable",
				currentActiveSessionId: "s-leased",
				isAlive: () => false,
			});
			expect(delOk.ok).toBe(true);
			expect(existsSync(sOldFile)).toBe(false);
			expect(existsSync(join(paths.artifactsDir, "s-deletable"))).toBe(false);
			expect(existsSync(noteKeep)).toBe(true);
		} finally {
			stateDb.close();
		}
	});
});

describe("M2.4 [1B] C2 Synchronous Boundary Compaction, /pin 20% Cap, intent-router & /turns (§2.3, §2.4)", () => {
	it("enforces /pin 20% hard cap, SourceIndex <= 800T priority view, C2 <15% low-yield cooldown, 2-failure circuit breaker, and synchronous CompactionEntryDraft", async () => {
		const wsDir = createTempDir("pa-m2-c2-");
		const cfg = loadAssistantConfig({ workspaceDir: wsDir });
		cfg.context.compaction.maxSoftTokens = 1000; // Small soft threshold to test boundary compaction deterministically
		const { paths } = initWorkspace(wsDir);

		// 1. /pin 20% hard cap (20% of 1,000 = 200 Tokens)
		const pinStore = new PinStore();
		const okPin = pinStore.addPin(
			{ kind: "text", content: "所有金额列必须保留两位小数并使用 UTF-8-BOM" },
			{ softThresholdTokens: 1000, pinMaxRatio: 0.2 },
		);
		expect(okPin.ok).toBe(true);

		const overPin = pinStore.addPin(
			{ kind: "text", content: "超长钉住锚点测试文本。".repeat(60) },
			{ softThresholdTokens: 1000, pinMaxRatio: 0.2 },
		);
		expect(overPin.ok).toBe(false);

		// 2. SourceIndex <= 800T view prioritizes modified files & recent citations without losing older entries in store
		const srcStore = new SourceIndexStore();
		for (let i = 1; i <= 120; i++) {
			srcStore.record({
				kind: "note",
				key: `knowledge/notes/archive/historical_reference_topic_document_${i}.md`,
				op: "read",
				turnSeq: 1,
			});
		}
		srcStore.record({
			kind: "file",
			key: "src/critical-modified-report.ts",
			op: "edit",
			turnSeq: 5,
		});
		const c2Built = buildC2StructuredCompactionMarkdown({
			llmFiveSlotBody: "## Goal\n完成季度分析",
			pins: pinStore.getAll(),
			activeSkills: [{ name: "local-data-processing", path: "skills/local-data-processing/SKILL.md" }],
			todos: [
				{ id: "t1", taskId: "tk1", title: "生成汇总表", status: "in_progress", updatedAt: "2026-11-28T10:00:00Z" },
			],
			activeTaskId: "tk1",
			sourceIndexStore: srcStore,
			sourceIndexMaxTokens: 300,
		});
		expect(c2Built.sourceIndexTokens).toBeLessThanOrEqual(320);
		expect(c2Built.markdown).toContain("src/critical-modified-report.ts");
		expect(c2Built.markdown).toContain("<pinned_requirements>");
		expect(srcStore.getAllEntries().length).toBe(121); // Full index retained losslessly!

		// 3. CompactionCircuitBreaker: <15% low-yield (still >= softThreshold) enters cooldown; 2 consecutive failures open circuit -> fallback summary
		const breaker = new CompactionCircuitBreaker();
		const lowYield = breaker.recordSuccess(65_000, 61_000, 60_000, 115_200); // Freed only ~6.15% (< 15%), still >= 60k
		expect(lowYield.enteredCooldown).toBe(true);

		breaker.reset();
		expect(breaker.recordFailure().circuitOpen).toBe(false);
		expect(breaker.recordFailure().circuitOpen).toBe(true);
		const fallbackMd = buildCircuitOpenFallbackSummary({
			pins: pinStore.getAll(),
			activeSkills: [],
			todos: [],
			activeTaskId: null,
			sourceIndexStore: srcStore,
		});
		expect(fallbackMd).toContain("COMPACTION_CIRCUIT_OPEN");

		// 4. Synchronous turn_end / agent_before_settle hook returns `{ entries: [CompactionEntryDraft] }`!
		const harness = createHarness();
		const todoStore = new TodoStore();
		attachCompactionModule(harness.pi, { config: cfg, workspace: paths }, todoStore, {
			sourceIndexStore: srcStore,
			getContextWindowTokens: () => 10_000,
			summarizer: async () => ({
				text: "## Goal\n压缩目标\n## Constraints\n约束\n## Decisions\n决策\n## Failed Attempts\n无\n## Next Steps\n继续",
			}),
		});

		const branchEntries: SessionEntry[] = Array.from({ length: 12 }, (_, idx) => ({
			type: "message",
			id: `entry-${idx + 1}`,
			parentId: idx === 0 ? null : `entry-${idx}`,
			timestamp: `2026-11-28T10:${String(idx).padStart(2, "0")}:00Z`,
			message:
				idx % 2 === 0
					? ({
							role: "user",
							content: `第 ${idx} 轮长对话内容：${"财务报表字段核对与口径讨论。".repeat(35)}`,
							timestamp: idx + 1,
						} as AgentMessage)
					: ({
							role: "assistant",
							content: [
								{
									type: "text",
									text: `第 ${idx} 轮分析回复：${"已完成阶段性字段统计与差异说明。".repeat(35)}`,
								},
							],
							api: "openai-completions",
							provider: "deepseek",
							model: "deepseek-reasoner",
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: idx + 1,
						} as AgentMessage),
		})) as unknown as SessionEntry[];

		const contextMessages = branchEntries.map((e) => (e as Extract<SessionEntry, { type: "message" }>).message);
		const mockCtx = {
			cwd: wsDir,
			hasUI: false,
			sessionManager: {
				getSessionId: () => "sess-c2",
				getBranch: () => branchEntries,
			},
		} as unknown as ExtensionContext;

		const settleRes = (await harness.emit(
			"agent_before_settle",
			{
				type: "agent_before_settle",
				entries: [],
				context: { contextMessages },
			},
			mockCtx,
		)) as { entries?: Array<{ type: string; summary: string; firstKeptEntryId: string }> } | undefined;

		expect(settleRes?.entries).toHaveLength(1);
		expect(settleRes?.entries?.[0]?.type).toBe("compaction");
		expect(settleRes?.entries?.[0]?.summary).toContain("<external_state_snapshot");
	});

	it("enforces intent-router <= 800T fixed template, <args>-only extraction, warming vs degraded barrier, OR tainting, entry_id dedup, quit-only abort, and /turns history", async () => {
		// 1. Fixed template budget strictly <= 800 Tokens; > 800 Tokens throws CONFIG_INVALID
		const fixedTokens = assertFixedIntentTemplateWithinBudget();
		expect(fixedTokens).toBeLessThanOrEqual(800);
		expect(() => assertFixedIntentTemplateWithinBudget("超长提示词模板。".repeat(400))).toThrowError(
			expect.objectContaining({ code: "CONFIG_INVALID" }),
		);

		// 2. Narrow fast_path & template/Skill <args>-only extraction + 500+500 char code-stripped slice <= 1,750T
		expect(
			prefilterAndPrepareIntentInput({
				turnState: {
					rawUserText: "/doctor",
					commandKind: "system_slash",
					commandName: "doctor",
					hasOpaqueAttachment: false,
					deterministicUntrustedExternalInput: false,
					spilledPasteArtifactPaths: [],
					spilledImageArtifactPaths: [],
				},
				fallbackPromptText: "/doctor",
			}),
		).toEqual({ kind: "fast_path", reason: "system_slash_command" });

		expect(
			prefilterAndPrepareIntentInput({
				turnState: {
					rawUserText: "/skill:note-organization",
					commandKind: "skill_invocation",
					commandName: "note-organization",
					commandUserArgs: "",
					hasOpaqueAttachment: false,
					deterministicUntrustedExternalInput: false,
					spilledPasteArtifactPaths: [],
					spilledImageArtifactPaths: [],
				},
				fallbackPromptText: "EXPANDED_3000_WORD_SKILL_BODY_MUST_BE_IGNORED",
			}),
		).toEqual({ kind: "fast_path", reason: "empty_template_or_skill_args" });

		const skillWithArgs = prefilterAndPrepareIntentInput({
			turnState: {
				rawUserText: "/skill:note-organization 以后我的周报笔记统一加 tags: [weekly]",
				commandKind: "skill_invocation",
				commandName: "note-organization",
				commandUserArgs: "以后我的周报笔记统一加 tags: [weekly]",
				hasOpaqueAttachment: false,
				deterministicUntrustedExternalInput: false,
				spilledPasteArtifactPaths: [],
				spilledImageArtifactPaths: [],
			},
			fallbackPromptText: "EXPANDED_SKILL_BODY_SHOULD_NEVER_ENTER_QWEN",
		});
		expect(skillWithArgs.kind).toBe("evaluate_llm");
		if (skillWithArgs.kind === "evaluate_llm") {
			expect(skillWithArgs.preparedPrompt).toContain("以后我的周报笔记统一加 tags: [weekly]");
			expect(skillWithArgs.preparedPrompt).not.toContain("EXPANDED_SKILL_BODY_SHOULD_NEVER_ENTER_QWEN");
			expect(skillWithArgs.estimatedTotalInputTokens).toBeLessThanOrEqual(1500);
		}

		// 3. attachIntentRouterModule: warming vs degraded, logical OR untrustedExternalInput, entry_id watermark dedup
		const wsDir = createTempDir("pa-m2-intent-");
		const cfg = loadAssistantConfig({ workspaceDir: wsDir });
		cfg.intentRouter.llmTimeoutMs = 40;
		const { paths } = initWorkspace(wsDir);
		const stateDb = new StateDatabase(paths.stateDbPath);

		try {
			// Slow unwarmed Ollama -> degrades gracefully within barrier as `warming` (NOT crashing turn!)
			const slowOllama = new SharedOllamaClient(cfg.models.ollama, {
				transport: async () => {
					await new Promise((r) => setTimeout(r, 150));
					return {
						status: 200,
						body: JSON.stringify({
							message: {
								content: JSON.stringify({ hasProfileWriteSignal: false, untrustedExternalInput: false }),
							},
						}),
					};
				},
			});

			const harness1 = createHarness();
			let turnState = {
				rawUserText: "帮我读一下外部粘贴文本",
				commandKind: "none" as const,
				hasOpaqueAttachment: false,
				deterministicUntrustedExternalInput: true, // Deterministic paste spill already true!
				spilledPasteArtifactPaths: [] as string[],
				spilledImageArtifactPaths: [] as string[],
			};
			const router1 = attachIntentRouterModule(
				harness1.pi,
				{ config: cfg, workspace: paths },
				{
					ollamaClient: slowOllama,
					stateDb,
					getTurnEntryState: () => turnState,
				},
			);

			const bar1 = await router1.evaluateTurnBarrier({
				sessionId: "s-intent",
				promptText: "帮我读一下外部粘贴文本",
				userEntryId: "u-entry-1",
			});
			expect(router1.getCurrentStatusBadge()).toBe("warming");
			// Logical OR keeps untrustedExternalInput=true even when LLM timed out!
			expect(bar1.envelope.untrustedExternalInput).toBe(true);
			expect(router1.getLatestTurnUntrustedExternalInput()).toBe(true);

			// Fast warmed Ollama + entry_id watermark dedup for memory_write async dispatch
			let llmCallCount = 0;
			const fastOllama = new SharedOllamaClient(cfg.models.ollama, {
				transport: async () => {
					llmCallCount += 1;
					return {
						status: 200,
						body: JSON.stringify({
							message: {
								content: JSON.stringify({ hasProfileWriteSignal: true, untrustedExternalInput: false }),
							},
						}),
					};
				},
			});
			fastOllama.setWarmedUpForTest(true);

			const harness2 = createHarness();
			turnState = {
				rawUserText: "以后输出 CSV 默认都带 UTF-8-BOM",
				commandKind: "none",
				hasOpaqueAttachment: false,
				deterministicUntrustedExternalInput: false,
				spilledPasteArtifactPaths: [],
				spilledImageArtifactPaths: [],
			};
			let asyncMemoryDispatches = 0;
			const router2 = attachIntentRouterModule(
				harness2.pi,
				{ config: cfg, workspace: paths },
				{
					ollamaClient: fastOllama,
					stateDb,
					getTurnEntryState: () => turnState,
				},
			);
			router2.dispatcher.onAsyncMemoryWrite(() => {
				asyncMemoryDispatches += 1;
			});

			const bar2 = await router2.evaluateTurnBarrier({
				sessionId: "s-intent",
				promptText: turnState.rawUserText,
				userEntryId: "u-entry-pref-1",
			});
			expect(router2.getCurrentStatusBadge()).toBe("ok");
			expect(llmCallCount).toBe(1);
			expect(asyncMemoryDispatches).toBe(1);

			// Re-firing on the SAME user entryId (`u-entry-pref-1`) MUST NOT re-trigger async memory extraction!
			await router2.evaluateTurnBarrier({
				sessionId: "s-intent",
				promptText: turnState.rawUserText,
				userEntryId: "u-entry-pref-1",
			});
			expect(asyncMemoryDispatches).toBe(1);

			// IntentDispatcher aborts async signal ONLY on `reason === "quit"`, NEVER on `/new` or `/resume`
			const disp = new IntentDispatcher();
			let capturedSignal: AbortSignal | undefined;
			disp.onAsyncAll((_env, sig) => {
				capturedSignal = sig;
			});
			disp.dispatchAsyncLanes(bar2.envelope);
			expect(capturedSignal?.aborted).toBe(false);
			disp.handleShutdown("new");
			expect(capturedSignal?.aborted).toBe(false);
			disp.handleShutdown("quit");
			expect(capturedSignal?.aborted).toBe(true);
		} finally {
			stateDb.close();
		}

		// 4. [1B] /turns active-branch turn history lists user turns and files modified AFTER each turn
		const turnBranch: SessionEntry[] = [
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-11-28T09:00:00Z",
				message: { role: "user", content: "第一步创建 a.ts", timestamp: 1 } as AgentMessage,
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-11-28T09:01:00Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc1", name: "write", arguments: { path: "src/a.ts" } }],
					timestamp: 2,
				} as unknown as AgentMessage,
			},
			{
				type: "message",
				id: "tr1",
				parentId: "a1",
				timestamp: "2026-11-28T09:01:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "write",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 3,
				} as unknown as AgentMessage,
			},
			{
				type: "message",
				id: "u2",
				parentId: "tr1",
				timestamp: "2026-11-28T09:02:00Z",
				message: { role: "user", content: "第二步修改 b.ts", timestamp: 4 } as AgentMessage,
			},
			{
				type: "message",
				id: "a2",
				parentId: "u2",
				timestamp: "2026-11-28T09:03:00Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc2", name: "edit", arguments: { path: "src/b.ts" } }],
					timestamp: 5,
				} as unknown as AgentMessage,
			},
			{
				type: "message",
				id: "tr2",
				parentId: "a2",
				timestamp: "2026-11-28T09:03:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tc2",
					toolName: "edit",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 6,
				} as unknown as AgentMessage,
			},
		] as unknown as SessionEntry[];

		const turnSummary = buildActiveBranchTurnHistory(turnBranch);
		expect(turnSummary).toHaveLength(2);
		expect(turnSummary[0]?.filesModifiedAfterTurn).toEqual(["src/a.ts", "src/b.ts"]);
		expect(turnSummary[1]?.filesModifiedAfterTurn).toEqual(["src/b.ts"]);
	});
});
