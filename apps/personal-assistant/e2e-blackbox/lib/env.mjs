// Isolated environment helpers for black-box E2E tests against the installed `pi-assistant` binary.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const thisDir = dirname(fileURLToPath(import.meta.url));
export const E2E_ROOT = resolve(thisDir, "..");
export const APP_DIR = resolve(E2E_ROOT, "..");
export const REPO_ROOT = resolve(APP_DIR, "..", "..");
export const REPORT_DIR = resolve(REPO_ROOT, ".artifacts", "personal-assistant-e2e-report");

/**
 * Resolve the locally installed `pi-assistant` executable and package paths.
 * Supports override via `PI_ASSISTANT_BIN` (path to `pi-assistant.cmd`).
 */
export function resolveInstalledAssistant() {
	const binOverride = process.env.PI_ASSISTANT_BIN?.trim();
	const defaultInstallDir = process.env.LOCALAPPDATA
		? join(process.env.LOCALAPPDATA, "pi-assistant-app")
		: resolve(REPO_ROOT, ".artifacts", "pi-assistant-app");
	const installDir = binOverride ? dirname(resolve(binOverride)) : defaultInstallDir;
	const cmdPath = binOverride ? resolve(binOverride) : join(installDir, "pi-assistant.cmd");
	const pkgDir = join(installDir, "node_modules", "@earendil-works", "pi-personal-assistant");
	const cliJsPath = join(pkgDir, "dist", "src", "cli.js");
	const verifyEnvScript = join(pkgDir, "scripts", "verify-runtime-env.mjs");

	if (!existsSync(cmdPath) || !existsSync(cliJsPath)) {
		throw new Error(
			`未找到已安装的 pi-assistant（期望位置：${cmdPath} / ${cliJsPath}）。请先运行打包并安装脚本：npm --prefix apps/personal-assistant run pack:local && install-local.ps1`,
		);
	}

	let version = "unknown";
	const pkgJsonPath = join(pkgDir, "package.json");
	if (existsSync(pkgJsonPath)) {
		const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
		if (typeof pkg.version === "string") version = pkg.version;
	}

	return {
		installDir,
		cmdPath,
		pkgDir,
		cliJsPath,
		verifyEnvScript,
		version,
	};
}

/** Sleep helper for Windows file-handle release retries. */
export function delay(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

/**
 * Create a completely isolated temporary environment per E2E test:
 * - `workspaceDir`: four-zone assistant workspace
 * - `projectDir`: external user project cwd
 * - `agentDir`: isolated `PI_CODING_AGENT_DIR` (prevents polluting `~/.pi/agent`)
 * - `credentialsPath`: isolated DPAPI credential store path
 * - `configPath`: default `assistant.config.json` path
 */
export function createIsolatedEnv(name = "case") {
	const safeName = name.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 32);
	// Place isolated test dirs outside %LOCALAPPDATA%\Temp so `projectDir` models a normal
	// non-high-risk external project directory (Spec §1.3 classifies %LOCALAPPDATA% as high-risk).
	const baseTmpDir = resolve(REPO_ROOT, ".artifacts", "e2e-tmp");
	mkdirSync(baseTmpDir, { recursive: true });
	const root = mkdtempSync(join(baseTmpDir, `pa-${safeName}-`));
	const workspaceDir = join(root, "workspace");
	const projectDir = join(root, "project");
	const agentDir = join(root, "pi-agent");
	const credentialsPath = join(root, "secrets", "credentials.dat");
	const configPath = join(root, "assistant.config.json");

	mkdirSync(projectDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(dirname(credentialsPath), { recursive: true });

	function writeJson(filePath, data) {
		mkdirSync(dirname(filePath), { recursive: true });
		writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
		return filePath;
	}

	/**
	 * Build a valid `assistant.config.json` pointing to local mock servers when provided.
	 */
	function writeConfig({
		llmBaseUrl,
		ollamaBaseUrl = "http://127.0.0.1:19999",
		modelId = "deepseek-v4-pro",
		provider = "deepseek",
		thinking = "low",
		extra = {},
	} = {}) {
		const cfg = {
			workspacePath: workspaceDir,
			credentialsPath,
			models: {
				primary: {
					provider,
					modelId,
					thinking,
					...(llmBaseUrl ? { baseUrl: llmBaseUrl } : {}),
					credentialRef: "pi-assistant/e2e-deepseek",
				},
				ollama: {
					baseUrl: ollamaBaseUrl,
					sidecarModel: "qwen3-4b",
					embeddingModel: "bge-m3",
					keepAlive: "5m",
					sidecarTimeoutMs: 1500,
					embedMicroBatchSize: 4,
				},
				...extra.models,
			},
			...extra,
		};
		// Ensure merged models preserves primary/ollama when extra.models is passed partially
		if (extra.models) {
			cfg.models = {
				primary: {
					provider,
					modelId,
					thinking,
					...(llmBaseUrl ? { baseUrl: llmBaseUrl } : {}),
					credentialRef: "pi-assistant/e2e-deepseek",
					...extra.models.primary,
				},
				ollama: {
					baseUrl: ollamaBaseUrl,
					sidecarModel: "qwen3-4b",
					embeddingModel: "bge-m3",
					keepAlive: "5m",
					sidecarTimeoutMs: 1500,
					embedMicroBatchSize: 4,
					...extra.models.ollama,
				},
				...Object.fromEntries(
					Object.entries(extra.models).filter(([k]) => k !== "primary" && k !== "ollama"),
				),
			};
		}
		return writeJson(configPath, cfg);
	}

	/**
	 * Build a sanitized child-process environment isolated from host proxies and user `~/.pi/agent`.
	 */
	function childEnv(extra = {}) {
		const env = { ...process.env };
		for (const key of Object.keys(env)) {
			const lower = key.toLowerCase();
			if (lower === "http_proxy" || lower === "https_proxy" || lower === "all_proxy") {
				delete env[key];
			}
		}
		env.NO_PROXY = "127.0.0.1,localhost,::1";
		env.no_proxy = "127.0.0.1,localhost,::1";
		env.PI_CODING_AGENT_DIR = agentDir;
		env.PI_ASSISTANT_CONFIG = configPath;
		env.PI_ASSISTANT_WORKSPACE = workspaceDir;
		env.DEEPSEEK_API_KEY = "e2e-dummy-key-not-real";
		env.NO_COLOR = "1";
		env.FORCE_COLOR = "0";
		return { ...env, ...extra };
	}

	async function cleanup() {
		for (let i = 0; i < 6; i++) {
			try {
				rmSync(root, { recursive: true, force: true });
				return;
			} catch {
				await delay(150 * (i + 1));
			}
		}
	}

	return {
		root,
		workspaceDir,
		projectDir,
		agentDir,
		credentialsPath,
		configPath,
		writeJson,
		writeConfig,
		childEnv,
		cleanup,
	};
}
