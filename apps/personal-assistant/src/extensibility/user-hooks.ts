// Controlled local user hooks (before_tool / after_tool) with SHA-256 integrity pinning,
// stripped-credential execution env, and one-way narrowing (hooks can only warn/block, never relax M4 security) (PA-CTX-06).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { UserHookConfigEntry } from "../config.ts";
import type { AssistantRuntime } from "../extension.ts";
import { stripCredentialsFromEnv } from "../secrets/credential-store.ts";

export interface UserHookExecutionPayload {
	event: "before_tool" | "after_tool";
	toolName: string;
	input: Record<string, unknown>;
	isError?: boolean;
	outputText?: string;
	cwd: string;
}

export interface UserHookExecutionResult {
	/** Hooks may ONLY add blocking/error outcomes; allow=true never overrides earlier M4 security blocks. */
	block?: boolean;
	reason?: string;
	appendError?: string;
}

export type UserHookScriptExecutor = (
	hook: UserHookConfigEntry,
	payload: UserHookExecutionPayload,
	sanitizedEnv: Record<string, string>,
) => UserHookExecutionResult;

export interface UserHookIntegrityStatus {
	id: string;
	valid: boolean;
	actualSha256?: string;
	reason?: string;
}

/** Compute SHA-256 hex digest of a local hook script file. */
export function computeHookScriptSha256(scriptPath: string): string {
	return createHash("sha256").update(readFileSync(scriptPath)).digest("hex").toLowerCase();
}

/** Verify a user hook's registered SHA-256 hash before allowing it to run; hash drift disables the hook. */
export function verifyUserHookIntegrity(hook: UserHookConfigEntry): UserHookIntegrityStatus {
	if (hook.enabled === false) {
		return { id: hook.id, valid: false, reason: `用户钩子 "${hook.id}" 已在配置中禁用。` };
	}
	const scriptPath = hook.scriptPath ?? hook.command ?? "";
	if (!scriptPath || !existsSync(scriptPath)) {
		return { id: hook.id, valid: false, reason: `用户钩子 "${hook.id}" 脚本不存在：${scriptPath}` };
	}
	const actualSha256 = computeHookScriptSha256(scriptPath);
	if (hook.sha256 && actualSha256 !== hook.sha256.toLowerCase()) {
		return {
			id: hook.id,
			valid: false,
			actualSha256,
			reason: `用户钩子 "${hook.id}" 脚本哈希已变化（期望 ${hook.sha256.slice(0, 12)}，实际 ${actualSha256.slice(0, 12)}），已自动停用，需人工复核并更新哈希。`,
		};
	}
	return { id: hook.id, valid: true, actualSha256 };
}

/** Default local script executor for user hooks using credential-stripped environment. */
export function defaultUserHookExecutor(
	hook: UserHookConfigEntry,
	payload: UserHookExecutionPayload,
	sanitizedEnv: Record<string, string>,
): UserHookExecutionResult {
	const scriptPath = hook.scriptPath ?? hook.command ?? "";
	const isPy = scriptPath.toLowerCase().endsWith(".py");
	const bin = isPy ? (process.platform === "win32" ? "python" : "python3") : process.execPath;
	try {
		const stdout = execFileSync(bin, [scriptPath, ...(hook.args ?? [])], {
			input: JSON.stringify(payload),
			encoding: "utf8",
			timeout: 15_000,
			env: sanitizedEnv,
			stdio: ["pipe", "pipe", "pipe"],
		}).trim();
		if (!stdout) return {};
		try {
			const parsed = JSON.parse(stdout) as Partial<UserHookExecutionResult>;
			return {
				block: parsed.block === true,
				reason: typeof parsed.reason === "string" ? parsed.reason : undefined,
				appendError: typeof parsed.appendError === "string" ? parsed.appendError : undefined,
			};
		} catch {
			return {};
		}
	} catch (error) {
		const err = error as { stderr?: string; message?: string };
		const msg = (err.stderr ?? err.message ?? "hook failed").trim();
		return {
			block: payload.event === "before_tool",
			reason: `用户钩子 "${hook.id}" 拒绝/报错：${msg}`,
			appendError: `用户钩子 "${hook.id}" 检查失败：${msg}`,
		};
	}
}

/** Controlled user-hook runner enforcing hash pinning and one-way narrowing semantics. */
export class UserHookRunner {
	private readonly hooks: UserHookConfigEntry[];
	private readonly executor: UserHookScriptExecutor;
	private readonly disabledHooks = new Map<string, string>();

	constructor(hooks: readonly UserHookConfigEntry[], executor: UserHookScriptExecutor = defaultUserHookExecutor) {
		this.hooks = [...hooks];
		this.executor = executor;
	}

	/** Check whether a hook has been auto-disabled due to hash drift. */
	getDisabledReasons(): ReadonlyMap<string, string> {
		return this.disabledHooks;
	}

	/** Run matching before_tool hooks; can ONLY return block=true (never relaxes prior M4 security blocks). */
	runBeforeTool(
		toolName: string,
		input: Record<string, unknown>,
		cwd: string,
		priorSecurityBlock?: { block: true; reason: string },
	): { block: true; reason: string } | undefined {
		// One-way narrowing invariant: if M4 security already blocked the call, hooks CANNOT relax it!
		if (priorSecurityBlock?.block) {
			return priorSecurityBlock;
		}

		const sanitizedEnv = stripCredentialsFromEnv(process.env);
		for (const hook of this.hooks) {
			if (hook.event !== "before_tool" && hook.event !== "pre_tool_call") continue;
			if (hook.tools && hook.tools.length > 0 && !hook.tools.includes(toolName)) continue;

			const integrity = verifyUserHookIntegrity(hook);
			if (!integrity.valid) {
				if (integrity.reason) this.disabledHooks.set(hook.id, integrity.reason);
				continue;
			}

			const res = this.executor(hook, { event: "before_tool", toolName, input, cwd }, sanitizedEnv);
			if (res.block) {
				return {
					block: true,
					reason: res.reason ?? `用户钩子 "${hook.id}" 拦截了工具 "${toolName}" 的执行。`,
				};
			}
		}
		return undefined;
	}

	/** Run matching after_tool hooks; can ONLY append diagnostic errors (never clears existing errors). */
	runAfterTool(
		toolName: string,
		input: Record<string, unknown>,
		outputText: string,
		isError: boolean,
		cwd: string,
	): string[] {
		const appendedErrors: string[] = [];
		const sanitizedEnv = stripCredentialsFromEnv(process.env);

		for (const hook of this.hooks) {
			if (hook.event !== "after_tool" && hook.event !== "post_write") continue;
			if (hook.tools && hook.tools.length > 0 && !hook.tools.includes(toolName)) continue;

			const integrity = verifyUserHookIntegrity(hook);
			if (!integrity.valid) {
				if (integrity.reason) this.disabledHooks.set(hook.id, integrity.reason);
				continue;
			}

			const res = this.executor(
				hook,
				{ event: "after_tool", toolName, input, isError, outputText, cwd },
				sanitizedEnv,
			);
			const errMsg = res.appendError ?? (res.block ? res.reason : undefined);
			if (errMsg) {
				appendedErrors.push(`[user_hook:${hook.id}] ${errMsg}`);
			}
		}

		return appendedErrors;
	}
}

/** Attach controlled user hooks onto pi's tool_call and tool_result events (mounted AFTER M4 security guards). */
export function attachUserHooksModule(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	executor?: UserHookScriptExecutor,
): UserHookRunner {
	const runner = new UserHookRunner(runtime.config.userHooks, executor);

	pi.on("tool_call", (event, ctx) => {
		return runner.runBeforeTool(event.toolName, event.input as Record<string, unknown>, ctx.cwd);
	});

	pi.on("tool_result", (event, ctx) => {
		const outputText = event.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text)
			.join("\n");
		const errors = runner.runAfterTool(event.toolName, event.input, outputText, event.isError, ctx.cwd);
		if (errors.length === 0) return undefined;
		return {
			content: [
				...event.content,
				{ type: "text", text: `\n<user_hook_errors>\n${errors.join("\n")}\n</user_hook_errors>` },
			],
			isError: true,
		};
	});

	return runner;
}
