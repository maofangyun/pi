// Chapters 6–9 (M6–M9) Black-Box E2E Suite: headless `run --json`, /trace, /cost,
// /cleanup --dry-run, /feedback, /evolve, /migrate --dry-run, & /runs.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RpcAssistantSession, runInstalledCli } from "../lib/assistant-client.mjs";
import { createIsolatedEnv } from "../lib/env.mjs";
import { startMockLlmServer } from "../lib/mock-llm-server.mjs";
import { startMockOllamaServer } from "../lib/mock-ollama-server.mjs";

test("[PA-RUN-04] headless pi-assistant run --prompt --json returns structured JSON and exit code 0", async () => {
	const env = createIsolatedEnv("headless-run");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		llm.enqueueText("无头任务执行成功");

		const res = await runInstalledCli(
			["run", "--prompt", "执行一次无头冒烟测试", "--json", "--config", env.configPath, "--workspace", env.workspaceDir],
			{ cwd: env.projectDir, env: env.childEnv(), timeoutMs: 35_000 },
		);

		assert.equal(res.exitCode, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
		const lines = res.stdout
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);
		const lastJsonLine = [...lines].reverse().find((l) => l.startsWith("{") && l.endsWith("}"));
		assert.ok(lastJsonLine, `expected JSON output line in stdout:\n${res.stdout}`);
		const parsed = JSON.parse(lastJsonLine);
		assert.ok(typeof parsed.runId === "string" && parsed.runId.length > 0);
		assert.equal(parsed.status, "completed");
	} finally {
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-EVAL-01][PA-EVAL-02] /trace and /cost today report recorded LLM turn telemetry", async () => {
	const env = createIsolatedEnv("trace-cost");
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

		llm.enqueueText("已记录本次对话统计", { promptTokens: 200, completionTokens: 40, cachedTokens: 120 });
		await rpc.promptAndWait("执行一次用于统计的对话");

		const traceRes = await rpc.runSlash("/trace");
		assert.equal(traceRes.response.success, true);
		assert.ok(traceRes.notificationText.length > 0, "/trace should emit summary text");

		const costRes = await rpc.runSlash("/cost today");
		assert.equal(costRes.response.success, true);
		assert.ok(costRes.notificationText.length > 0, "/cost today should emit cost breakdown");
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-NFR-01] /cleanup --dry-run flags expired artifacts without touching knowledge/", async () => {
	const env = createIsolatedEnv("cleanup-dry-run");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	try {
		env.writeConfig({
			llmBaseUrl: llm.baseUrl,
			ollamaBaseUrl: ollama.baseUrl,
			extra: {
				retention: {
					artifactsDays: 1,
					backupsDays: 1,
					tracesDays: 1,
				},
			},
		});
		const artifactsDir = join(env.workspaceDir, "evidence", "artifacts");
		const notesDir = join(env.workspaceDir, "knowledge", "notes");
		mkdirSync(artifactsDir, { recursive: true });
		mkdirSync(notesDir, { recursive: true });

		const staleArtifact = join(artifactsDir, "old-dump.txt");
		const preciousNote = join(notesDir, "keep-forever.md");
		writeFileSync(staleArtifact, "stale", "utf8");
		writeFileSync(preciousNote, "# Keep Forever", "utf8");
		const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
		utimesSync(staleArtifact, oldDate, oldDate);
		utimesSync(preciousNote, oldDate, oldDate);

		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		const cleanup = await rpc.runSlash("/cleanup --dry-run");
		assert.equal(cleanup.response.success, true);
		assert.equal(existsSync(staleArtifact), true, "--dry-run must not delete files");
		assert.equal(existsSync(preciousNote), true, "cleanup must never touch knowledge/");
		assert.ok(cleanup.notificationText.length > 0);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-EVAL-01][PA-EVO-01] /feedback writes immutable record and /evolve executes safely", async () => {
	const env = createIsolatedEnv("feedback-evolve");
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

		const fb = await rpc.runSlash("/feedback 回答里漏掉了 PDF 页码出处");
		assert.equal(fb.response.success, true);
		const fbDir = join(env.workspaceDir, "evidence", "feedback");
		assert.ok(readdirSync(fbDir).length >= 1, "feedback record should be persisted under evidence/feedback/");

		const evo = await rpc.runSlash("/evolve");
		assert.equal(evo.response.success, true);
		assert.ok(evo.notificationText.length > 0);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-NFR-03][PA-ASY-01] /migrate --dry-run and /runs respond cleanly", async () => {
	const env = createIsolatedEnv("migrate-runs");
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

		const mig = await rpc.runSlash("/migrate --dry-run");
		assert.equal(mig.response.success, true);
		assert.ok(mig.notificationText.length > 0);

		const runs = await rpc.runSlash("/runs");
		assert.equal(runs.response.success, true);
		assert.ok(runs.notificationText.length > 0);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});
