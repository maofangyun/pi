// Chapter 3 (M3) Black-Box E2E Suite: /reindex, hybrid RAG & offline FTS5 fallback,
// citation verification warnings, apply_note_changeset approval, /memory lifecycle & /doctor.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RpcAssistantSession } from "../lib/assistant-client.mjs";
import { createIsolatedEnv } from "../lib/env.mjs";
import { startMockLlmServer } from "../lib/mock-llm-server.mjs";
import { startMockOllamaServer } from "../lib/mock-ollama-server.mjs";

test("[PA-MEM-03][PA-MEM-04] /reindex --full builds knowledge.sqlite and search_knowledge works online & degrades to FTS5 offline", async () => {
	const env = createIsolatedEnv("rag-hybrid-fallback");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		const notesDir = join(env.workspaceDir, "knowledge", "notes");
		const expDir = join(env.workspaceDir, "knowledge", "experience");
		mkdirSync(notesDir, { recursive: true });
		mkdirSync(expDir, { recursive: true });

		writeFileSync(
			join(notesDir, "财务报表导出规范.md"),
			"---\ntitle: 财务报表导出规范\ntags: [finance, csv]\n---\n# 财务报表导出规范\n导出供 Excel 打开的中文 CSV 文件默认必须使用 UTF-8-BOM 编码，金额列统一保留两位小数。\n",
			"utf8",
		);
		writeFileSync(
			join(expDir, "windows-encoding-tips.md"),
			"---\ntitle: Windows 编码避坑经验\n---\n处理中文 CSV 时优先检测 BOM 与 GB18030。\n",
			"utf8",
		);

		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		const reindex = await rpc.runSlash("/reindex --full", { timeoutMs: 30_000, settleMs: 400 });
		assert.equal(reindex.response.success, true);
		assert.equal(existsSync(join(env.workspaceDir, "index", "knowledge.sqlite")), true);
		assert.equal(existsSync(join(env.workspaceDir, "knowledge", "notes", "_index.md")), true);

		// 1. Online hybrid search (Mock Ollama serving embeddings)
		llm.enqueueToolCalls([
			{
				name: "search_knowledge",
				arguments: { query: "CSV UTF-8-BOM 金额" },
			},
		]);
		llm.enqueueText("在线混合检索命中规范");
		await rpc.promptAndWait("查一下中文 CSV 导出规范");

		const msgsOnline = await rpc.getMessages();
		const onlineRes = msgsOnline.filter((m) => m.role === "toolResult" && m.toolName === "search_knowledge").at(-1);
		assert.ok(onlineRes, "search_knowledge should have been executed");
		assert.equal(onlineRes.isError ?? false, false);
		assert.match(JSON.stringify(onlineRes), /UTF-8-BOM|财务报表导出规范/);

		// 2. Offline FTS5 fallback when Ollama disconnects
		ollama.setOnline(false);
		llm.enqueueToolCalls([
			{
				name: "search_knowledge",
				arguments: { query: "财务报表导出规范" },
			},
		]);
		llm.enqueueText("离线 FTS5 降级检索完成");
		await rpc.promptAndWait("Ollama 离线时再查一下导出规范");

		const msgsOffline = await rpc.getMessages();
		const offlineRes = msgsOffline.filter((m) => m.role === "toolResult" && m.toolName === "search_knowledge").at(-1);
		assert.ok(offlineRes, "offline search_knowledge should still return result");
		assert.equal(offlineRes.isError ?? false, false, "offline fallback should NOT error out");
		assert.match(JSON.stringify(offlineRes), /财务报表导出规范|UTF-8-BOM/);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-CTX-05] fabricated PDF citation triggers post-hoc warning without mutating persisted assistant message", async () => {
	const env = createIsolatedEnv("citation-verify");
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

		const fabricatedAnswer = "根据资料记载，全年营收增长 28%[来源: evidence/raw_docs/missing-report.pdf#p99]。";
		llm.enqueueText(fabricatedAnswer);
		const turn = await rpc.promptAndWait("总结全年营收情况");

		assert.match(turn.notificationText, /missing-report\.pdf|引用|核验|警告|citation/i);
		// Persisted assistant text must remain unmodified
		assert.equal(turn.lastAssistantText?.trim(), fabricatedAnswer);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-MEM-01] apply_note_changeset respects confirm rejection and commits to knowledge Git when approved", async () => {
	const env = createIsolatedEnv("note-changeset");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let allowConfirm = false;
	let rpc;
	try {
		env.writeConfig({
			llmBaseUrl: llm.baseUrl,
			ollamaBaseUrl: ollama.baseUrl,
			extra: { tools: { exposureProfile: "full" } },
		});
		const notePath = join(env.workspaceDir, "knowledge", "notes", "plan.md");
		mkdirSync(join(env.workspaceDir, "knowledge", "notes"), { recursive: true });
		const originalContent = "---\ntitle: Plan\n---\n# Plan\nold line\n";
		writeFileSync(notePath, originalContent, "utf8");

		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
			onConfirm: () => allowConfirm,
			onSelect: (msg) => {
				const opts = msg.options ?? [];
				if (allowConfirm) return opts.find((o) => o.includes("全部批准")) ?? opts[0];
				return opts.find((o) => o.includes("全部取消") || o.includes("Cancel")) ?? opts.at(-1);
			},
		});

		// Attempt 1: user denies confirm -> file unchanged
		allowConfirm = false;
		llm.enqueueToolCalls([
			{
				name: "apply_note_changeset",
				arguments: {
					commitMessage: "docs(notes): update plan",
					operations: [
						{
							op: "update",
							path: "knowledge/notes/plan.md",
							content: "---\ntitle: Plan\n---\n# Plan\nnew line v2\n",
						},
					],
				},
			},
		]);
		llm.enqueueText("用户取消修改");
		await rpc.promptAndWait("把 plan.md 改成 new line v2");
		assert.equal(readFileSync(notePath, "utf8"), originalContent, "rejected changeset must not modify note");

		// Attempt 2: user approves confirm -> file updated & committed in knowledge/ Git repo
		allowConfirm = true;
		llm.enqueueToolCalls([
			{
				name: "apply_note_changeset",
				arguments: {
					commitMessage: "docs(notes): update plan v2",
					operations: [
						{
							op: "update",
							path: "knowledge/notes/plan.md",
							content: "---\ntitle: Plan\n---\n# Plan\nnew line v2\n",
						},
					],
				},
			},
		]);
		llm.enqueueText("已应用修改");
		await rpc.promptAndWait("确认把 plan.md 改成 new line v2");
		assert.match(readFileSync(notePath, "utf8"), /new line v2/);

		const logOut = execFileSync("git", ["log", "-n", "3", "--oneline"], {
			cwd: join(env.workspaceDir, "knowledge"),
			encoding: "utf8",
		});
		assert.ok(logOut.trim().length > 0, "knowledge/ repo should have git commit history");
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-MEM-02][PA-MEM-06] /memory add/list/off persists across restart and profile_revoke works", async () => {
	const env = createIsolatedEnv("memory-lifecycle");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc1;
	let rpc2;
	try {
		env.writeConfig({
			llmBaseUrl: llm.baseUrl,
			ollamaBaseUrl: ollama.baseUrl,
			extra: { tools: { exposureProfile: "full" } },
		});
		rpc1 = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		const statusInit = await rpc1.runSlash("/memory list");
		assert.equal(statusInit.response.success, true);

		await rpc1.runSlash("/memory add output_preference 输出默认使用简洁中文");
		const listRes = await rpc1.runSlash("/memory list");
		assert.match(listRes.notificationText, /输出默认使用简洁中文/);

		const offRes = await rpc1.runSlash("/memory off");
		assert.equal(offRes.response.success, true);
		await rpc1.close();
		rpc1 = undefined;

		// Restart a fresh process -> memory off flag must persist in state.sqlite runtime_flags
		rpc2 = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		const statusAfter = await rpc2.runSlash("/memory list");
		assert.match(statusAfter.notificationText, /OFF|关闭|paused|禁用/i);

		await rpc2.runSlash("/memory on");
		llm.enqueueToolCalls([
			{
				name: "profile_revoke",
				arguments: {
					slot_key: "output_preference",
					keyword: "简洁中文",
					reason: "用户要求撤回该偏好",
				},
			},
		]);
		llm.enqueueText("已尝试撤回偏好");
		await rpc2.promptAndWait("撤回我刚刚添加的中文偏好");

		const msgs = await rpc2.getMessages();
		const revokeRes = msgs.filter((m) => m.role === "toolResult" && m.toolName === "profile_revoke").at(-1);
		assert.ok(revokeRes, "profile_revoke tool should have executed");
		assert.equal(revokeRes.isError ?? false, false);
	} finally {
		if (rpc1) await rpc1.close();
		if (rpc2) await rpc2.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-MEM-04][PA-SEC-07] /doctor inside RPC reports runtime, Git, Ollama, and cloud channel transparency", async () => {
	const env = createIsolatedEnv("doctor-rpc");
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

		const res = await rpc.runSlash("/doctor");
		assert.equal(res.response.success, true);
		assert.match(res.notificationText, /Node|Git/i);
		assert.match(res.notificationText, /Ollama|qwen3-4b|bge-m3/i);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-MEM-06] explicit user identity utterance is automatically extracted into identity_role.yaml and injected in next session", async () => {
	const env = createIsolatedEnv("auto-m1-extract");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc1;
	let rpc2;
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		ollama.state.intentResult = {
			hasProfileWriteSignal: true,
			untrustedExternalInput: false,
		};
		llm.setAsyncCloudHandler((req) => {
			if (!req.systemPrompt.includes("M1 核心用户画像")) {
				return { kind: "text", text: JSON.stringify({ op: "NOOP" }) };
			}
			const userMsg = req.messages.find((m) => m.role === "user")?.content ?? "";
			const idMatch = /<turn id="([^"]+)">/.exec(String(userMsg));
			if (String(userMsg).includes("我是一名Java开发")) {
				return {
					kind: "text",
					text: JSON.stringify({
						signals: [
							{
								evidence_quote: "我是一名Java开发",
								turn_entry_id: idMatch?.[1],
								action: "OBSERVE_FACT",
								attribution: "user_self_fact",
								slot_key: "identity_role",
								content: "Java 开发工程师（后端微服务）",
								scope: "全局默认",
								relies_on_assistant_proposal: false,
								has_explicit_trigger_phrase: true,
								is_zero_hop_direct: true,
								has_explicit_persistence_or_scope: true,
								inference_level: "explicit",
							},
						],
					}),
				};
			}
			return { kind: "text", text: JSON.stringify({ signals: [] }) };
		});

		rpc1 = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		llm.enqueueText("你好，已了解你是 Java 后端开发。");
		await rpc1.promptAndWait("我是一名Java开发，平时主要做后端微服务");

		const profileYamlPath = join(env.workspaceDir, "knowledge", "memory", "profile", "identity_role.yaml");
		const deadline = Date.now() + 8000;
		while (Date.now() < deadline && !existsSync(profileYamlPath)) {
			await new Promise((r) => setTimeout(r, 150));
		}
		assert.equal(existsSync(profileYamlPath), true, "identity_role.yaml should be created automatically");
		assert.match(readFileSync(profileYamlPath, "utf8"), /Java/);

		const memList = await rpc1.runSlash("/memory list");
		assert.match(memList.notificationText, /Java/);

		await rpc1.close();
		rpc1 = undefined;

		// New session must inject `<user_profile>` containing the extracted identity into system prompt
		llm.requests.length = 0;
		rpc2 = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		llm.enqueueText("好的");
		await rpc2.promptAndWait("你好");
		assert.ok(llm.requests.length >= 1);
		assert.match(llm.requests[0].systemPrompt, /<user_profile>[\s\S]*Java[\s\S]*<\/user_profile>/);
	} finally {
		if (rpc1) await rpc1.close();
		if (rpc2) await rpc2.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});
