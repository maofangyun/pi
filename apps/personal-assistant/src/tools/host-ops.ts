// Whitelisted Windows host-side operations (PA-SEC-09, Section 4.5.1):
// - 1A `fs_manage(action: "move" | "delete", path, newPath?)` (cwd-scoped, state/backups/ reversible snapshot)
// - 1A `host_git` (explicit subcommand whitelist, unconditional repo-exec neutralization, configured-remote-only network)
// - 1A `open_with_default_app` (extension allowlist, zero-shell launch, dynamic Layer 3 escalation)
// - 1B `clipboard(action: "read" | "write", text?)` (merged tool, copyToClipboard, tainted write escalation & read taint).

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { copyToClipboard, type ExtensionAPI, truncateTail } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ExternalEditUndoStore } from "../commands/undo-edit.ts";
import { LARGE_FILE_BACKUP_AND_HASH_LIMIT_BYTES } from "../context/file-state-tracker.ts";
import type { AssistantRuntime } from "../extension.ts";
import {
	evaluateWriteBoundary,
	isAutoExecConfigPath,
	isHighRiskCwd,
	isSubpathOrEqual,
	normalizeWindowsPath,
} from "../runtime/path-utils.ts";
import { stripCredentialsFromEnv } from "../secrets/credential-store.ts";
import type { EgressGuard } from "../security/egress-guard.ts";
import { classifyPath, createPathBoundaryPolicy, type PathBoundaryPolicy } from "../security/path-guard.ts";
import {
	computeFilePreStateSha256,
	executeWithToctouFileCheck,
	type HitlAuditStore,
	requestHumanApproval,
	SECURITY_POLICY_VERSION,
} from "./hitl.ts";

export interface HostCommandExecutionResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export type HostCommandRunner = (
	binary: string,
	args: readonly string[],
	options: { cwd?: string; env: Record<string, string>; input?: string; shell?: false },
) => HostCommandExecutionResult;

export interface HostOpsOptions {
	runner?: HostCommandRunner;
	env?: NodeJS.ProcessEnv;
	authorizedTaskDirs?: readonly string[];
	policy?: PathBoundaryPolicy;
	undoStore?: ExternalEditUndoStore;
	hitlStore?: HitlAuditStore;
	egressGuard?: EgressGuard;
	clipboardWriteFn?: (text: string) => Promise<void>;
	clipboardReadFn?: () => Promise<string>;
	getActiveRunId?: () => string | undefined;
	isTainted?: () => boolean;
	markTainted?: (source: string, reason?: string) => void;
	isSessionGeneratedArtifact?: (normPath: string) => boolean;
	onWaitStateChange?: (state: "waiting_for_approval" | "running", reason: string) => void;
	/** Register 1B merged `clipboard` tool (defaults true so full 1B toolset is testable). */
	enableClipboard?: boolean;
}

const MAX_CLIPBOARD_WRITE_BYTES = 1024 * 1024;
const ALLOWED_OPEN_EXTENSIONS = new Set([
	".html",
	".htm",
	".pdf",
	".md",
	".txt",
	".csv",
	".tsv",
	".xlsx",
	".docx",
	".pptx",
	".png",
	".jpg",
	".jpeg",
	".webp",
	".svg",
]);

const FORBIDDEN_GIT_GLOBAL_FLAGS = new Set([
	"-c",
	"--config-env",
	"--exec-path",
	"--git-dir",
	"--work-tree",
	"--upload-pack",
	"--global",
	"--system",
]);

const KNOWLEDGE_READONLY_SUBCOMMANDS = new Set(["status", "log", "diff", "show", "rev-parse"]);
const CWD_LOCAL_READONLY_SUBCOMMANDS = new Set(["status", "log", "diff", "show", "rev-parse"]);
const CWD_LOCAL_WRITE_SUBCOMMANDS = new Set([
	"add",
	"commit",
	"switch",
	"checkout",
	"branch",
	"stash",
	"restore",
	"mv",
]);
const NETWORK_GIT_SUBCOMMANDS = new Set(["fetch", "pull", "push"]);

const FsManageParams = Type.Object({
	action: Type.Union([Type.Literal("move"), Type.Literal("delete")], {
		description: "move=移动或重命名；delete=删除（执行前备份至 state/backups/ 供 /undo-edit 撤销）",
	}),
	path: Type.String({ description: "目标文件路径（仅限非高危 cwd）" }),
	newPath: Type.Optional(Type.String({ description: "action=move 时的目标新路径" })),
});

const HostGitParams = Type.Object({
	repo_path: Type.String({ description: "受控 Git 仓库目录（knowledge/ 仅限只读；非高危 cwd 按三档管控）" }),
	args: Type.Array(Type.String(), { description: "Git 子命令与参数数组，例如 ['status', '--short']" }),
});

const OpenDefaultAppParams = Type.Object({
	file_path: Type.String({ description: "已存在的本地受控可读区白名单交付物路径" }),
});

const ClipboardParams = Type.Object({
	action: Type.Union([Type.Literal("read"), Type.Literal("write")], {
		description:
			"read=读取系统剪贴板（必审并置 tainted）；write=写入纯文本（<=1MB；tainted 态升层 3 防 Pastejacking）",
	}),
	text: Type.Optional(Type.String({ description: "action=write 时要写入的纯文本内容" })),
});

export type HostGitArgValidation =
	| {
			ok: true;
			tier: "local_readonly" | "local_write" | "network";
			risk: "readonly" | "reversible_write";
			subcommand: string;
			remoteName?: string;
	  }
	| { ok: false; reason: string };

/** Build unconditional Git execution-neutralization flags prepended BEFORE every subcommand (Section 4.5.1). */
export function buildNeutralizedGitArgs(subcommand: string, args: readonly string[], emptyHooksDir: string): string[] {
	const prefix = [
		"-c",
		"core.fsmonitor=false",
		"-c",
		`core.hooksPath=${emptyHooksDir}`,
		"-c",
		"core.pager=cat",
		"-c",
		"core.editor=false",
		"-c",
		"diff.external=",
		"-c",
		"core.sshCommand=",
		"-c",
		"protocol.ext.allow=never",
		"-c",
		"core.quotepath=false",
	];
	const subLow = subcommand.toLowerCase();
	const extra =
		subLow === "diff" || subLow === "show" || subLow === "log"
			? [args[0]!, "--no-ext-diff", "--no-textconv", ...args.slice(1)]
			: [...args];
	return [...prefix, ...extra];
}

/** Validate `host_git` arguments against strict 3-tier Section 4.5.1 whitelist (blocks `branch -D`, `tag -d`, `clone`, `ls-remote`, URL remotes, `-c`). */
export function validateHostGitArgs(
	args: readonly string[],
	options: { isKnowledgeRepo?: boolean } = {},
): HostGitArgValidation {
	if (args.length === 0) {
		return { ok: false, reason: "host_git 缺少子命令参数。" };
	}

	// Hard deny any global config injection flags
	for (const a of args) {
		if (
			FORBIDDEN_GIT_GLOBAL_FLAGS.has(a) ||
			a.startsWith("--config") ||
			a.startsWith("--exec-path=") ||
			a.startsWith("--git-dir=") ||
			a.startsWith("--work-tree=") ||
			a.startsWith("--upload-pack=")
		) {
			return {
				ok: false,
				reason: `宿主机安全拦截 (PA-SEC-09)：禁止注入 Git 全局参数 "${a}"。`,
			};
		}
	}

	const sub = args[0]!.toLowerCase();
	const rest = args.slice(1);

	// Hard deny dangerous subcommands unconditionally
	if (sub === "clone" || sub === "ls-remote" || sub === "config" || sub === "submodule" || sub === "filter-branch") {
		return { ok: false, reason: `宿主机安全拦截 (PA-SEC-09)：明确禁止 git ${sub}。` };
	}
	if (sub === "reset" && rest.some((a) => a === "--hard")) {
		return { ok: false, reason: "宿主机安全拦截 (PA-SEC-09)：禁止执行破坏性 git reset --hard。" };
	}
	if (sub === "clean" && rest.some((a) => /^-[a-z]*f/i.test(a) || a === "--force")) {
		return { ok: false, reason: "宿主机安全拦截 (PA-SEC-09)：禁止执行破坏性 git clean -f。" };
	}

	// Exact read-only forms of `branch --list`, `tag --list`, `remote -v`
	if (sub === "branch") {
		const isListOnly = rest.length === 0 || (rest.length === 1 && (rest[0] === "--list" || rest[0] === "-l"));
		if (isListOnly) {
			return { ok: true, tier: "local_readonly", risk: "readonly", subcommand: sub };
		}
		if (options.isKnowledgeRepo) {
			return { ok: false, reason: "knowledge/ 仓库仅允许纯本地只读 git branch --list。" };
		}
		if (rest.some((a) => a === "-D" || a === "--delete" || a === "-d")) {
			return { ok: false, reason: "宿主机安全拦截 (PA-SEC-09)：禁止通过 host_git 删除分支（branch -d/-D）。" };
		}
		return { ok: true, tier: "local_write", risk: "reversible_write", subcommand: sub };
	}

	if (sub === "tag") {
		const isListOnly = rest.length === 0 || (rest.length === 1 && (rest[0] === "--list" || rest[0] === "-l"));
		if (!options.isKnowledgeRepo && isListOnly) {
			return { ok: true, tier: "local_readonly", risk: "readonly", subcommand: sub };
		}
		return { ok: false, reason: "host_git 仅允许只读 git tag --list，禁止创建/删除 tag。" };
	}

	if (sub === "remote") {
		if (
			!options.isKnowledgeRepo &&
			(rest.length === 0 || (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose")))
		) {
			return { ok: true, tier: "local_readonly", risk: "readonly", subcommand: sub };
		}
		return { ok: false, reason: "宿主机安全拦截 (PA-SEC-09)：仅允许只读 git remote -v，禁止改写 remote 配置。" };
	}

	if (sub === "rm") {
		if (!options.isKnowledgeRepo && rest.includes("--cached")) {
			return { ok: true, tier: "local_write", risk: "reversible_write", subcommand: sub };
		}
		return { ok: false, reason: "host_git 仅允许 git rm --cached，工作区文件删除请使用 fs_manage。" };
	}

	if (KNOWLEDGE_READONLY_SUBCOMMANDS.has(sub) || CWD_LOCAL_READONLY_SUBCOMMANDS.has(sub)) {
		return { ok: true, tier: "local_readonly", risk: "readonly", subcommand: sub };
	}

	// `knowledge/` allows strictly local read-only subcommands only!
	if (options.isKnowledgeRepo) {
		return {
			ok: false,
			reason: `knowledge/ 仓库通过 host_git 仅放行纯本地只读白名单（status/log/diff/show/rev-parse/branch --list），拒绝 "${sub}"。`,
		};
	}

	if (CWD_LOCAL_WRITE_SUBCOMMANDS.has(sub)) {
		return { ok: true, tier: "local_write", risk: "reversible_write", subcommand: sub };
	}

	if (NETWORK_GIT_SUBCOMMANDS.has(sub)) {
		if (
			sub === "push" &&
			rest.some(
				(a) =>
					a === "--force" ||
					a === "-f" ||
					a.startsWith("--force-with-lease") ||
					a === "--mirror" ||
					a === "--delete" ||
					a.startsWith("+"),
			)
		) {
			return {
				ok: false,
				reason: "宿主机安全拦截 (PA-SEC-09)：严禁执行强制推送、--mirror 或 --delete 推送。",
			};
		}
		// Reject arbitrary URLs / local paths / file:// targets; only configured remote names allowed!
		const positionals = rest.filter((a) => !a.startsWith("-"));
		const remoteCandidate = positionals[0] ?? "origin";
		if (
			remoteCandidate.includes("://") ||
			remoteCandidate.includes("/") ||
			remoteCandidate.includes("\\") ||
			remoteCandidate.includes(":") ||
			remoteCandidate.startsWith(".")
		) {
			return {
				ok: false,
				reason: `宿主机安全拦截 (PA-SEC-09)：git ${sub} 仅接受已配置的 remote 名（如 origin），严禁传入 URL 或路径 "${remoteCandidate}"。`,
			};
		}
		return { ok: true, tier: "network", risk: "reversible_write", subcommand: sub, remoteName: remoteCandidate };
	}

	return {
		ok: false,
		reason: `宿主机安全拦截 (PA-SEC-09)：git 子命令 "${sub}" 不在 host_git 白名单内。`,
	};
}

function resolveConfiguredGitRemoteUrl(
	repoPath: string,
	remoteName: string,
	runner: HostCommandRunner,
	env: Record<string, string>,
): { ok: true; url: string; hostname: string } | { ok: false; reason: string } {
	const res = runner("git", ["config", "--get", `remote.${remoteName}.url`], { cwd: repoPath, env, shell: false });
	const rawUrl = res.stdout.trim();
	if (res.exitCode !== 0 || !rawUrl) {
		return { ok: false, reason: `未在仓库 .git/config 中找到已配置的 remote "${remoteName}"。` };
	}
	if (
		/^file:\/\//i.test(rawUrl) ||
		/^[a-zA-Z]:[\\/]/.test(rawUrl) ||
		rawUrl.startsWith("/") ||
		rawUrl.startsWith(".")
	) {
		return { ok: false, reason: `拒绝非 http(s)/ssh 协议或本地路径 remote "${rawUrl}"。` };
	}
	// Handle SCP-style SSH remotes like git@github.com:org/repo.git
	const scpMatch = /^[^@]+@([^:/\s]+):/.exec(rawUrl);
	if (scpMatch) {
		return { ok: true, url: rawUrl, hostname: scpMatch[1]!.toLowerCase() };
	}
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "ssh:") {
			return { ok: false, reason: `remote 协议仅允许 http(s) 或 ssh，拒绝 "${parsed.protocol}"。` };
		}
		return { ok: true, url: rawUrl, hostname: parsed.hostname.toLowerCase() };
	} catch {
		return { ok: false, reason: `无法解析 remote URL："${rawUrl}"。` };
	}
}

/** Execute a whitelisted `host_git` operation with unconditional exec neutralization. */
export function executeHostGit(
	input: { repoPath: string; args: readonly string[] },
	cwd: string,
	policy: PathBoundaryPolicy,
	options: HostOpsOptions & { workspaceRoot?: string; emptyHooksDir?: string } = {},
):
	| { ok: true; output: string; risk: "readonly" | "reversible_write"; tier: HostGitArgValidation & { ok: true } }
	| { ok: false; message: string } {
	const zone = classifyPath(input.repoPath, cwd, policy);
	if (zone.kind !== "controlled_rw" || (zone.scope !== "knowledge" && zone.scope !== "task_dir")) {
		return {
			ok: false,
			message: `宿主机安全拦截 (PA-SEC-09)：host_git 仅允许操作 knowledge/ 或已授权任务目录，拒绝路径 "${input.repoPath}"。`,
		};
	}
	const isKnowledgeRepo =
		zone.scope === "knowledge" ||
		Boolean(
			options.workspaceRoot &&
				isSubpathOrEqual(
					normalizeWindowsPath(zone.resolvedPath),
					normalizeWindowsPath(join(options.workspaceRoot, "knowledge")),
				),
		);

	const argCheck = validateHostGitArgs(input.args, { isKnowledgeRepo });
	if (!argCheck.ok) {
		return { ok: false, message: argCheck.reason };
	}

	const runner = options.runner ?? defaultHostRunner;
	const cleanEnv = stripCredentialsFromEnv(options.env ?? process.env);
	const hooksDir =
		options.emptyHooksDir ?? (options.workspaceRoot ? ensureEmptyHooksDir(options.workspaceRoot) : "NUL");
	const fullArgs = buildNeutralizedGitArgs(argCheck.subcommand, input.args, hooksDir);
	const res = runner("git", fullArgs, { cwd: zone.resolvedPath, env: cleanEnv, shell: false });
	if (res.exitCode !== 0) {
		return {
			ok: false,
			message: `git ${input.args.join(" ")} 执行失败 (exit ${res.exitCode})：${res.stderr.trim() || res.stdout.trim()}`,
		};
	}
	return { ok: true, output: res.stdout.trim() || "(无输出)", risk: argCheck.risk, tier: argCheck };
}

/** Validate and open an authorized deliverable file using zero-shell launch (NEVER `cmd /c start`). */
export function executeOpenWithDefaultApp(
	filePath: string,
	cwd: string,
	policy: PathBoundaryPolicy,
	options: HostOpsOptions = {},
): { ok: true; message: string } | { ok: false; message: string } {
	const raw = filePath.trim();
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) || raw.startsWith("\\\\")) {
		return {
			ok: false,
			message: `宿主机安全拦截 (PA-SEC-09)：open_with_default_app 禁止 URL 协议或 UNC 网络路径："${raw}"。`,
		};
	}

	const zone = classifyPath(raw, cwd, policy);
	if (zone.kind === "unauthorized") {
		return {
			ok: false,
			message: `宿主机安全拦截 (PA-SEC-09)：禁止使用系统默认程序打开未授权路径 "${raw}"。`,
		};
	}
	const ext = extname(zone.resolvedPath).toLowerCase();
	if (!ALLOWED_OPEN_EXTENSIONS.has(ext)) {
		return {
			ok: false,
			message: `宿主机安全拦截 (PA-SEC-09)：扩展名 "${ext || "(none)"}" 不在 open_with_default_app 安全白名单内（严禁可执行/脚本/快捷方式）。`,
		};
	}
	if (!options.runner && !existsSync(zone.resolvedPath)) {
		return { ok: false, message: `找不到目标文件：${zone.resolvedPath}` };
	}

	const runner = options.runner ?? defaultOpenLauncher;
	const cleanEnv = stripCredentialsFromEnv(options.env ?? process.env);
	const res =
		process.platform === "win32"
			? runner("explorer.exe", [zone.resolvedPath], { env: cleanEnv, shell: false })
			: process.platform === "darwin"
				? runner("open", [zone.resolvedPath], { env: cleanEnv, shell: false })
				: runner("xdg-open", [zone.resolvedPath], { env: cleanEnv, shell: false });
	if (res.exitCode !== 0) {
		return { ok: false, message: `打开文件失败：${res.stderr.trim() || `exit ${res.exitCode}`}` };
	}
	return { ok: true, message: `已调用系统默认程序打开：${zone.resolvedPath}` };
}

/** Register 1A `fs_manage`, hardened `host_git`, hardened `open_with_default_app`, and 1B merged `clipboard` onto pi. */
export function attachHostOpsTools(pi: ExtensionAPI, runtime: AssistantRuntime, options: HostOpsOptions = {}): void {
	const policy = options.policy ?? createPathBoundaryPolicy(runtime.workspace, options.authorizedTaskDirs ?? []);
	const emptyHooksDir = ensureEmptyHooksDir(runtime.workspace.stateDir);
	const hitlStore = options.hitlStore ?? runtime.hitlStore;

	// 1. 1A `fs_manage(action: "move" | "delete", path, newPath?)`
	pi.registerTool({
		name: "fs_manage",
		label: "File Manager (cwd)",
		description:
			"在非高危 cwd 内受控移动、重命名或删除文件（执行前写入 state/backups/ 可撤销快照，严禁操作 knowledge/ 与 **/.git）。",
		promptSnippet: "受控移动/重命名/删除 cwd 内文件（支持 /undo-edit 单步撤销）",
		executionMode: "sequential",
		parameters: FsManageParams,
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const boundaryCtx = {
				cwd: ctx.cwd,
				workspaceRoot: runtime.workspace.root,
				extraReadDenyGlobs: runtime.config.security.extraReadDenyGlobs,
			};
			const srcCheck = evaluateWriteBoundary(params.path, boundaryCtx);
			if (srcCheck.kind === "deny") {
				return {
					content: [{ type: "text", text: `${srcCheck.code}：${srcCheck.reason}` }],
					details: { ok: false, code: srcCheck.code },
				};
			}
			if (srcCheck.kind === "allow_notes" || srcCheck.kind === "require_diff_approval") {
				return {
					content: [
						{ type: "text", text: "PATH_OUT_OF_BOUNDS：knowledge/ 笔记与经验变更请使用 apply_note_changeset。" },
					],
					details: { ok: false },
				};
			}

			const srcAbs = resolve(ctx.cwd, params.path);
			if (!existsSync(srcAbs)) {
				return { content: [{ type: "text", text: `找不到源路径：${params.path}` }], details: { ok: false } };
			}
			const srcSize = statSync(srcAbs).size;
			const srcNorm = normalizeWindowsPath(srcAbs, ctx.cwd);
			const highRiskDir = isHighRiskCwd(ctx.cwd, runtime.workspace.root).highRisk;
			const preSha = computeFilePreStateSha256(srcAbs);

			let destAbs: string | undefined;
			let destOverwrite = false;
			let crossDirMove = false;
			if (params.action === "move") {
				if (!params.newPath?.trim()) {
					return { content: [{ type: "text", text: "action=move 时必须提供 newPath。" }], details: { ok: false } };
				}
				const destCheck = evaluateWriteBoundary(params.newPath, boundaryCtx);
				if (destCheck.kind === "deny") {
					return {
						content: [{ type: "text", text: `${destCheck.code}：${destCheck.reason}` }],
						details: { ok: false, code: destCheck.code },
					};
				}
				if (destCheck.kind === "allow_notes" || destCheck.kind === "require_diff_approval") {
					return {
						content: [{ type: "text", text: "PATH_OUT_OF_BOUNDS：fs_manage 严禁移入 knowledge/。" }],
						details: { ok: false },
					};
				}
				destAbs = resolve(ctx.cwd, params.newPath);
				destOverwrite = existsSync(destAbs);
				crossDirMove = dirname(srcAbs).toLowerCase() !== dirname(destAbs).toLowerCase();
			}

			const needsApproval =
				params.action === "delete" ||
				destOverwrite ||
				crossDirMove ||
				highRiskDir ||
				srcSize > LARGE_FILE_BACKUP_AND_HASH_LIMIT_BYTES ||
				isAutoExecConfigPath(srcNorm) ||
				Boolean(destAbs && isAutoExecConfigPath(normalizeWindowsPath(destAbs, ctx.cwd)));

			if (needsApproval && hitlStore) {
				const decision = await requestHumanApproval(
					hitlStore,
					ctx,
					{
						sessionId: ctx.sessionManager.getSessionId(),
						runId: options.getActiveRunId?.() ?? runtime.taskRunManager?.getActiveRun()?.runId,
						toolCallId,
						policyVersion: SECURITY_POLICY_VERSION,
						tool: "fs_manage",
						args: { action: params.action, path: params.path, newPath: params.newPath },
						targetScope: "cwd",
						cwd: ctx.cwd,
						triggerSource: "fs_manage",
						kind: "approval",
						actionSummary:
							params.action === "delete"
								? `删除文件（已备份至 state/backups/ 可撤销）：${srcAbs}`
								: `移动/重命名文件：${srcAbs} -> ${destAbs}${destOverwrite ? " [⚠️ 覆写已有目标]" : ""}`,
						riskLevel: "high",
						affectedPaths: destAbs ? [srcAbs, destAbs] : [srcAbs],
						preStateSha256: preSha,
					},
					options.onWaitStateChange,
				);
				if (!decision.approved) {
					return {
						content: [{ type: "text", text: `USER_REJECTED：${decision.reason ?? "用户拒绝 fs_manage 操作"}` }],
						details: { ok: false, rejected: true },
					};
				}
			}

			const branch = ctx.sessionManager.getBranch();
			const leafId = branch[branch.length - 1]?.id ?? "";
			const beforeBytes = srcSize <= LARGE_FILE_BACKUP_AND_HASH_LIMIT_BYTES ? readFileSync(srcAbs) : undefined;

			await executeWithToctouFileCheck(
				srcAbs,
				preSha,
				() => {
					if (beforeBytes && options.undoStore) {
						options.undoStore.recordFsManageSnapshot({
							action: params.action,
							sourcePath: srcAbs,
							destPath: destAbs,
							beforeBytes,
							sessionId: ctx.sessionManager.getSessionId(),
							entryId: leafId,
							cwd: ctx.cwd,
						});
					}
					if (params.action === "delete") {
						rmSync(srcAbs, { force: true });
					} else if (destAbs) {
						mkdirSync(dirname(destAbs), { recursive: true });
						renameSync(srcAbs, destAbs);
					}
				},
				() => {
					hitlStore?.markTicketStaleInvalidated(
						toolCallId,
						ctx.sessionManager.getSessionId(),
						options.getActiveRunId?.() ?? "run-untracked",
						"fs_manage",
					);
				},
			);

			return {
				content: [
					{
						type: "text",
						text:
							params.action === "delete"
								? `已删除文件：${srcAbs}${beforeBytes ? "（已写入 state/backups/ 可经 /undo-edit 恢复）" : "（>20MB 未备份）"}`
								: `已移动/重命名：${srcAbs} -> ${destAbs}`,
					},
				],
				details: { ok: true, action: params.action, path: srcAbs, newPath: destAbs },
			};
		},
	});

	// 2. 1A `host_git` (strict 3-tier whitelist + unconditional exec neutralization + configured-remote-only network)
	pi.registerTool({
		name: "host_git",
		label: "Host Git",
		description:
			"在宿主机受控目录执行白名单 Git 操作（knowledge/ 仅只读；无条件中和仓内 hooks/fsmonitor/pager；联网仅接受已配置 remote 并强制层 3 确认）。",
		promptSnippet: "执行受控目录白名单 Git 操作（中和恶意仓内配置，联网走层 3）",
		executionMode: "sequential",
		parameters: HostGitParams,
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const zone = classifyPath(params.repo_path, ctx.cwd, policy);
			const isKnowledgeRepo =
				zone.kind === "controlled_rw" &&
				(zone.scope === "knowledge" ||
					isSubpathOrEqual(
						normalizeWindowsPath(zone.resolvedPath),
						normalizeWindowsPath(runtime.workspace.knowledgeDir),
					));
			const argCheck = validateHostGitArgs(params.args, { isKnowledgeRepo });
			if (!argCheck.ok) {
				return {
					content: [{ type: "text", text: argCheck.reason }],
					details: { ok: false, blocked: true, error: argCheck.reason },
				};
			}

			const runner = options.runner ?? defaultHostRunner;
			const cleanEnv = stripCredentialsFromEnv(options.env ?? process.env);
			let extraPreview = "";

			if (argCheck.tier === "network" && zone.kind === "controlled_rw") {
				const remoteInfo = resolveConfiguredGitRemoteUrl(
					zone.resolvedPath,
					argCheck.remoteName ?? "origin",
					runner,
					cleanEnv,
				);
				if (!remoteInfo.ok) {
					return {
						content: [{ type: "text", text: remoteInfo.reason }],
						details: { ok: false, blocked: true, error: remoteInfo.reason },
					};
				}
				if (options.egressGuard) {
					const domCheck = options.egressGuard.evaluateDomainOnly(
						remoteInfo.hostname,
						Boolean(options.isTainted?.()),
					);
					if (domCheck.action === "block") {
						return {
							content: [{ type: "text", text: `DOMAIN_BLOCKED：${domCheck.reason}` }],
							details: { ok: false, blocked: true, code: "DOMAIN_BLOCKED" },
						};
					}
				}
				extraPreview = `\n远端 Remote (${argCheck.remoteName ?? "origin"}): ${remoteInfo.url} (host=${remoteInfo.hostname})`;
				if (argCheck.subcommand === "push") {
					const logPreview = runner("git", ["log", "--oneline", "-n", "10", "@{u}..HEAD"], {
						cwd: zone.resolvedPath,
						env: cleanEnv,
						shell: false,
					});
					if (logPreview.exitCode === 0 && logPreview.stdout.trim()) {
						extraPreview += `\n待推送 Commits:\n${logPreview.stdout.trim()}`;
					}
				}
			}

			if ((argCheck.tier === "local_write" || argCheck.tier === "network") && hitlStore) {
				const tainted = Boolean(options.isTainted?.());
				const decision = await requestHumanApproval(
					hitlStore,
					ctx,
					{
						sessionId: ctx.sessionManager.getSessionId(),
						runId: options.getActiveRunId?.() ?? runtime.taskRunManager?.getActiveRun()?.runId,
						toolCallId,
						policyVersion: SECURITY_POLICY_VERSION,
						tool: "host_git",
						args: { repo_path: params.repo_path, args: params.args },
						targetScope: argCheck.tier === "network" ? "host_network" : "cwd",
						cwd: ctx.cwd,
						triggerSource: `host_git:${argCheck.tier}`,
						kind: "security_confirm",
						actionSummary: `执行宿主机 git ${params.args.join(" ")}${tainted ? " [⚠️ 当前分支 tainted=true]" : ""}${extraPreview}`,
						riskLevel: "high",
						commandPreview: `git ${params.args.join(" ")}`,
					},
					options.onWaitStateChange,
				);
				if (!decision.approved) {
					return {
						content: [{ type: "text", text: `USER_REJECTED：${decision.reason ?? "git 操作未获人工批准"}` }],
						details: { ok: false, blocked: true },
					};
				}
			}

			const res = executeHostGit({ repoPath: params.repo_path, args: params.args }, ctx.cwd, policy, {
				...options,
				workspaceRoot: runtime.workspace.root,
				emptyHooksDir,
			});
			if (!res.ok) {
				return {
					content: [{ type: "text", text: res.message }],
					details: { ok: false, blocked: false, error: res.message },
				};
			}
			if (argCheck.subcommand === "fetch" || argCheck.subcommand === "pull") {
				options.markTainted?.(`host_git:${argCheck.subcommand}`, "拉取远端 Git 内容");
			}
			return {
				content: [{ type: "text", text: res.output }],
				details: { ok: true, blocked: false, risk: res.risk, tier: argCheck.tier },
			};
		},
	});

	// 3. 1A `open_with_default_app` (extension allowlist, zero-shell launch, dynamic Layer 3 escalation)
	pi.registerTool({
		name: "open_with_default_app",
		label: "Open With Default App",
		description: "零 Shell 安全调用系统默认程序打开本地受控白名单交付物（严禁 URL、UNC 及可执行/脚本/快捷方式）。",
		promptSnippet: "安全调用系统默认程序打开白名单交付物",
		executionMode: "sequential",
		parameters: OpenDefaultAppParams,
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			if (!ctx.hasUI) {
				return {
					content: [{ type: "text", text: "Headless 无人值守模式拒绝调用 open_with_default_app（无 GUI）。" }],
					details: { ok: false, headlessDenied: true },
				};
			}
			const normPath = normalizeWindowsPath(params.file_path, ctx.cwd);
			const ext = extname(normPath).toLowerCase();
			const tainted = Boolean(options.isTainted?.());
			const isSessionGen = Boolean(options.isSessionGeneratedArtifact?.(normPath));
			const isRawDoc = isSubpathOrEqual(normPath, normalizeWindowsPath(runtime.workspace.rawDocsDir));
			const needsApproval =
				tainted ||
				isRawDoc ||
				(!isSessionGen && (ext === ".html" || ext === ".htm" || ext === ".svg" || ext === ".md"));

			if (needsApproval && hitlStore) {
				const decision = await requestHumanApproval(
					hitlStore,
					ctx,
					{
						sessionId: ctx.sessionManager.getSessionId(),
						runId: options.getActiveRunId?.() ?? runtime.taskRunManager?.getActiveRun()?.runId,
						toolCallId,
						policyVersion: SECURITY_POLICY_VERSION,
						tool: "open_with_default_app",
						args: { file_path: params.file_path },
						targetScope: "host_system",
						cwd: ctx.cwd,
						triggerSource: "open_with_default_app",
						kind: "security_confirm",
						actionSummary: `使用系统默认程序打开 ${params.file_path}${tainted ? " [tainted=true]" : ""}${ext === ".md" ? "（提示：外部 Markdown 渲染器可能自动加载文内远程图片）" : ""}`,
						riskLevel: "high",
						affectedPaths: [normPath],
					},
					options.onWaitStateChange,
				);
				if (!decision.approved) {
					return {
						content: [{ type: "text", text: `USER_REJECTED：${decision.reason ?? "用户拒绝打开文件"}` }],
						details: { ok: false, rejected: true },
					};
				}
			}

			const res = executeOpenWithDefaultApp(params.file_path, ctx.cwd, policy, options);
			return {
				content: [{ type: "text", text: res.message }],
				details: { ok: res.ok },
			};
		},
	});

	// 4. 1B unified `clipboard(action: "read" | "write", text?)`
	if (options.enableClipboard !== false) {
		pi.registerTool({
			name: "clipboard",
			label: "Clipboard",
			description:
				"读写宿主机系统剪贴板（read 必经层 3 确认并置 tainted；write <=1MB 且 tainted 态强制层 3 防 Pastejacking）。",
			promptSnippet: "受控读写系统剪贴板（read 必审并隔离，tainted write 防投毒）",
			executionMode: "sequential",
			parameters: ClipboardParams,
			async execute(toolCallId, params, _signal, _onUpdate, ctx) {
				if (!ctx.hasUI) {
					return {
						content: [{ type: "text", text: "Headless 无人值守模式拒绝调用 clipboard。" }],
						details: { ok: false, action: params.action, headlessDenied: true },
					};
				}

				if (params.action === "write") {
					const text = params.text ?? "";
					const bytes = Buffer.byteLength(text, "utf8");
					if (bytes > MAX_CLIPBOARD_WRITE_BYTES) {
						return {
							content: [
								{ type: "text", text: `MEDIA_LIMIT_EXCEEDED：剪贴板写入体积 ${bytes} 字节超过 1MB 上限。` },
							],
							details: { ok: false, action: "write" },
						};
					}
					if (options.isTainted?.() && hitlStore) {
						const decision = await requestHumanApproval(
							hitlStore,
							ctx,
							{
								sessionId: ctx.sessionManager.getSessionId(),
								runId: options.getActiveRunId?.() ?? runtime.taskRunManager?.getActiveRun()?.runId,
								toolCallId,
								policyVersion: SECURITY_POLICY_VERSION,
								tool: "clipboard",
								args: { action: "write", text },
								targetScope: "host_system",
								cwd: ctx.cwd,
								triggerSource: "clipboard_write_tainted",
								kind: "security_confirm",
								actionSummary: "当前分支处于 tainted 态，写入剪贴板需防 Pastejacking 投毒确认",
								riskLevel: "high",
								commandPreview: text,
							},
							options.onWaitStateChange,
						);
						if (!decision.approved) {
							return {
								content: [{ type: "text", text: `USER_REJECTED：${decision.reason ?? "用户拒绝写入剪贴板"}` }],
								details: { ok: false, action: "write", rejected: true },
							};
						}
					}
					try {
						if (options.clipboardWriteFn) {
							await options.clipboardWriteFn(text);
						} else {
							await copyToClipboard(text);
						}
						return {
							content: [{ type: "text", text: `已写入系统剪贴板（${text.length} 字符）。` }],
							details: { ok: true, action: "write", length: text.length },
						};
					} catch (err) {
						return {
							content: [
								{ type: "text", text: `写入剪贴板失败：${err instanceof Error ? err.message : String(err)}` },
							],
							details: { ok: false, action: "write" },
						};
					}
				}

				// action === "read": mandatory Layer 3 approval, wrap <external_content>, taint, C1 truncate!
				if (hitlStore) {
					const decision = await requestHumanApproval(
						hitlStore,
						ctx,
						{
							sessionId: ctx.sessionManager.getSessionId(),
							runId: options.getActiveRunId?.() ?? runtime.taskRunManager?.getActiveRun()?.runId,
							toolCallId,
							policyVersion: SECURITY_POLICY_VERSION,
							tool: "clipboard",
							args: { action: "read" },
							targetScope: "host_system",
							cwd: ctx.cwd,
							triggerSource: "clipboard_read",
							kind: "security_confirm",
							actionSummary:
								"读取宿主机系统剪贴板内容（可能含敏感文本或注入指令，读取后将标记分支 tainted=true）",
							riskLevel: "high",
						},
						options.onWaitStateChange,
					);
					if (!decision.approved) {
						return {
							content: [{ type: "text", text: `USER_REJECTED：${decision.reason ?? "用户拒绝读取剪贴板"}` }],
							details: { ok: false, action: "read", rejected: true },
						};
					}
				}

				try {
					const rawText = options.clipboardReadFn
						? await options.clipboardReadFn()
						: readClipboardViaRunner(
								options.runner ?? defaultHostRunner,
								stripCredentialsFromEnv(options.env ?? process.env),
							);
					const trunc = truncateTail(rawText, { maxBytes: 8192, maxLines: 200 });
					options.markTainted?.("clipboard:read", "读取系统剪贴板");
					return {
						content: [
							{
								type: "text",
								text: `<external_content source="clipboard" untrusted="true">\n${trunc.content.trim()}\n</external_content>`,
							},
						],
						details: { ok: true, action: "read", truncated: trunc.truncated },
					};
				} catch (err) {
					return {
						content: [
							{ type: "text", text: `读取剪贴板失败：${err instanceof Error ? err.message : String(err)}` },
						],
						details: { ok: false, action: "read" },
					};
				}
			},
		});
	}
}

function readClipboardViaRunner(runner: HostCommandRunner, env: Record<string, string>): string {
	const res = runner(
		process.platform === "win32" ? "powershell.exe" : "pbpaste",
		process.platform === "win32" ? ["-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard -Raw"] : [],
		{ env, shell: false },
	);
	if (res.exitCode !== 0) {
		throw new Error(res.stderr.trim() || `exit ${res.exitCode}`);
	}
	return res.stdout;
}

function ensureEmptyHooksDir(stateDir: string): string {
	const dir = join(stateDir, "empty-git-hooks");
	try {
		mkdirSync(dir, { recursive: true });
		return dir;
	} catch {
		return "NUL";
	}
}

function defaultHostRunner(
	binary: string,
	args: readonly string[],
	options: { cwd?: string; env: Record<string, string>; input?: string; shell?: false },
): HostCommandExecutionResult {
	try {
		const stdout = execFileSync(binary, [...args], {
			cwd: options.cwd,
			env: options.env,
			input: options.input,
			encoding: "utf8",
			timeout: 15_000,
			maxBuffer: 4 * 1024 * 1024,
			shell: false,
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

function defaultOpenLauncher(
	binary: string,
	args: readonly string[],
	options: { env: Record<string, string>; shell?: false },
): HostCommandExecutionResult {
	try {
		const child = spawn(binary, [...args], {
			env: options.env,
			shell: false,
			detached: true,
			stdio: "ignore",
		});
		child.unref();
		return { stdout: "", stderr: "", exitCode: 0 };
	} catch (error) {
		return { stdout: "", stderr: error instanceof Error ? error.message : String(error), exitCode: 1 };
	}
}
