// Windows DPAPI batch-encrypted credential store (PA-SEC-08) with stdin/stdout Base64 UTF-8 transport,
// proper-lockfile serialized writes, mtime cross-instance cache refresh, and full subprocess env stripping.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AssistantError } from "../errors.ts";
import { withProperFileLockSync } from "../runtime/writer-lock.ts";

export interface CredentialCipher {
	encrypt(plaintext: string): string;
	decrypt(ciphertext: string): string;
}

export interface DecryptedCredentialMapPayload {
	version: 1;
	updatedAt: string;
	credentials: Record<string, string>;
}

export interface CredentialMetadata {
	ref: string;
	updatedAt: string;
	backedUpCorruptFile?: string;
}

export type CredentialSource = "dpapi" | "env" | "pi_auth_json";

export interface ResolvedCredential {
	value: string;
	source: CredentialSource;
	detail: string;
}

export class CredentialStoreError extends AssistantError {
	readonly ref?: string;

	constructor(message: string, ref?: string, cause?: unknown) {
		super("CREDENTIAL_ERROR", message, {
			cause,
			details: ref ? { ref } : undefined,
		});
		this.name = "CredentialStoreError";
		this.ref = ref;
	}
}

export const BUILTIN_PROVIDER_ENV_BLACKLIST: readonly string[] = [
	"DEEPSEEK_API_KEY",
	"OPENAI_API_KEY",
	"ANTHROPIC_API_KEY",
	"GLM_API_KEY",
	"ZHIPU_API_KEY",
	"ZHIPUAI_API_KEY",
	"RERANK_API_KEY",
	"SILICONFLOW_API_KEY",
	"TAVILY_API_KEY",
	"BRAVE_API_KEY",
	"SERPER_API_KEY",
	"JINA_API_KEY",
	"DASHSCOPE_API_KEY",
	"QWEN_API_KEY",
	"MOONSHOT_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"MISTRAL_API_KEY",
	"XAI_API_KEY",
	"GROQ_API_KEY",
	"OPENROUTER_API_KEY",
	"COHERE_API_KEY",
	"VOYAGE_API_KEY",
];

const BUILTIN_BLACKLIST_UPPER = new Set(BUILTIN_PROVIDER_ENV_BLACKLIST.map((k) => k.toUpperCase()));
const SECRET_ENV_SUFFIX_REGEX = /(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_PRIVATE_KEY|_ACCESS_KEY)$/i;
const VALID_CREDENTIAL_REF_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$/;
const SECRET_LIKE_REF_REGEX =
	/^(?:sk-[A-Za-z0-9_-]{10,}|pk-[A-Za-z0-9_-]{10,}|rk-[A-Za-z0-9_-]{10,}|(?:ghp|gho|glpat|xox[baprs])[-_][A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{12,})$/;

/** Check whether a credentialRef string accidentally looks like a raw API key. */
export function isSecretLikeRef(ref: string): boolean {
	const trimmed = ref.trim();
	if (!trimmed) return false;
	return SECRET_LIKE_REF_REGEX.test(trimmed);
}

/** Validate a logical credentialRef name before storing, blocking raw API keys as names. */
export function validateCredentialRef(rawRef: string): string {
	const trimmed = rawRef.trim();
	if (!trimmed) {
		throw new CredentialStoreError("凭据名称（credentialRef）不能为空。");
	}
	if (isSecretLikeRef(trimmed)) {
		throw new CredentialStoreError(
			"安全拦截（PA-SEC-08）：检测到凭据名称疑似明文 API Key，拒绝将其作为名称保存。正确用法：/credentials set pi-assistant/deepseek",
		);
	}
	if (!VALID_CREDENTIAL_REF_REGEX.test(trimmed)) {
		throw new CredentialStoreError(
			`非法凭据名称 "${trimmed}"：仅允许字母、数字、点、下划线、短横线与斜杠（最长 64 字符），例如 pi-assistant/deepseek。`,
		);
	}
	return trimmed;
}

/** Mask any corrupted credentialRef that looks like a plaintext secret so list() never echoes a key. */
export function maskSecretLikeRef(ref: string): string {
	if (isSecretLikeRef(ref)) {
		return "[REDACTED_SECRET_REF]";
	}
	return ref;
}

/** Resolve default `%APPDATA%\pi-assistant\credentials.dat` outside workspace and outside Git. */
export function getDefaultCredentialsFilePath(env: NodeJS.ProcessEnv = process.env): string {
	if (process.platform === "win32") {
		const appData = env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
		return join(appData, "pi-assistant", "credentials.dat");
	}
	const configHome = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
	return join(configHome, "pi-assistant", "credentials.dat");
}

/** Resolve pi's native auth.json path (~/.pi/agent/auth.json) so `/doctor` can detect plaintext leftovers. */
export function getPiAuthJsonPath(env: NodeJS.ProcessEnv = process.env): string {
	const customDir = env.PI_CODING_AGENT_DIR?.trim();
	if (customDir) {
		return join(customDir, "auth.json");
	}
	return join(homedir(), ".pi", "agent", "auth.json");
}

/** Read an api_key credential for a given provider from pi's native auth.json (used for migration detection in /doctor). */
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

/**
 * Create the Windows DPAPI (`CurrentUser` scope) cipher using `[System.Security.Cryptography.ProtectedData]::Protect/Unprotect`:
 * - Forced `-NoProfile -NonInteractive`
 * - Plaintext & ciphertext transmitted EXCLUSIVELY over `stdin` / `stdout` in Base64 UTF-8 (zero CLI args, zero env vars, immune to GBK codepages).
 */
export function createWindowsDpapiCipher(): CredentialCipher {
	const psBin = "powershell.exe";
	return {
		encrypt(plaintext: string): string {
			if (process.platform !== "win32") {
				throw new CredentialStoreError(
					"当前非 Windows 环境，无法调用 Windows DPAPI；测试环境请注入自定义 cipher。",
				);
			}
			const inputBase64 = Buffer.from(plaintext, "utf8").toString("base64");
			const script = [
				"$ErrorActionPreference = 'Stop'",
				"Add-Type -AssemblyName System.Security",
				"$inB64 = [Console]::In.ReadToEnd().Trim()",
				"$plainBytes = [System.Convert]::FromBase64String($inB64)",
				"$cipherBytes = [System.Security.Cryptography.ProtectedData]::Protect($plainBytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
				"[Console]::Out.Write([System.Convert]::ToBase64String($cipherBytes))",
			].join("; ");
			try {
				const out = execFileSync(psBin, ["-NoProfile", "-NonInteractive", "-Command", script], {
					input: inputBase64,
					encoding: "utf8",
					timeout: 15_000,
					env: stripCredentialsFromEnv(process.env),
					stdio: ["pipe", "pipe", "pipe"],
				}).trim();
				if (!out) {
					throw new CredentialStoreError("DPAPI 加密返回空密文。");
				}
				return out;
			} catch (error) {
				if (error instanceof CredentialStoreError) throw error;
				throw new CredentialStoreError(
					`DPAPI 批量加密失败：${error instanceof Error ? error.message : String(error)}`,
					undefined,
					error,
				);
			}
		},
		decrypt(ciphertext: string): string {
			if (process.platform !== "win32") {
				throw new CredentialStoreError(
					"当前非 Windows 环境，无法调用 Windows DPAPI；测试环境请注入自定义 cipher。",
				);
			}
			const trimmedCipher = ciphertext.trim();
			if (trimmedCipher.startsWith("{")) {
				throw new CredentialStoreError(
					"检测到旧版 JSON 格式的 credentials.dat，与当前单块 DPAPI Base64 格式不兼容。请执行 /credentials set <名称> 自动备份旧文件并重新录入。",
				);
			}
			const script = [
				"$ErrorActionPreference = 'Stop'",
				"Add-Type -AssemblyName System.Security",
				"$inB64 = [Console]::In.ReadToEnd().Trim()",
				"$cipherBytes = [System.Convert]::FromBase64String($inB64)",
				"$plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect($cipherBytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
				"[Console]::Out.Write([System.Convert]::ToBase64String($plainBytes))",
			].join("; ");
			try {
				const outB64 = execFileSync(psBin, ["-NoProfile", "-NonInteractive", "-Command", script], {
					input: trimmedCipher,
					encoding: "utf8",
					timeout: 15_000,
					env: stripCredentialsFromEnv(process.env),
					stdio: ["pipe", "pipe", "pipe"],
				}).trim();
				return Buffer.from(outB64, "base64").toString("utf8");
			} catch (error) {
				throw new CredentialStoreError(
					`DPAPI 凭证批量解密失败（可能因重装系统、更换 Windows 账户或密文损坏导致）：${error instanceof Error ? error.message : String(error)}。请先备份旧 credentials.dat，再通过 /setup 或 /credentials set 重新录入。`,
					undefined,
					error,
				);
			}
		},
	};
}

/**
 * Strip all known cloud provider API keys, tokens, and custom credential environment variables
 * before spawning any subprocess (Docker sandbox, Sidecar, user hooks, Git Bash, Python) (PA-SEC-08).
 */
export function stripCredentialsFromEnv(
	env: NodeJS.ProcessEnv = process.env,
	extraSensitiveNames: readonly string[] = [],
): Record<string, string> {
	const extraSet = new Set(extraSensitiveNames.map((n) => n.toUpperCase()));
	const sanitized: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		const upper = key.toUpperCase();
		if (BUILTIN_BLACKLIST_UPPER.has(upper) || SECRET_ENV_SUFFIX_REGEX.test(key) || extraSet.has(upper)) {
			continue;
		}
		sanitized[key] = value;
	}
	return sanitized;
}

/**
 * Single-blob DPAPI-encrypted credential store (`%APPDATA%\pi-assistant\credentials.dat`):
 * - All credentials merged into ONE JSON map -> 1 single PowerShell decrypt invocation at startup!
 * - Concurrent writes serialized via `proper-lockfile`.
 * - Other running instances check `mtime` before auth lookup and auto-refresh via single batch decrypt.
 */
export class CredentialStore {
	private readonly filePath: string;
	private readonly cipher: CredentialCipher;
	private readonly memoryCache = new Map<string, string>();
	private readonly updatedAtMap = new Map<string, string>();
	private lastLoadedMtimeMs = -1;
	private lastDecryptError: CredentialStoreError | null = null;
	private unlocked = false;

	constructor(options: { filePath?: string; cipher?: CredentialCipher } = {}) {
		this.filePath = options.filePath ?? getDefaultCredentialsFilePath();
		this.cipher = options.cipher ?? createWindowsDpapiCipher();
	}

	getFilePath(): string {
		return this.filePath;
	}

	/**
	 * Single-call batch decryption into main-process memory.
	 * If `strict === true`, throws `CredentialStoreError` (`CREDENTIAL_ERROR`) immediately on corrupt ciphertext.
	 */
	unlockAll(strict = false): { loaded: string[]; failed: Array<{ ref: string; error: string }> } {
		this.memoryCache.clear();
		this.updatedAtMap.clear();
		this.lastDecryptError = null;

		if (!existsSync(this.filePath)) {
			this.lastLoadedMtimeMs = -1;
			this.unlocked = true;
			return { loaded: [], failed: [] };
		}

		let rawContent: string;
		let mtimeMs = -1;
		try {
			mtimeMs = statSync(this.filePath).mtimeMs;
			rawContent = readFileSync(this.filePath, "utf8").trim();
		} catch (error) {
			const err = new CredentialStoreError(
				`读取凭证文件失败（${this.filePath}）：${String(error)}`,
				undefined,
				error,
			);
			this.lastDecryptError = err;
			if (strict) throw err;
			return { loaded: [], failed: [{ ref: "<credentials.dat>", error: err.message }] };
		}

		if (rawContent.length === 0) {
			this.lastLoadedMtimeMs = mtimeMs;
			this.unlocked = true;
			return { loaded: [], failed: [] };
		}

		try {
			const payload = this.decryptPayloadText(rawContent);
			const loaded: string[] = [];
			for (const [ref, secret] of Object.entries(payload.credentials)) {
				this.memoryCache.set(ref, secret);
				this.updatedAtMap.set(ref, payload.updatedAt);
				loaded.push(ref);
			}
			this.lastLoadedMtimeMs = mtimeMs;
			this.unlocked = true;
			return { loaded, failed: [] };
		} catch (error) {
			const credErr =
				error instanceof CredentialStoreError
					? error
					: new CredentialStoreError(
							`解密 ${this.filePath} 失败：${error instanceof Error ? error.message : String(error)}。请备份旧密文后经 /setup 或 /credentials set 重新录入。`,
							undefined,
							error,
						);
			this.lastDecryptError = credErr;
			this.unlocked = true;
			if (strict) {
				throw credErr;
			}
			return { loaded: [], failed: [{ ref: "<batch>", error: credErr.message }] };
		}
	}

	/** Refresh cache automatically if another instance modified `credentials.dat` (`mtime` changed). */
	private ensureFreshCache(strict = false): void {
		if (!this.unlocked) {
			this.unlockAll(strict);
			return;
		}
		if (!existsSync(this.filePath)) {
			if (this.lastLoadedMtimeMs !== -1) {
				this.memoryCache.clear();
				this.updatedAtMap.clear();
				this.lastLoadedMtimeMs = -1;
			}
			return;
		}
		try {
			const currentMtime = statSync(this.filePath).mtimeMs;
			if (currentMtime !== this.lastLoadedMtimeMs) {
				this.unlockAll(strict);
			}
		} catch {
			// Keep existing in-memory cache on transient stat error
		}
	}

	/** Encrypt and store a credential under `ref` with `proper-lockfile` serialization (Hot-Reload immediate). */
	set(ref: string, plaintextSecret: string): CredentialMetadata {
		const normalizedRef = validateCredentialRef(ref);
		const secret = plaintextSecret.trim();
		if (!secret) {
			throw new CredentialStoreError("凭据值不能为空。", normalizedRef);
		}

		const updatedAt = new Date().toISOString();
		mkdirSync(dirname(this.filePath), { recursive: true });
		let backedUpCorruptFile: string | undefined;

		withProperFileLockSync(this.filePath, () => {
			let current: DecryptedCredentialMapPayload;
			try {
				current = this.readDecryptedPayloadOrEmpty();
			} catch (error) {
				if (!(error instanceof CredentialStoreError) || !existsSync(this.filePath)) {
					throw error;
				}
				const stamp = updatedAt.replace(/[:.]/g, "-");
				const backupPath = `${this.filePath}.bak-${stamp}`;
				copyFileSync(this.filePath, backupPath);
				backedUpCorruptFile = backupPath;
				current = { version: 1, updatedAt, credentials: {} };
			}
			current.credentials[normalizedRef] = secret;
			current.updatedAt = updatedAt;
			const cipherBlob = this.cipher.encrypt(JSON.stringify(current));
			writeFileSync(this.filePath, cipherBlob, "utf8");
			this.memoryCache.clear();
			this.updatedAtMap.clear();
			for (const [k, v] of Object.entries(current.credentials)) {
				this.memoryCache.set(k, v);
				this.updatedAtMap.set(k, updatedAt);
			}
			this.lastLoadedMtimeMs = existsSync(this.filePath) ? statSync(this.filePath).mtimeMs : -1;
			this.lastDecryptError = null;
			this.unlocked = true;
		});

		return {
			ref: normalizedRef,
			updatedAt,
			...(backedUpCorruptFile ? { backedUpCorruptFile } : {}),
		};
	}

	/** Read a cached secret from main-process memory, auto-refreshing if `mtime` changed on disk. */
	get(ref: string): string | undefined {
		this.ensureFreshCache(false);
		return this.memoryCache.get(ref);
	}

	/** Strictly read a cached secret, throwing `CREDENTIAL_ERROR` if decryption failed. */
	getStrict(ref: string): string | undefined {
		this.ensureFreshCache(true);
		if (this.lastDecryptError) {
			throw this.lastDecryptError;
		}
		return this.memoryCache.get(ref);
	}

	/** Resolve a credential with source attribution: DPAPI store -> optional fallback env -> optional pi auth.json. */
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

	resolve(
		credentialRefOrOptions?:
			| string
			| {
					credentialRef?: string;
					fallbackEnvVar?: string;
					provider?: string;
					env?: NodeJS.ProcessEnv;
					authJsonPath?: string;
			  },
		fallbackEnvVar?: string,
		env: NodeJS.ProcessEnv = process.env,
		provider?: string,
		authJsonPath?: string,
	): string | undefined {
		if (typeof credentialRefOrOptions === "object" && credentialRefOrOptions !== null) {
			return this.resolveWithSource(credentialRefOrOptions)?.value;
		}
		return this.resolveWithSource({
			credentialRef: credentialRefOrOptions,
			fallbackEnvVar,
			provider,
			env,
			authJsonPath,
		})?.value;
	}

	/** Build dynamic `pi` `ModelRuntimeAuthOverrides`-compatible API key resolver (never writes plaintext auth.json). */
	createProviderApiKeyResolver(
		providerToCredentialRef: Readonly<Record<string, string>>,
	): (provider: string) => string | undefined {
		return (provider: string) => {
			const ref = providerToCredentialRef[provider];
			if (!ref) return undefined;
			return this.get(ref);
		};
	}

	/** List stored credential refs and timestamps (NEVER echoes secret values). */
	list(): CredentialMetadata[] {
		this.ensureFreshCache(false);
		const items: CredentialMetadata[] = [];
		for (const ref of this.memoryCache.keys()) {
			items.push({
				ref: maskSecretLikeRef(ref),
				updatedAt: this.updatedAtMap.get(ref) ?? "",
			});
		}
		return items.sort((a, b) => a.ref.localeCompare(b.ref));
	}

	/** Prune any accidentally stored refs whose key name looks like a plaintext API key. */
	pruneSecretLikeRefs(): number {
		if (!existsSync(this.filePath)) return 0;
		let removed = 0;
		withProperFileLockSync(this.filePath, () => {
			const current = this.readDecryptedPayloadOrEmpty();
			for (const ref of Object.keys(current.credentials)) {
				if (isSecretLikeRef(ref)) {
					delete current.credentials[ref];
					this.memoryCache.delete(ref);
					this.updatedAtMap.delete(ref);
					removed += 1;
				}
			}
			if (removed > 0) {
				current.updatedAt = new Date().toISOString();
				writeFileSync(this.filePath, this.cipher.encrypt(JSON.stringify(current)), "utf8");
				this.lastLoadedMtimeMs = statSync(this.filePath).mtimeMs;
			}
		});
		return removed;
	}

	has(ref: string): boolean {
		this.ensureFreshCache(false);
		return this.memoryCache.has(ref);
	}

	/** Remove a credential under `proper-lockfile` serialization. */
	remove(ref: string): boolean {
		if (!existsSync(this.filePath)) return false;
		let deleted = false;
		withProperFileLockSync(this.filePath, () => {
			const current = this.readDecryptedPayloadOrEmpty();
			if (!Object.hasOwn(current.credentials, ref)) {
				return;
			}
			delete current.credentials[ref];
			current.updatedAt = new Date().toISOString();
			writeFileSync(this.filePath, this.cipher.encrypt(JSON.stringify(current)), "utf8");
			this.memoryCache.delete(ref);
			this.updatedAtMap.delete(ref);
			this.lastLoadedMtimeMs = statSync(this.filePath).mtimeMs;
			deleted = true;
		});
		return deleted;
	}

	/** Verify batch decryption health of `credentials.dat` (used by `/doctor`). */
	verifyHealth(): {
		ok: boolean;
		total: number;
		healthyRefs: string[];
		failedRefs: Array<{ ref: string; error: string }>;
	} {
		const res = this.unlockAll(false);
		return {
			ok: res.failed.length === 0,
			total: res.loaded.length + res.failed.length,
			healthyRefs: res.loaded,
			failedRefs: res.failed,
		};
	}

	private readDecryptedPayloadOrEmpty(): DecryptedCredentialMapPayload {
		if (!existsSync(this.filePath)) {
			return { version: 1, updatedAt: new Date().toISOString(), credentials: {} };
		}
		const raw = readFileSync(this.filePath, "utf8").trim();
		if (!raw) {
			return { version: 1, updatedAt: new Date().toISOString(), credentials: {} };
		}
		return this.decryptPayloadText(raw);
	}

	private decryptPayloadText(rawContent: string): DecryptedCredentialMapPayload {
		const decryptedJson = this.cipher.decrypt(rawContent);
		let parsed: unknown;
		try {
			parsed = JSON.parse(decryptedJson);
		} catch (error) {
			throw new CredentialStoreError(
				"解密后的凭证内容不是合法的 JSON 结构，可能密文已损坏。请备份旧 credentials.dat 后重新录入。",
				undefined,
				error,
			);
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new CredentialStoreError("凭证 JSON 顶层结构非法。");
		}
		const rec = parsed as { updatedAt?: unknown; credentials?: unknown };
		const creds: Record<string, string> = {};
		if (typeof rec.credentials === "object" && rec.credentials !== null && !Array.isArray(rec.credentials)) {
			for (const [k, v] of Object.entries(rec.credentials)) {
				if (typeof v === "string") {
					creds[k] = v;
				}
			}
		}
		return {
			version: 1,
			updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
			credentials: creds,
		};
	}
}
