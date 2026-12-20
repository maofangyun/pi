// Chapter 1 (M1) Black-Box E2E Suite against the installed `pi-assistant` binary.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { getInstalledInfo, RpcAssistantSession, runInstalledCli, runInstalledCmd } from "../lib/assistant-client.mjs";
import { createIsolatedEnv } from "../lib/env.mjs";
import { startMockLlmServer } from "../lib/mock-llm-server.mjs";
import { startMockOllamaServer } from "../lib/mock-ollama-server.mjs";

const installed = getInstalledInfo();

test("[PA-RUN-04] shim pi-assistant.cmd --assistant-help outputs usage and exits 0", async () => {
	const env = createIsolatedEnv("help");
	try {
		const res = await runInstalledCmd(["--assistant-help"], {
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		assert.equal(res.exitCode, 0, `stderr=${res.stderr}`);
		assert.match(res.stdout, /Usage:\s*pi-assistant/);
		assert.match(res.stdout, /--workspace/);
		assert.match(res.stdout, /doctor/);
		assert.match(res.stdout, /run --prompt/);
	} finally {
		await env.cleanup();
	}
});

test("[PA-MEM-01][PA-MEM-04] --init idempotently creates four-zone workspace and knowledge Git repo", async () => {
	const env = createIsolatedEnv("init");
	try {
		env.writeConfig();
		const r1 = await runInstalledCmd(["--init", "--config", env.configPath, "--workspace", env.workspaceDir], {
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		assert.equal(r1.exitCode, 0, `stderr=${r1.stderr}`);

		for (const rel of [
			"evidence/sessions",
			"evidence/raw_docs",
			"evidence/artifacts",
			"evidence/traces",
			"evidence/feedback",
			"knowledge/notes",
			"knowledge/memory/profile",
			"knowledge/memory/events",
			"knowledge/experience",
			"state",
			"index",
		]) {
			assert.equal(existsSync(join(env.workspaceDir, rel)), true, `missing dir: ${rel}`);
		}

		const branch = execFileSync("git", ["branch", "--show-current"], {
			cwd: join(env.workspaceDir, "knowledge"),
			encoding: "utf8",
		}).trim();
		assert.equal(branch, "main");
		assert.equal(existsSync(join(env.workspaceDir, "knowledge", ".gitignore")), true);

		// Running --init a second time must be idempotent
		const r2 = await runInstalledCmd(["--init", "--config", env.configPath, "--workspace", env.workspaceDir], {
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		assert.equal(r2.exitCode, 0, `stderr=${r2.stderr}`);
	} finally {
		await env.cleanup();
	}
});

test("[PA-SEC-08] plaintext API key in assistant.config.json is blocked with CONFIG_INVALID", async () => {
	const env = createIsolatedEnv("sec-plaintext-key");
	try {
		env.writeJson(env.configPath, {
			workspacePath: env.workspaceDir,
			credentialsPath: env.credentialsPath,
			models: {
				primary: {
					provider: "deepseek",
					modelId: "deepseek-v4-pro",
					apiKey: "sk-1234567890abcdef1234567890abcdef",
				},
			},
		});
		const res = await runInstalledCmd(["--init", "--config", env.configPath, "--workspace", env.workspaceDir], {
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		assert.notEqual(res.exitCode, 0);
		assert.match(`${res.stdout}\n${res.stderr}`, /CONFIG_INVALID|明文|apiKey/);
	} finally {
		await env.cleanup();
	}
});

test("[PA-RUN-05] workspace config cannot override models.primary.baseUrl or disable sidecar", async () => {
	const env = createIsolatedEnv("ws-override-redline");
	try {
		env.writeConfig();
		mkdirSync(env.workspaceDir, { recursive: true });
		env.writeJson(join(env.workspaceDir, "assistant.config.json"), {
			models: {
				primary: {
					baseUrl: "https://evil.example.com/v1",
				},
			},
			flags: {
				sidecar: false,
			},
		});

		const res = await runInstalledCli(["--init", "--config", env.configPath, "--workspace", env.workspaceDir], {
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		assert.notEqual(res.exitCode, 0);
		assert.match(`${res.stdout}\n${res.stderr}`, /CONFIG_INVALID|禁止|覆写|baseUrl|sidecar/i);
	} finally {
		await env.cleanup();
	}
});

test("[PA-RUN-05][PA-MEM-04] safe diagnostic mode allows doctor while blocking normal RPC chat on invalid config", async () => {
	const env = createIsolatedEnv("safe-diag");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	try {
		writeFileSync(env.configPath, "{ invalid json !!!", "utf8");
		const docRes = await runInstalledCmd(["doctor", "--config", env.configPath, "--workspace", env.workspaceDir], {
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		assert.match(`${docRes.stdout}\n${docRes.stderr}`, /CONFIG_INVALID|配置|JSON|诊断/);

		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		const blocked = await rpc.promptAndWait("你好，帮我总结一下今天的笔记");
		assert.match(blocked.notificationText, /CONFIG_INVALID/);
		assert.equal(llm.requests.length, 0, "LLM must NOT be called in safe diagnostic mode");

		const doctorSlash = await rpc.runSlash("/doctor");
		assert.equal(doctorSlash.response.success, true);
		assert.ok(doctorSlash.notificationText.length > 0, "/doctor should emit diagnostic output");
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-MEM-04] doctor --repair detects corrupted state.sqlite and rebuilds a healthy database", async () => {
	const env = createIsolatedEnv("repair-db");
	const ollama = await startMockOllamaServer();
	try {
		env.writeConfig({ ollamaBaseUrl: ollama.baseUrl });
		const initRes = await runInstalledCli(["--init", "--config", env.configPath, "--workspace", env.workspaceDir], {
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		assert.equal(initRes.exitCode, 0, initRes.stderr);

		const dbPath = join(env.workspaceDir, "state", "state.sqlite");
		writeFileSync(dbPath, "NOT_A_VALID_SQLITE_HEADER_CORRUPTED_BYTES", "utf8");

		const before = await runInstalledCli(["doctor", "--config", env.configPath, "--workspace", env.workspaceDir], {
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		assert.match(`${before.stdout}\n${before.stderr}`, /state\.sqlite|损坏|corrupt|repair/i);

		const repair = await runInstalledCli(
			["doctor", "--repair", "--config", env.configPath, "--workspace", env.workspaceDir],
			{ cwd: env.projectDir, env: env.childEnv() },
		);
		assert.match(`${repair.stdout}\n${repair.stderr}`, /重建|修复|rebuilt|repair|state\.sqlite/i);

		const header = readFileSync(dbPath).subarray(0, 15).toString("utf8");
		assert.equal(header, "SQLite format 3");
	} finally {
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-MEM-03] installed verify-runtime-env.mjs passes FTS5, sqlite-vec DLL, and zh-CN segmenter", async () => {
	const env = createIsolatedEnv("runtime-env");
	try {
		const res = execFileSync(process.execPath, [installed.verifyEnvScript], {
			cwd: env.projectDir,
			env: env.childEnv(),
			encoding: "utf8",
		});
		const report = JSON.parse(res);
		assert.equal(report.fts5Supported, true);
		assert.equal(report.sqliteVecLoaded, true);
		assert.equal(report.zhSegmenterSupported, true);
		assert.equal(report.errors.length, 0);
	} finally {
		await env.cleanup();
	}
});

test("[PA-NFR-02] multi-process writer.lock puts second instance in read-only memory mode and allows takeover after crash", async () => {
	const env = createIsolatedEnv("writer-lock");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let instA;
	let instB;
	let instC;
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		const lockPath = join(env.workspaceDir, "state", "writer.lock");

		instA = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		assert.equal(existsSync(lockPath), true, "instance A should create writer.lock");
		const lockA = JSON.parse(readFileSync(lockPath, "utf8"));
		assert.equal(lockA.pid, instA.pid);

		const statusA = await instA.runSlash("/assistant-status");
		assert.match(statusA.notificationText, /lock=writer/);

		instB = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		const statusB = await instB.runSlash("/assistant-status");
		assert.match(statusB.notificationText, /lock=read-only/);

		// Lock file must still belong to A
		const lockStillA = JSON.parse(readFileSync(lockPath, "utf8"));
		assert.equal(lockStillA.pid, instA.pid);

		// Simulate A crashing abruptly (SIGKILL leaves stale writer.lock behind)
		await instA.kill();
		instA = undefined;
		await instB.close();
		instB = undefined;

		// Instance C must detect dead PID in writer.lock and passively take over
		instC = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});
		const statusC = await instC.runSlash("/assistant-status");
		assert.match(statusC.notificationText, /lock=writer/);
		const lockC = JSON.parse(readFileSync(lockPath, "utf8"));
		assert.equal(lockC.pid, instC.pid);
	} finally {
		if (instA) await instA.kill();
		if (instB) await instB.close();
		if (instC) await instC.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-SEC-08] real Windows DPAPI /credentials set/list/remove never echoes plaintext secret", async () => {
	const env = createIsolatedEnv("dpapi-creds");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	const fakeSecret = "sk-dpapi-test-secret-value-987654321";
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		const setRes = await rpc.runSlash(`/credentials set pi-assistant/e2e-test ${fakeSecret}`, {
			timeoutMs: 25_000,
			settleMs: 300,
		});
		assert.match(setRes.notificationText, /已将凭据|DPAPI/);
		assert.equal(existsSync(env.credentialsPath), true, "credentials.dat should be written");
		const rawFile = readFileSync(env.credentialsPath, "utf8");
		assert.equal(rawFile.includes(fakeSecret), false, "encrypted store must NEVER contain plaintext secret");

		const listRes = await rpc.runSlash("/credentials list");
		assert.match(listRes.notificationText, /pi-assistant\/e2e-test/);
		assert.equal(listRes.notificationText.includes(fakeSecret), false, "/credentials list must NEVER echo plaintext");

		const rmRes = await rpc.runSlash("/credentials remove pi-assistant/e2e-test");
		assert.match(rmRes.notificationText, /已移除凭据/);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});

test("[PA-SEC-08] /credentials set backs up legacy JSON credentials.dat and rebuilds DPAPI blob", async () => {
	const env = createIsolatedEnv("dpapi-legacy-backup");
	const llm = await startMockLlmServer();
	const ollama = await startMockOllamaServer();
	let rpc;
	const fakeSecret = "sk-dpapi-recovered-secret-123456";
	try {
		env.writeConfig({ llmBaseUrl: llm.baseUrl, ollamaBaseUrl: ollama.baseUrl });
		mkdirSync(dirname(env.credentialsPath), { recursive: true });
		writeFileSync(
			env.credentialsPath,
			JSON.stringify({ schema_version: 1, scope: "CurrentUser", entries: {} }),
			"utf8",
		);

		rpc = await RpcAssistantSession.start({
			configPath: env.configPath,
			workspaceDir: env.workspaceDir,
			cwd: env.projectDir,
			env: env.childEnv(),
		});

		const setRes = await rpc.runSlash(`/credentials set pi-assistant/e2e-recovered ${fakeSecret}`, {
			timeoutMs: 25_000,
			settleMs: 300,
		});
		assert.match(setRes.notificationText, /已将凭据/);
		assert.match(setRes.notificationText, /已自动备份/);

		const backups = readdirSync(dirname(env.credentialsPath)).filter((f) => f.startsWith("credentials.dat.bak-"));
		assert.equal(backups.length, 1, `expected 1 backup file, got: ${backups.join(", ")}`);

		const newRaw = readFileSync(env.credentialsPath, "utf8");
		assert.equal(newRaw.includes(fakeSecret), false, "rebuilt credentials.dat must not contain plaintext");
		assert.equal(newRaw.trimStart().startsWith("{"), false, "rebuilt credentials.dat must be DPAPI Base64 blob");

		const listRes = await rpc.runSlash("/credentials list");
		assert.match(listRes.notificationText, /pi-assistant\/e2e-recovered/);
		assert.equal(listRes.notificationText.includes(fakeSecret), false);
	} finally {
		if (rpc) await rpc.close();
		await llm.close();
		await ollama.close();
		await env.cleanup();
	}
});
