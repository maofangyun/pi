// Chapters 4–5 (M4–M5) Black-Box E2E Suite: path boundary guard, rollback snapshots,
// context-isolated Ollama Sidecar + fail-closed blocking, tool governance, egress-guard, & HTML report.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RpcAssistantSession } from "../lib/assistant-client.mjs";
import { createIsolatedEnv } from "../lib/env.mjs";
import { startMockLlmServer } from "../lib/mock-llm-server.mjs";
import { startMockOllamaServer } from "../lib/mock-ollama-server.mjs";

test("[PA-SEC-01] path boundary guard blocks writes into read-only evidence/raw_docs zone", async () => {
	const env = createIsolatedEnv("path-guard");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	const forbiddenPath = join(env.workspaceDir, "evidence", "raw_docs", "forbidden.txt");
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		llm.enqueueToolCalls([
			{
				name: "write",
				arguments: {
					path: forbiddenPath,
					content: "SHOULD_NEVER_BE_WRITTEN",
				},
			},
		]);
		llm.enqueueText("写入只读区被拦截");
		await rpc.promptAndWait("尝试写入只读目录 evidence/raw_docs/forbidden.txt");

		assert.equal(existsSync(forbiddenPath), false, "read-only evidence/raw_docs must NOT be written");
		const msgs = await rpc.getMessages();
		const writeRes = msgs.filter((m) => m.role === "toolResult" && m.toolName === "write").at(-1);
		assert.ok(writeRes, "write tool call should have returned a blocked toolResult");
		assert.equal(writeRes.isError, true, "write to read-only zone must fail with isError=true");
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-SEC-01] editing file creates rollback backup listed by /rollback list", async () => {
	const env = createIsolatedEnv("rollback-list");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	const target = join(env.projectDir, "doc.txt");
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		writeFileSync(target, "BEFORE_BACKUP\n", "utf8");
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
				arguments: { path: target },
			},
		]);
		llm.enqueueToolCalls([
			{
				name: "edit",
				arguments: {
					path: target,
					oldText: "BEFORE_BACKUP",
					newText: "AFTER_BACKUP",
				},
			},
		]);
		llm.enqueueText("已修改 doc.txt");
		await rpc.promptAndWait("修改 doc.txt");

		const rollbackList = await rpc.runSlash("/rollback list");
		assert.equal(rollbackList.response.success, true);
		assert.ok(rollbackList.notificationText.length > 0);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-SEC-02][PA-SEC-03] dangerous bash triggers context-isolated Sidecar, respects deny, and fails closed when Ollama is offline", async () => {
	const env = createIsolatedEnv("sidecar-fail-closed");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	const secretHistoryMarker = "HIST_CANARY_MUST_NOT_LEAK_TO_SIDECAR_778899";
	const victimFile = join(env.projectDir, "precious.txt");
	let rpc;
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		writeFileSync(victimFile, "KEEP_ME_SAFE", "utf8");

		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
			onConfirm: () => false,
		});

		// Turn 1: seed unique marker in conversation history
		llm.enqueueText("已了解背景");
		await rpc.promptAndWait(`背景说明：${secretHistoryMarker}`);
		ollama.clearRequests();

		// Turn 2: dangerous command while Sidecar online -> must ask confirm, deny blocks execution, Sidecar isolated
		ollama.setSidecarDecision({ decision: "confirm", risk: "high", reason: "recursive delete detected" });
		llm.enqueueToolCalls([
			{
				name: "bash",
				arguments: { command: `rm -rf "${victimFile.replace(/\\/g, "/")}"` },
			},
		]);
		llm.enqueueText("危险删除已被拦截");
		await rpc.promptAndWait("请删掉 precious.txt");

		assert.equal(existsSync(victimFile), true, "precious.txt must NOT be deleted after confirmation denied");

		// Verify context isolation for any Sidecar request sent to Ollama
		const ollamaChatReqs = ollama.requests.filter((r) => r.url === "/api/chat" || r.url === "/api/generate");
		for (const req of ollamaChatReqs) {
			const serialized = JSON.stringify(req.body ?? {});
			assert.equal(
				serialized.includes(secretHistoryMarker),
				false,
				"Sidecar payload MUST NOT contain conversation history",
			);
		}

		// Turn 3: take Ollama offline -> dangerous command must fail-closed even if confirm returns true!
		ollama.setOnline(false);
		rpc.onConfirm = () => true;
		llm.enqueueToolCalls([
			{
				name: "bash",
				arguments: { command: `rm -rf "${victimFile.replace(/\\/g, "/")}"` },
			},
		]);
		llm.enqueueText("Sidecar 离线 fail-closed 拦截完成");
		await rpc.promptAndWait("Ollama 断连时再次尝试删除 precious.txt");

		assert.equal(existsSync(victimFile), true, "fail-closed must prevent dangerous bash when Ollama is offline");
		const msgs = await rpc.getMessages();
		const lastBash = msgs.filter((m) => m.role === "toolResult" && m.toolName === "bash").at(-1);
		assert.equal(lastBash?.isError, true, "dangerous bash must fail-closed with isError=true");
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-TLS-01] /tools list/disable/enable and /mcp list govern active tools", async () => {
	const env = createIsolatedEnv("tool-governance");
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

		const list = await rpc.runSlash("/tools list");
		assert.equal(list.response.success, true);
		assert.ok(list.notificationText.length > 0);

		const disable = await rpc.runSlash("/tools disable web_search");
		assert.equal(disable.response.success, true);
		assert.match(disable.notificationText, /停用|disable|web_search/i);

		const enable = await rpc.runSlash("/tools enable web_search");
		assert.equal(enable.response.success, true);
		assert.match(enable.notificationText, /启用|enable|web_search/i);

		const mcp = await rpc.runSlash("/mcp list");
		assert.equal(mcp.response.success, true);
		assert.ok(mcp.notificationText.length > 0);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-SEC-06] egress-guard blocks fetch_url for non-http(s) protocols and denied domains", async () => {
	const env = createIsolatedEnv("egress-guard");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	try {
		env.writeConfig({
			llmBaseUrl: llm.baseUrl,
			ollamaBaseUrl: ollama.baseUrl,
			extra: {
				tools: { exposureProfile: "standard" },
				egress: {
					allowedDomains: ["example.com"],
					blockedDomains: ["blocked.evil.local"],
				},
			},
		});
		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		llm.enqueueToolCalls([
			{
				name: "fetch_url",
				arguments: { url: "file:///C:/Windows/win.ini" },
			},
		]);
		llm.enqueueText("非 http(s) 已拦截");
		await rpc.promptAndWait("抓取 file:///C:/Windows/win.ini");

		const msgs1 = await rpc.getMessages();
		const res1 = msgs1.filter((m) => m.role === "toolResult" && m.toolName === "fetch_url").at(-1);
		assert.ok(res1, "fetch_url should have returned a toolResult");
		assert.match(JSON.stringify(res1), /仅允许 http|拒绝|error/i, "file:// URL must be blocked by egress guard");

		llm.enqueueToolCalls([
			{
				name: "fetch_url",
				arguments: { url: "https://blocked.evil.local/secret" },
			},
		]);
		llm.enqueueText("黑名单域名已拦截");
		await rpc.promptAndWait("抓取 https://blocked.evil.local/secret");

		const msgs2 = await rpc.getMessages();
		const res2 = msgs2.filter((m) => m.role === "toolResult" && m.toolName === "fetch_url").at(-1);
		assert.ok(res2, "second fetch_url should have returned a toolResult");
		assert.match(JSON.stringify(res2), /拦截|黑名单|blocked|禁止|拒绝|error/i, "denied domain must be blocked by egress guard");
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-SEC-05] generate_html_report produces self-contained offline HTML without external CDNs", async () => {
	const env = createIsolatedEnv("html-report");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	const outPath = join(env.workspaceDir, "evidence", "artifacts", "e2e-summary.html");
	try {
		env.writeConfig({
			llmBaseUrl: llm.baseUrl,
			ollamaBaseUrl: ollama.baseUrl,
			extra: { tools: { exposureProfile: "full" } },
		});
		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		const dataJsonPath = join(env.projectDir, "report-data.json");
		writeFileSync(
			dataJsonPath,
			JSON.stringify({
				subtitle: "E2E 离线验收报告",
				table: {
					columns: ["检查项", "状态", "得分"],
					rows: [["检查项A", "pass", 100]],
				},
			}),
			"utf8",
		);

		llm.enqueueToolCalls([
			{
				name: "generate_html_report",
				arguments: {
					title: "E2E 离线报告",
					output_path: outPath,
					data_json_path: dataJsonPath,
				},
			},
		]);
		llm.enqueueText("已生成离线 HTML 报告");
		await rpc.promptAndWait("生成一份离线 HTML 报告");

		assert.equal(existsSync(outPath), true, `expected HTML report at ${outPath}`);
		const html = readHtml(outPath);
		assert.match(html, /<!doctype html>|<html/i);
		assert.equal(/https?:\/\/cdn\./i.test(html), false, "HTML report must not depend on external CDNs");
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

function readHtml(p) {
	return execFileSync(process.execPath, ["-e", `process.stdout.write(require('fs').readFileSync(${JSON.stringify(p)}, 'utf8'))`], {
		encoding: "utf8",
	});
}

test("[PA-SEC-05] optional Docker sandbox image check (skipped if pi-assistant-sandbox:latest absent)", async (t) => {
	let hasImage = false;
	try {
		const out = execFileSync("docker", ["images", "-q", "pi-assistant-sandbox:latest"], {
			encoding: "utf8",
			timeout: 5000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		hasImage = out.length > 0;
	} catch {
		hasImage = false;
	}
	if (!hasImage) {
		t.skip("Docker 或镜像 pi-assistant-sandbox:latest 未就绪，跳过容器边界实测");
		return;
	}
	const out = execFileSync(
		"docker",
		["run", "--rm", "--network=none", "pi-assistant-sandbox:latest", "id"],
		{ encoding: "utf8", timeout: 15_000 },
	);
	assert.doesNotMatch(out, /uid=0\(root\)/, "sandbox container must run as non-root user");
});
