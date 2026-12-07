// Windows DPAPI-backed credential store (PA-SEC-08) with startup in-memory caching and child-process env stripping.
// Zero native compilation: uses PowerShell ConvertTo-SecureString / ConvertFrom-SecureString (DPAPI CurrentUser scope).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { scanTextForSecrets } from "../memory/secret-guard.ts";

export interface CredentialCipher {
	encrypt(plaintext: string): string;
	decrypt(ciphertext: string): string;
}

export interface StoredCredentialEntry {
	ciphertext: string;
	updatedAt: string;
}

export interface CredentialFilePayload {
	schema_version: 1;
	scope: "CurrentUser";
	entries: Record<string, StoredCredentialEntry>;
}

export interface CredentialMetadata {
	ref: string;
	updatedAt: string;
}

export type CredentialSource = "dpapi" | "env" | "pi_auth_json";

export interface ResolvedCredential {
	value: string;
	source: CredentialSource;
	detail: string;
}

export class CredentialStoreError extends Error {
	readonly ref?: string;

	constructor(message: string, ref?: string) {
		super(message);
		this.name = "CredentialStoreError";
		this.ref = ref;
	}
}

const SECRET_ENV_NAME_REGEX =
	/(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_PRIVATE_KEY|^DEEPSEEK_API_KEY|^OPENAI_API_KEY|^ANTHROPIC_API_KEY|^GEMINI_API_KEY)$/i;
const VALID_CREDENTIAL_REF_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$/;
const SECRET_PREFIX_REGEX = /^(?:sk|pk|rk|ghp|gho|glpat|xox[baprs]|AIza|AKIA)[-_]/i;

/** Check whether a credentialRef string accidentally looks like a raw API key or secret value. */
export function isSecretLikeRef(ref: string): boolean {
	const trimmed = ref.trim();
	if (!trimmed) return false;
	return SECRET_PREFIX_REGEX.test(trimmed) || scanTextForSecrets(trimmed).hasSecrets;
}

/** Validate a credentialRef name before storing, blocking raw API keys from being used as key names (PA-SEC-08). */
export function validateCredentialRef(rawRef: string): string {
	const trimmed = rawRef.trim();
	if (!trimmed) {
		throw new CredentialStoreError("凭据名称（credentialRef）不能为空。");
	}
	if (isSecretLikeRef(trimmed)) {
		throw new CredentialStoreError(
			"安全拦截（PA-SEC-08）：检测到凭据名称（credentialRef）疑似为明文 API Key，拒绝将其作为名称保存。正确用法：先输入逻辑名称再输入密钥，例如 /credentials set pi-assistant/deepseek",
		);
	}
	if (!VALID_CREDENTIAL_REF_REGEX.test(trimmed)) {
		throw new CredentialStoreError(
			`非法凭据名称 "${trimmed}"：仅允许字母、数字、点、下划线、短横线与斜杠（最长 64 字符），例如 pi-assistant/deepseek。`,
		);
	}
	return trimmed;
}

/** Mask any legacy/corrupted credentialRef that looks like a plaintext secret so list() can never echo a key. */
export function maskSecretLikeRef(ref: string): string {
	if (isSecretLikeRef(ref)) {
		return "[REDACTED_SECRET_REF]（疑似误将明文密钥填作名称，请运行 /credentials prune-leaked 清理）";
	}
	return ref;
}

/** Resolve the default OS-local credential store path outside the workspace (%APPDATA%\pi-assistant\credentials.dat). */
export function getDefaultCredentialsFilePath(env: NodeJS.ProcessEnv = process.env): string {
	if (process.platform === "win32") {
		const appData = env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
		return join(appData, "pi-assistant", "credentials.dat");
	}
	const configHome = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
	return join(configHome, "pi-assistant", "credentials.dat");
}

/** Resolve pi's native auth.json path (~/.pi/agent/auth.json or $PI_CODING_AGENT_DIR/auth.json). */
export function getPiAuthJsonPath(env: NodeJS.ProcessEnv = process.env): string {
	const customDir = env.PI_CODING_AGENT_DIR?.trim();
	if (customDir) {
		return join(customDir, "auth.json");
	}
	return join(homedir(), ".pi", "agent", "auth.json");
}

/** Read an api_key credential for a given provider from pi's native auth.json (returns undefined if missing/invalid). */
export function readPiAuthJsonApiKey(
	provider: string,
	options: { authJsonPath?: string; env?: NodeJS.ProcessEnv } = {},
): string | undefined {
	const targetProvider = provider.trim();
	if (!targetProvider) return undefined;
	const authPath = options.authJsonPath ?? getPiAuthJsonPath(options.env);
	if (!existsSync(authPath)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const entry = parsed[targetProvider];
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
		const rec = entry as { type?: unknown; key?: unknown };
		if (rec.type === "api_key" && typeof rec.key === "string" && rec.key.trim().length > 0) {
			return rec.key.trim();
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** Create the default Windows PowerShell DPAPI CurrentUser cipher (compatible with PS 5.1 & PS 7). */
export function createWindowsDpapiCipher(): CredentialCipher {
	const psBin = "powershell.exe";
	return {
		encrypt(plaintext: string): string {
			if (process.platform !== "win32") {
				throw new CredentialStoreError(
					"当前非 Windows 环境，无法调用 Windows DPAPI；请注入自定义 cipher 或使用环境变量。",
				);
			}
			const b64 = Buffer.from(plaintext, "utf8").toString("base64");
			const script = [
				"$ErrorActionPreference = 'Stop'",
				"$plain = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:PI_CRED_INPUT))",
				"$sec = ConvertTo-SecureString -String $plain -AsPlainText -Force",
				"$cipher = ConvertFrom-SecureString -SecureString $sec",
				"[Console]::Out.Write($cipher)",
			].join("; ");
			const out = execFileSync(psBin, ["-NoProfile", "-NonInteractive", "-Command", script], {
				encoding: "utf8",
				timeout: 15_000,
				env: { ...process.env, PI_CRED_INPUT: b64 },
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
			if (!out) {
				throw new CredentialStoreError("DPAPI 加密返回空密文。");
			}
			return out;
		},
		decrypt(ciphertext: string): string {
			if (process.platform !== "win32") {
				throw new CredentialStoreError(
					"当前非 Windows 环境，无法调用 Windows DPAPI；请注入自定义 cipher 或使用环境变量。",
				);
			}
			const script = [
				"$ErrorActionPreference = 'Stop'",
				"$sec = ConvertTo-SecureString -String $env:PI_CRED_CIPHER",
				"$cred = New-Object System.Net.NetworkCredential('', $sec)",
				"$bytes = [System.Text.Encoding]::UTF8.GetBytes($cred.Password)",
				"[Console]::Out.Write([System.Convert]::ToBase64String($bytes))",
			].join("; ");
			try {
				const b64 = execFileSync(psBin, ["-NoProfile", "-NonInteractive", "-Command", script], {
					encoding: "utf8",
					timeout: 15_000,
					env: { ...process.env, PI_CRED_CIPHER: ciphertext },
					stdio: ["ignore", "pipe", "pipe"],
				}).trim();
				return Buffer.from(b64, "base64").toString("utf8");
			} catch (error) {
				throw new CredentialStoreError(
					`DPAPI 凭证解密失败（可能因重装系统、更换 Windows 账号或管理员重置密码导致）：${error instanceof Error ? error.message : String(error)}。请运行 /credentials set <名称> 重新录入。`,
				);
			}
		},
	};
}

/**
 * Strip all API keys, tokens, and credential environment variables before spawning
 * Docker sandboxes, Ollama Sidecar, user hooks, or host subprocesses (PA-SEC-08).
 */
export function stripCredentialsFromEnv(
	env: NodeJS.ProcessEnv = process.env,
	extraSensitiveNames: readonly string[] = [],
): Record<string, string> {
	const extraSet = new Set(extraSensitiveNames.map((n) => n.toUpperCase()));
	const sanitized: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (SECRET_ENV_NAME_REGEX.test(key) || extraSet.has(key.toUpperCase())) {
			continue;
		}
		sanitized[key] = value;
	}
	return sanitized;
}

/** Encrypted credential store that decrypts once at startup into main-process memory. */
export class CredentialStore {
	private readonly filePath: string;
	private readonly cipher: CredentialCipher;
	private readonly memoryCache = new Map<string, string>();
	private unlocked = false;

	constructor(options: { filePath?: string; cipher?: CredentialCipher } = {}) {
		this.filePath = options.filePath ?? getDefaultCredentialsFilePath();
		this.cipher = options.cipher ?? createWindowsDpapiCipher();
	}

	/** Path of the encrypted credentials.dat file (outside workspace). */
	getFilePath(): string {
		return this.filePath;
	}

	/** One-time startup decryption into main-process memory; returns failed refs without throwing unless strict=true. */
	unlockAll(strict = false): { loaded: string[]; failed: Array<{ ref: string; error: string }> } {
		const payload = this.readPayload();
		const loaded: string[] = [];
		const failed: Array<{ ref: string; error: string }> = [];
		this.memoryCache.clear();

		for (const [ref, entry] of Object.entries(payload.entries)) {
			try {
				const plain = this.cipher.decrypt(entry.ciphertext);
				this.memoryCache.set(ref, plain);
				loaded.push(ref);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				failed.push({ ref, error: msg });
				if (strict) {
					throw new CredentialStoreError(
						`凭据 "${ref}" 解密失败：${msg}。请使用 /credentials set ${ref} 重新录入。`,
						ref,
					);
				}
			}
		}

		this.unlocked = true;
		return { loaded, failed };
	}

	/** Encrypt and store a credential under ref, updating the in-memory cache immediately. */
	set(ref: string, plaintextSecret: string): CredentialMetadata {
		const normalizedRef = validateCredentialRef(ref);
		const secret = plaintextSecret.trim();
		if (!secret) {
			throw new CredentialStoreError("凭据值不能为空。");
		}

		const ciphertext = this.cipher.encrypt(secret);
		const updatedAt = new Date().toISOString();
		const payload = this.readPayload();
		payload.entries[normalizedRef] = { ciphertext, updatedAt };
		this.writePayload(payload);
		this.memoryCache.set(normalizedRef, secret);
		return { ref: normalizedRef, updatedAt };
	}

	/** Read a cached secret from main-process memory (unlocking once if needed). */
	get(ref: string): string | undefined {
		if (!this.unlocked) {
			this.unlockAll(false);
		}
		return this.memoryCache.get(ref);
	}

	/** Resolve a credential with source attribution: DPAPI store -> env var -> pi native auth.json. */
	resolveWithSource(options: {
		credentialRef?: string;
		fallbackEnvVar?: string;
		provider?: string;
		env?: NodeJS.ProcessEnv;
		authJsonPath?: string;
	}): ResolvedCredential | undefined {
		const env = options.env ?? process.env;
		if (options.credentialRef) {
			const cached = this.get(options.credentialRef);
			if (cached) {
				return {
					value: cached,
					source: "dpapi",
					detail: `Windows DPAPI (${options.credentialRef})`,
				};
			}
		}
		if (options.fallbackEnvVar) {
			const fromEnv = env[options.fallbackEnvVar]?.trim();
			if (fromEnv) {
				return {
					value: fromEnv,
					source: "env",
					detail: `环境变量 ${options.fallbackEnvVar}`,
				};
			}
		}
		if (options.provider) {
			const fromAuthJson = readPiAuthJsonApiKey(options.provider, {
				authJsonPath: options.authJsonPath,
				env,
			});
			if (fromAuthJson) {
				return {
					value: fromAuthJson,
					source: "pi_auth_json",
					detail: `pi 原生认证文件 (~/.pi/agent/auth.json:${options.provider})`,
				};
			}
		}
		return undefined;
	}

	/** Resolve a credential via DPAPI store first, falling back to env var and optional pi auth.json provider. */
	resolve(
		credentialRef?: string,
		fallbackEnvVar?: string,
		env: NodeJS.ProcessEnv = process.env,
		provider?: string,
		authJsonPath?: string,
	): string | undefined {
		return this.resolveWithSource({ credentialRef, fallbackEnvVar, provider, env, authJsonPath })?.value;
	}

	/** List stored credential names and update timestamps (NEVER returns secret values; masks secret-like refs). */
	list(): CredentialMetadata[] {
		const payload = this.readPayload();
		return Object.entries(payload.entries)
			.map(([ref, entry]) => ({ ref: maskSecretLikeRef(ref), updatedAt: entry.updatedAt }))
			.sort((a, b) => a.ref.localeCompare(b.ref));
	}

	/** Remove any accidentally persisted entries whose key name (ref) looks like a plaintext API key. */
	pruneSecretLikeRefs(): number {
		const payload = this.readPayload();
		let removed = 0;
		for (const ref of Object.keys(payload.entries)) {
			if (isSecretLikeRef(ref)) {
				delete payload.entries[ref];
				this.memoryCache.delete(ref);
				removed += 1;
			}
		}
		if (removed > 0) {
			this.writePayload(payload);
		}
		return removed;
	}

	/** Check whether a credentialRef is stored in credentials.dat. */
	has(ref: string): boolean {
		const payload = this.readPayload();
		return Object.hasOwn(payload.entries, ref);
	}

	/** Remove a stored credential from disk and memory cache. */
	remove(ref: string): boolean {
		const payload = this.readPayload();
		if (!Object.hasOwn(payload.entries, ref)) {
			return false;
		}
		delete payload.entries[ref];
		this.writePayload(payload);
		this.memoryCache.delete(ref);
		return true;
	}

	/** Verify every stored credential can be decrypted cleanly (used by /doctor). */
	verifyHealth(): {
		ok: boolean;
		total: number;
		healthyRefs: string[];
		failedRefs: Array<{ ref: string; error: string }>;
	} {
		const payload = this.readPayload();
		const healthyRefs: string[] = [];
		const failedRefs: Array<{ ref: string; error: string }> = [];
		for (const [ref, entry] of Object.entries(payload.entries)) {
			try {
				this.cipher.decrypt(entry.ciphertext);
				healthyRefs.push(ref);
			} catch (error) {
				failedRefs.push({ ref, error: error instanceof Error ? error.message : String(error) });
			}
		}
		return {
			ok: failedRefs.length === 0,
			total: healthyRefs.length + failedRefs.length,
			healthyRefs,
			failedRefs,
		};
	}

	private readPayload(): CredentialFilePayload {
		if (!existsSync(this.filePath)) {
			return { schema_version: 1, scope: "CurrentUser", entries: {} };
		}
		try {
			const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<CredentialFilePayload>;
			return {
				schema_version: 1,
				scope: "CurrentUser",
				entries: parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {},
			};
		} catch {
			return { schema_version: 1, scope: "CurrentUser", entries: {} };
		}
	}

	private writePayload(payload: CredentialFilePayload): void {
		mkdirSync(dirname(this.filePath), { recursive: true });
		writeFileSync(this.filePath, JSON.stringify(payload, null, 2), "utf8");
	}
}
