// Whitelisted Windows host-side operations (PA-SEC-09):
// host_git (scoped to knowledge/ & authorized task dirs, blocking force push / remote tampering),
// open_with_default_app, clipboard_read (secret-redacted), and clipboard_write.
// All child processes strip credentials from env via stripCredentialsFromEnv.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AssistantRuntime } from "../extension.ts";
import { redactSecretsInText } from "../memory/secret-guard.ts";
import { stripCredentialsFromEnv } from "../secrets/credential-store.ts";
import { classifyPath, createPathBoundaryPolicy, type PathBoundaryPolicy } from "../security/path-guard.ts";

export interface HostCommandExecutionResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export type HostCommandRunner = (
	binary: string,
	args: readonly string[],
	options: { cwd?: string; env: Record<string, string>; input?: string },
) => HostCommandExecutionResult;

export interface HostOpsOptions {
	runner?: HostCommandRunner;
	env?: NodeJS.ProcessEnv;
	authorizedTaskDirs?: readonly string[];
	policy?: PathBoundaryPolicy;
}

const READONLY_GIT_SUBCOMMANDS = new Set(["status", "log", "diff", "show", "branch", "rev-parse", "tag", "ls-files"]);
const ALLOWED_MUTATING_GIT_SUBCOMMANDS = new Set([
	"add",
	"commit",
	"checkout",
	"switch",
	"merge",
	"pull",
	"push",
	"restore",
]);

const HostGitParams = Type.Object({
	repo_path: Type.String({ description: "受控 Git 仓库目录（仅限 knowledge/ 或已授权任务目录）" }),
	args: Type.Array(Type.String(), { description: "Git 参数数组，例如 ['status', '--short']" }),
});

const OpenDefaultAppParams = Type.Object({
	file_path: Type.String({ description: "要使用系统默认程序打开的工作区交付物路径" }),
});

const ClipboardReadParams = Type.Object({});

const ClipboardWriteParams = Type.Object({
	text: Type.String({ description: "要写入系统剪贴板的纯文本内容" }),
});

/** Validate git arguments against PA-SEC-09 hard security boundaries (blocks force push & remote tampering). */
export function validateHostGitArgs(
	args: readonly string[],
): { ok: true; risk: "readonly" | "reversible_write" } | { ok: false; reason: string } {
	if (args.length === 0) {
		return { ok: false, reason: "host_git 缺少子命令参数。" };
	}

	const joined = args.join(" ");
	// Block global/system config overrides or -c hooks/sshCommand injection
	if (args.some((a) => a === "-c" || a.startsWith("--config") || a === "--global" || a === "--system")) {
		return {
			ok: false,
			reason: "宿主机安全拦截 (PA-SEC-09)：禁止通过 host_git 修改全局/系统 Git 配置或注入 -c 参数。",
		};
	}

	const sub = args[0].toLowerCase();
	if (sub === "remote") {
		const action = (args[1] ?? "").toLowerCase();
		if (action === "set-url" || action === "add" || action === "remove" || action === "rm" || action === "rename") {
			return {
				ok: false,
				reason: `宿主机安全拦截 (PA-SEC-09)：禁止通过 host_git 修改远程仓库地址（git remote ${action}）。`,
			};
		}
		return { ok: true, risk: "readonly" };
	}

	if (sub === "push") {
		if (args.some((a) => a === "--force" || a === "-f" || a.startsWith("--force-with-lease") || a.startsWith("+"))) {
			return {
				ok: false,
				reason: "宿主机安全拦截 (PA-SEC-09)：严禁执行强制推送（git push --force / -f）。",
			};
		}
		return { ok: true, risk: "reversible_write" };
	}

	if (sub === "reset" && /\b--hard\b/.test(joined)) {
		return { ok: false, reason: "宿主机安全拦截 (PA-SEC-09)：禁止执行破坏性 git reset --hard。" };
	}

	if (sub === "clean" && /-[a-z]*f/i.test(joined)) {
		return { ok: false, reason: "宿主机安全拦截 (PA-SEC-09)：禁止执行破坏性 git clean -f。" };
	}

	if (READONLY_GIT_SUBCOMMANDS.has(sub)) {
		return { ok: true, risk: "readonly" };
	}

	if (ALLOWED_MUTATING_GIT_SUBCOMMANDS.has(sub)) {
		return { ok: true, risk: "reversible_write" };
	}

	return {
		ok: false,
		reason: `宿主机安全拦截 (PA-SEC-09)：git 子命令 "${sub}" 不在 host_git 白名单内。`,
	};
}

/** Execute a whitelisted host git operation inside knowledge/ or an authorized task directory. */
export function executeHostGit(
	input: { repoPath: string; args: readonly string[] },
	cwd: string,
	policy: PathBoundaryPolicy,
	options: HostOpsOptions = {},
): { ok: true; output: string; risk: "readonly" | "reversible_write" } | { ok: false; message: string } {
	const argCheck = validateHostGitArgs(input.args);
	if (!argCheck.ok) {
		return { ok: false, message: argCheck.reason };
	}

	const zone = classifyPath(input.repoPath, cwd, policy);
	if (zone.kind !== "controlled_rw" || (zone.scope !== "knowledge" && zone.scope !== "task_dir")) {
		return {
			ok: false,
			message: `宿主机安全拦截 (PA-SEC-09)：host_git 仅允许操作 knowledge/ 或已授权任务目录，拒绝路径 "${input.repoPath}"。`,
		};
	}

	const runner = options.runner ?? defaultHostRunner;
	const cleanEnv = stripCredentialsFromEnv(options.env ?? process.env);
	const res = runner("git", input.args, { cwd: zone.resolvedPath, env: cleanEnv });
	if (res.exitCode !== 0) {
		return {
			ok: false,
			message: `git ${input.args.join(" ")} 执行失败 (exit ${res.exitCode})：${res.stderr.trim() || res.stdout.trim()}`,
		};
	}
	return { ok: true, output: res.stdout.trim() || "(无输出)", risk: argCheck.risk };
}

/** Open an authorized deliverable file with the Windows default application. */
export function executeOpenWithDefaultApp(
	filePath: string,
	cwd: string,
	policy: PathBoundaryPolicy,
	options: HostOpsOptions = {},
): { ok: true; message: string } | { ok: false; message: string } {
	const zone = classifyPath(filePath, cwd, policy);
	if (zone.kind === "unauthorized") {
		return {
			ok: false,
			message: `宿主机安全拦截 (PA-SEC-09)：禁止使用系统默认程序打开未授权路径 "${filePath}"。`,
		};
	}
	if (!options.runner && !existsSync(zone.resolvedPath)) {
		return { ok: false, message: `找不到目标文件：${zone.resolvedPath}` };
	}

	const runner = options.runner ?? defaultHostRunner;
	const cleanEnv = stripCredentialsFromEnv(options.env ?? process.env);
	const res =
		process.platform === "win32"
			? runner("cmd.exe", ["/c", "start", "", zone.resolvedPath], { env: cleanEnv })
			: runner("xdg-open", [zone.resolvedPath], { env: cleanEnv });
	if (res.exitCode !== 0) {
		return { ok: false, message: `打开文件失败：${res.stderr.trim() || `exit ${res.exitCode}`}` };
	}
	return { ok: true, message: `已调用系统默认程序打开：${zone.resolvedPath}` };
}

/** Read system clipboard text and redact any accidental credentials via secret-guard before returning. */
export function executeClipboardRead(
	options: HostOpsOptions = {},
): { ok: true; text: string; redactedCount: number } | { ok: false; message: string } {
	const runner = options.runner ?? defaultHostRunner;
	const cleanEnv = stripCredentialsFromEnv(options.env ?? process.env);
	const res = runner("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard -Raw"], {
		env: cleanEnv,
	});
	if (res.exitCode !== 0) {
		return { ok: false, message: `读取剪贴板失败：${res.stderr.trim() || `exit ${res.exitCode}`}` };
	}
	const redacted = redactSecretsInText(res.stdout);
	return { ok: true, text: redacted.text, redactedCount: redacted.redactedCount };
}

/** Write plain text to the system clipboard (credentials stripped from subprocess environment). */
export function executeClipboardWrite(
	text: string,
	options: HostOpsOptions = {},
): { ok: true; length: number } | { ok: false; message: string } {
	const runner = options.runner ?? defaultHostRunner;
	const cleanEnv = stripCredentialsFromEnv(options.env ?? process.env);
	const res = runner(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-Command", "[Console]::In.ReadToEnd() | Set-Clipboard"],
		{ env: cleanEnv, input: text },
	);
	if (res.exitCode !== 0) {
		return { ok: false, message: `写入剪贴板失败：${res.stderr.trim() || `exit ${res.exitCode}`}` };
	}
	return { ok: true, length: text.length };
}

/** Register whitelisted host operations onto pi's ExtensionAPI. */
export function attachHostOpsTools(pi: ExtensionAPI, runtime: AssistantRuntime, options: HostOpsOptions = {}): void {
	const policy = options.policy ?? createPathBoundaryPolicy(runtime.workspace, options.authorizedTaskDirs ?? []);

	pi.registerTool({
		name: "host_git",
		label: "Host Git",
		description:
			"在宿主机 knowledge/ 或已授权任务目录执行白名单 Git 操作（严禁 push --force、修改 remote URL 或全局配置）。",
		promptSnippet: "执行受控目录内的宿主机 Git 操作（禁止 force push / 修改 remote）",
		parameters: HostGitParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const argCheck = validateHostGitArgs(params.args);
			if (!argCheck.ok) {
				return {
					content: [{ type: "text", text: argCheck.reason }],
					details: { ok: false, blocked: true, error: argCheck.reason },
				};
			}
			// Require Layer 3 HITL approval before pushing to a remote
			if (params.args[0]?.toLowerCase() === "push" && runtime.hitlStore) {
				const decision = await runtime.hitlStore.promptForApproval(ctx, {
					sessionId: ctx.sessionManager.getSessionId(),
					runId: runtime.taskRunManager?.getActiveRun()?.runId,
					tool: "host_git",
					args: { repo_path: params.repo_path, args: params.args },
					targetScope: resolve(ctx.cwd, params.repo_path),
					actionSummary: `执行宿主机 git ${params.args.join(" ")}`,
					riskLevel: "high",
					commandPreview: `git ${params.args.join(" ")}`,
				});
				if (!decision.approved) {
					const reason = decision.reason ?? "已拒绝";
					return {
						content: [{ type: "text", text: `git push 未获人工批准：${reason}` }],
						details: { ok: false, blocked: true, error: reason },
					};
				}
			}

			const res = executeHostGit({ repoPath: params.repo_path, args: params.args }, ctx.cwd, policy, options);
			if (!res.ok) {
				return {
					content: [{ type: "text", text: res.message }],
					details: { ok: false, blocked: false, error: res.message },
				};
			}
			return {
				content: [{ type: "text", text: res.output }],
				details: { ok: true, blocked: false, risk: res.risk },
			};
		},
	});

	pi.registerTool({
		name: "open_with_default_app",
		label: "Open With Default App",
		description: "使用 Windows 系统默认程序打开已授权工作区内的交付物（如 HTML 报告、PDF、Excel）。",
		promptSnippet: "调用系统默认程序打开工作区内的交付物",
		parameters: OpenDefaultAppParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const res = executeOpenWithDefaultApp(params.file_path, ctx.cwd, policy, options);
			return {
				content: [{ type: "text", text: res.message }],
				details: { ok: res.ok },
			};
		},
	});

	pi.registerTool({
		name: "clipboard_read",
		label: "Clipboard Read",
		description: "只读读取宿主机剪贴板文本内容，并在返回前自动通过 secret-guard 脱敏所有疑似凭据。",
		promptSnippet: "读取宿主机剪贴板内容（自动凭据脱敏）",
		parameters: ClipboardReadParams,
		async execute() {
			const res = executeClipboardRead(options);
			if (!res.ok) {
				const details: { ok: boolean; redactedCount: number; error?: string } = {
					ok: false,
					redactedCount: 0,
					error: res.message,
				};
				return {
					content: [{ type: "text", text: res.message }],
					details,
				};
			}
			const note = res.redactedCount > 0 ? `\n[secret-guard 已脱敏 ${res.redactedCount} 处疑似凭据]` : "";
			const details: { ok: boolean; redactedCount: number; error?: string } = {
				ok: true,
				redactedCount: res.redactedCount,
			};
			return {
				content: [{ type: "text", text: `${res.text}${note}` }],
				details,
			};
		},
	});

	pi.registerTool({
		name: "clipboard_write",
		label: "Clipboard Write",
		description: "将精炼文本结果写入宿主机系统剪贴板。",
		promptSnippet: "将文本写入宿主机系统剪贴板",
		parameters: ClipboardWriteParams,
		async execute(_toolCallId, params) {
			const res = executeClipboardWrite(params.text, options);
			if (!res.ok) {
				const details: { ok: boolean; length: number; error?: string } = {
					ok: false,
					length: 0,
					error: res.message,
				};
				return {
					content: [{ type: "text", text: res.message }],
					details,
				};
			}
			const details: { ok: boolean; length: number; error?: string } = {
				ok: true,
				length: res.length,
			};
			return {
				content: [{ type: "text", text: `已写入系统剪贴板（${res.length} 字符）。` }],
				details,
			};
		},
	});
}

function defaultHostRunner(
	binary: string,
	args: readonly string[],
	options: { cwd?: string; env: Record<string, string>; input?: string },
): HostCommandExecutionResult {
	try {
		const stdout = execFileSync(binary, [...args], {
			cwd: options.cwd,
			env: options.env,
			input: options.input,
			encoding: "utf8",
			timeout: 15_000,
			maxBuffer: 4 * 1024 * 1024,
			stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
		});
		return { stdout, stderr: "", exitCode: 0 };
	} catch (error) {
		const err = error as { status?: number; stdout?: string; stderr?: string; message?: string };
		return {
			stdout: typeof err.stdout === "string" ? err.stdout : "",
			stderr: typeof err.stderr === "string" ? err.stderr : (err.message ?? String(error)),
			exitCode: typeof err.status === "number" ? err.status : 1,
		};
	}
}
