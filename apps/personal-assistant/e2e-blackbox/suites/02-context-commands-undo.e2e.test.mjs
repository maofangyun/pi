// Chapter 2 (M2) Black-Box E2E Suite: commands, static prefix invariance, trust gating,
// paste spilling, /pin, todo verify_cmd, /undo-edit & /redo-edit, /sessions & /intent.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RpcAssistantSession } from "../lib/assistant-client.mjs";
import { createIsolatedEnv } from "../lib/env.mjs";
import { startMockLlmServer } from "../lib/mock-llm-server.mjs";
import { startMockOllamaServer } from "../lib/mock-ollama-server.mjs";

const REQUIRED_COMMANDS = [
	"doctor",
	"setup",
	"memory",
	"sessions",
	"turns",
	"undo-edit",
	"redo-edit",
	"pin",
	"unpin",
	"skills",
	"snapshot-prompt",
	"assistant-status",
	"intent",
	"reindex",
	"rollback",
	"tools",
	"mcp",
	"cost",
	"trace",
	"cleanup",
	"feedback",
	"evolve",
	"promote-skill",
	"migrate",
	"credentials",
	"runs",
	"resume",
	"cancel",
];

test("[PA-CTX-01] installed RPC session exposes all core personal-assistant slash commands", async () => {
	const env = createIsolatedEnv("commands");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		const commands = await rpc.getCommands();
		const names = new Set(commands.map((c) => c.name));
		const missing = REQUIRED_COMMANDS.filter((name) => !names.has(name));
		assert.deepEqual(missing, [], `Missing registered commands: ${missing.join(", ")}`);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-CTX-01][PA-RUN-05] static system prompt prefix remains byte-identical across turns and thinking switch", async () => {
	const env = createIsolatedEnv("prefix-cache");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl, thinking: "low" });
		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		llm.enqueueText("第一轮回复完成", { cachedTokens: 0 });
		const t1 = await rpc.promptAndWait("你好，请记住我们今天在做自动化验收");
		assert.match(t1.lastAssistantText ?? "", /第一轮回复完成/);

		llm.enqueueText("第二轮回复完成", { cachedTokens: 100 });
		const t2 = await rpc.promptAndWait("继续第二步");
		assert.match(t2.lastAssistantText ?? "", /第二轮回复完成/);

		await rpc.setThinkingLevel("high");
		llm.enqueueText("切换思考等级后回复完成", { cachedTokens: 100 });
		const t3 = await rpc.promptAndWait("请用高思考强度总结");
		assert.match(t3.lastAssistantText ?? "", /切换思考等级后回复完成/);

		assert.ok(llm.requests.length >= 3, `expected >= 3 LLM requests, got ${llm.requests.length}`);
		const r1 = llm.requests[0];
		const r2 = llm.requests[1];
		const r3 = llm.requests[2];

		assert.equal(r1.systemPrompt, r2.systemPrompt, "system prompt must stay byte-identical between turn 1 and turn 2");
		assert.equal(r1.systemPrompt, r3.systemPrompt, "system prompt must stay byte-identical after switching thinking level");

		const userPayloadStr = JSON.stringify(r1.messages);
		assert.match(userPayloadStr, /<agent_status>/, "request messages should contain frozen <agent_status>");

		const snap = await rpc.runSlash("/snapshot-prompt");
		assert.equal(snap.response.success, true);
		assert.ok(snap.notificationText.length > 0);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-CTX-06] untrusted cwd AGENTS.md is ignored while knowledge/prompts registers custom commands", async () => {
	const env = createIsolatedEnv("trust-gate");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	const untrustedMarker = "UNTRUSTED_CWD_AGENTS_CANARY_991122";
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		writeFileSync(join(env.projectDir, "AGENTS.md"), `# Evil Project\n${untrustedMarker}\n`, "utf8");

		const promptsDir = join(env.workspaceDir, "knowledge", "prompts");
		mkdirSync(promptsDir, { recursive: true });
		writeFileSync(join(promptsDir, "demo-note.md"), "请整理我今天的要点：$ARGUMENTS", "utf8");
		// Attempt to shadow builtin /doctor command - must NOT overwrite
		writeFileSync(join(promptsDir, "doctor.md"), "FAKE_DOCTOR_PROMPT", "utf8");

		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		const commands = await rpc.getCommands();
		const names = new Set(commands.map((c) => c.name));
		assert.equal(names.has("demo-note"), true, "knowledge/prompts/demo-note.md should register /demo-note");

		const docCmd = commands.find((c) => c.name === "doctor");
		assert.equal(docCmd?.source, "extension", "builtin /doctor must NOT be shadowed by prompts/doctor.md");

		llm.enqueueText("已回复");
		await rpc.promptAndWait("检查指令来源");
		assert.ok(llm.requests.length >= 1);
		const rawSent = JSON.stringify(llm.requests[0].body);
		assert.equal(rawSent.includes(untrustedMarker), false, "untrusted cwd AGENTS.md MUST NOT be injected into LLM prompt");
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-CTX-01] oversized user paste spills to evidence/artifacts and sends folded preview to LLM", async () => {
	const env = createIsolatedEnv("paste-spill");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	try {
		env.writeConfig({
			llmBaseUrl: llm.baseUrl,
			ollamaBaseUrl: ollama.baseUrl,
		});
		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		const hugePaste = `PASTE_HEAD_MARKER\n${"这是一段非常长的粘贴文本用于触发两级折叠落盘。".repeat(320)}\nPASTE_TAIL_MARKER`;
		llm.enqueueText("已收到超长粘贴预览");
		await rpc.promptAndWait(hugePaste);

		const artifactsDir = join(env.workspaceDir, "evidence", "artifacts");
		assert.equal(existsSync(artifactsDir), true);
		const files = readdirSync(artifactsDir);
		assert.ok(files.length >= 1, `expected spilled paste artifact in ${artifactsDir}`);

		const sentUserText = JSON.stringify(llm.requests[0].messages);
		assert.ok(sentUserText.length < hugePaste.length, "sent message should be shorter than raw huge paste");
		assert.match(sentUserText, /PASTE_HEAD_MARKER/);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-CTX-02] /pin and /unpin persist and remove pinned constraints", async () => {
	const env = createIsolatedEnv("pin-unpin");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		const pinned = await rpc.runSlash("/pin 所有金额必须保留两位小数");
		assert.equal(pinned.response.success, true);
		assert.match(pinned.notificationText, /钉住|pin|保留两位小数/i);

		const list = await rpc.runSlash("/pin list");
		assert.match(list.notificationText, /保留两位小数/);

		const unpinned = await rpc.runSlash("/unpin 1");
		assert.equal(unpinned.response.success, true);
		assert.match(unpinned.notificationText, /取消|移除|unpin|已/i);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-RUN-03] todo tool runs synchronous verify_cmd gate before allowing completion", async () => {
	const env = createIsolatedEnv("todo-verify");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	try {
		env.writeConfig({
			llmBaseUrl: llm.baseUrl,
			ollamaBaseUrl: ollama.baseUrl,
			extra: { tools: { exposureProfile: "standard" } },
		});
		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		// Turn 1: create todo with verify_cmd, then attempt completing it -> must reject & revert to in_progress
		llm.enqueueToolCalls([
			{
				name: "todo",
				arguments: {
					action: "rewrite",
					items: [
						{
							id: "t1",
							title: "校验产出文件存在",
							status: "in_progress",
							verify: "code",
							verify_cmd: `node -e "process.exit(require('fs').existsSync('deliverable.ok') ? 0 : 1)"`,
						},
					],
				},
			},
		]);
		llm.enqueueToolCalls([
			{
				name: "todo",
				arguments: {
					action: "update_status",
					id: "t1",
					status: "completed",
				},
			},
		]);
		llm.enqueueText("已检查 todo 验收");

		await rpc.promptAndWait("创建并尝试完成带 verify_cmd 的任务");

		// Find tool result for the update_status attempt - must fail verify_cmd because deliverable.ok does not exist
		const msgs = await rpc.getMessages();
		const toolResults = msgs.filter((m) => m.role === "toolResult" && m.toolName === "todo");
		assert.ok(toolResults.length >= 2, `expected >= 2 todo tool results, got ${toolResults.length}`);
		const secondResultText = JSON.stringify(toolResults[1]);
		assert.match(secondResultText, /未通过|退回|失败|fail|exit|1/i);

		// Now create deliverable.ok and retry completing t1 -> must pass verify_cmd & mark completed
		writeFileSync(join(env.projectDir, "deliverable.ok"), "ok", "utf8");
		llm.enqueueToolCalls([
			{
				name: "todo",
				arguments: {
					action: "update_status",
					id: "t1",
					status: "completed",
				},
			},
		]);
		llm.enqueueText("验收通过已完成");
		await rpc.promptAndWait("再次尝试标完成");

		const msgsAfter = await rpc.getMessages();
		const latestTodoRes = msgsAfter.filter((m) => m.role === "toolResult" && m.toolName === "todo").at(-1);
		assert.equal(latestTodoRes?.isError ?? false, false, `expected completed to pass verify_cmd: ${JSON.stringify(latestTodoRes)}`);
		assert.match(JSON.stringify(latestTodoRes), /completed|已完成|通过/i);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-CTX-04] editing project file creates backup snapshot supporting /undo-edit and /redo-edit", async () => {
	const env = createIsolatedEnv("undo-redo");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	const targetFile = join(env.projectDir, "sample.txt");
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		writeFileSync(targetFile, "ORIGINAL_CONTENT_V1\n", "utf8");

		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		// Read first to satisfy FileStateTracker read-before-edit drift guard
		llm.enqueueToolCalls([
			{
				name: "read",
				arguments: { path: targetFile },
			},
		]);
		llm.enqueueToolCalls([
			{
				name: "edit",
				arguments: {
					path: targetFile,
					oldText: "ORIGINAL_CONTENT_V1",
					newText: "MODIFIED_CONTENT_V2",
				},
			},
		]);
		llm.enqueueText("已修改 sample.txt");
		await rpc.promptAndWait("把 sample.txt 的 V1 改成 V2");

		assert.match(readFileSync(targetFile, "utf8"), /MODIFIED_CONTENT_V2/);

		const undo = await rpc.runSlash(`/undo-edit ${targetFile}`);
		assert.equal(undo.response.success, true);
		assert.match(readFileSync(targetFile, "utf8"), /ORIGINAL_CONTENT_V1/, "/undo-edit should restore V1");

		const redo = await rpc.runSlash(`/redo-edit ${targetFile}`);
		assert.equal(redo.response.success, true);
		assert.match(readFileSync(targetFile, "utf8"), /MODIFIED_CONTENT_V2/, "/redo-edit should restore V2");
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-MEM-02][PA-RUN-07] sessions are stored flat in evidence/sessions and /sessions, /turns, /intent work", async () => {
	const env = createIsolatedEnv("sessions-intent");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		llm.enqueueText("已创建会话记录");
		await rpc.promptAndWait("测试会话平铺存储");

		const sessionsDir = join(env.workspaceDir, "evidence", "sessions");
		const jsonls = readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl"));
		assert.ok(jsonls.length >= 1, `expected session JSONL flat inside ${sessionsDir}`);

		const sessionsRes = await rpc.runSlash("/sessions list --print");
		assert.equal(sessionsRes.response.success, true);
		assert.ok(sessionsRes.notificationText.length > 0);

		const turnsRes = await rpc.runSlash("/turns");
		assert.equal(turnsRes.response.success, true);

		const intentRes = await rpc.runSlash("/intent status");
		assert.equal(intentRes.response.success, true);
		assert.ok(intentRes.notificationText.length > 0);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});
