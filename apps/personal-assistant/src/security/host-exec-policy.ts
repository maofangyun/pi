// Windows host execution policy (PA-SEC-09, Section 4.5.2 & 4.5.3):
// - Git Bash discovery (excludes WSL system32\bash.exe, fail-closed)
// - Lightweight shell lexer splitting && / || / ; / | and extracting redirections
// - 5 high-risk pattern categories, Windows nested shells (UTF-16LE Base64 decode) & LOLBins
// - Read-only MSYS path mapping (never mutates raw command sent to bash.exe)
// - Strict read-only command whitelist (4 hard preconditions)
// - Same-run script exemption bound to (run_id, normalized_cwd, script_file_sha256).

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
	type BoundaryContext,
	evaluateReadBoundary,
	evaluateWriteBoundary,
	isGitInternalPath,
	isPermanentReadDenyPath,
	normalizeWindowsPath,
} from "../runtime/path-utils.ts";
import { classifyPath, type PathBoundaryPolicy } from "./path-guard.ts";

export const HOST_EXEC_POLICY_VERSION = "pa-sec-policy-v2";

export interface GitBashProbeResult {
	available: boolean;
	path?: string;
	reason?: string;
}

export interface ShellSegment {
	raw: string;
	tokens: string[];
	commandHead: string;
	normalizedHead: string;
	redirectionTargets: string[];
	hasOutputRedirection: boolean;
}

export interface HostCommandAnalysis {
	policyVersion: string;
	risk: "low" | "high" | "blocked";
	reasons: string[];
	nestedShells: string[];
	lolBins: string[];
	extractedWindowsPaths: string[];
	redirectionTargets: string[];
	dynamicPathUnresolved: boolean;
	hasSubshellOrSubst: boolean;
	hasOutputRedirection: boolean;
	segments: ShellSegment[];
	/** Script path invoked if this command runs a local script file (for Layer 3 full script preview). */
	localScriptPath?: string;
}

const DEFAULT_GIT_BASH_CANDIDATES = [
	"C:\\Program Files\\Git\\bin\\bash.exe",
	"C:\\Program Files\\Git\\usr\\bin\\bash.exe",
	"C:\\Program Files (x86)\\Git\\bin\\bash.exe",
];

const WINDOWS_NESTED_SHELLS = new Set(["cmd", "powershell", "pwsh", "wscript", "cscript", "mshta"]);

const WINDOWS_LOLBINS = new Set([
	"del",
	"erase",
	"rd",
	"rmdir",
	"robocopy",
	"icacls",
	"reg",
	"schtasks",
	"sc",
	"net",
	"netsh",
	"certutil",
	"bitsadmin",
	"msiexec",
	"rundll32",
	"wmic",
	"taskkill",
	"mklink",
]);

const VERSION_PROBE_HEADS = new Set(["python", "python3", "py", "node", "npm", "pnpm", "git"]);
const READONLY_STATS_HEADS = new Set([
	"wc",
	"head",
	"tail",
	"stat",
	"file",
	"sha256sum",
	"md5sum",
	"diff",
	"sort",
	"uniq",
	"cut",
	"tr",
]);
const FORBIDDEN_GIT_GLOBAL_FLAGS = new Set([
	"-c",
	"--config-env",
	"--exec-path",
	"--git-dir",
	"--work-tree",
	"--upload-pack",
]);

/** Convert a Git Bash MSYS / cygdrive / tilde path into a Windows absolute path (read-only analysis helper). */
export function msysToWindowsPath(rawPath: string, env: NodeJS.ProcessEnv = process.env): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		const home = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
		const rest = trimmed.slice(1).replace(/^[\\/]/, "");
		return rest ? join(home, rest) : home;
	}
	const cygMatch = trimmed.match(/^\/cygdrive\/([a-zA-Z])(?:\/(.*))?$/i);
	if (cygMatch) {
		const drive = cygMatch[1]!.toUpperCase();
		const rest = (cygMatch[2] ?? "").replace(/\//g, "\\");
		return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
	}
	const match = trimmed.match(/^\/([a-zA-Z])(?:\/(.*))?$/);
	if (match) {
		const drive = match[1]!.toUpperCase();
		const rest = (match[2] ?? "").replace(/\//g, "\\");
		return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
	}
	return trimmed;
}

/** Convert a Windows absolute path (C:\Users\alice) into a Git Bash MSYS path (/c/Users/alice). */
export function windowsToMsysPath(winPath: string): string {
	const trimmed = winPath.trim();
	const match = trimmed.match(/^([a-zA-Z]):[\\/]?(.*)$/);
	if (!match) {
		return trimmed.replace(/\\/g, "/");
	}
	const drive = match[1]!.toLowerCase();
	const rest = match[2]!.replace(/\\/g, "/");
	return rest ? `/${drive}/${rest}` : `/${drive}`;
}

/** Strip directory path, lowercase, and remove Windows executable extensions (.exe/.com/.bat/.cmd). */
export function normalizeCommandHead(token: string): string {
	const trimmed = token.trim().replace(/^["']|["']$/g, "");
	const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
	return base.toLowerCase().replace(/\.(?:exe|com|bat|cmd)$/i, "");
}

/**
 * Probe Windows Git Bash availability (PA-SEC-09).
 * Fail-closed when unavailable: excludes WSL `C:\Windows\System32\bash.exe` and never falls back to cmd/PowerShell.
 */
export function detectGitBashPath(
	options: { env?: NodeJS.ProcessEnv; existsFn?: (p: string) => boolean; whereFn?: () => string | undefined } = {},
): GitBashProbeResult {
	const env = options.env ?? process.env;
	const exists = options.existsFn ?? existsSync;

	const envOverride = env.PI_GIT_BASH_PATH?.trim();
	if (envOverride) {
		if (exists(envOverride) && !/\\system32\\bash\.exe$/i.test(envOverride)) {
			return { available: true, path: envOverride };
		}
		return {
			available: false,
			reason: `环境变量 PI_GIT_BASH_PATH 指向的路径不存在或为 WSL 占位程序：${envOverride}`,
		};
	}

	for (const candidate of DEFAULT_GIT_BASH_CANDIDATES) {
		if (exists(candidate)) {
			return { available: true, path: candidate };
		}
	}

	const probed = options.whereFn ? options.whereFn() : probeWhereGitBash();
	if (probed && exists(probed) && !/\\system32\\bash\.exe$/i.test(probed)) {
		return { available: true, path: probed };
	}

	return {
		available: false,
		reason:
			"未检测到 Windows Git Bash（已禁用 WSL bash.exe 与 PowerShell/cmd.exe 自动降级）。请安装 Git for Windows 或设置 PI_GIT_BASH_PATH。",
	};
}

/** Lightweight shell lexer splitting compound operators (`&&`, `||`, `;`, `|`, newlines) while respecting quotes. */
export function splitShellSegments(command: string): ShellSegment[] {
	const rawSegments: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (ch === "\\" && quote !== "'" && i + 1 < command.length) {
			current += ch + command[i + 1]!;
			i += 1;
			continue;
		}
		if ((ch === "'" || ch === '"') && quote === null) {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === quote) {
			quote = null;
			current += ch;
			continue;
		}
		if (quote === null) {
			if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
				if (current.trim()) rawSegments.push(current.trim());
				current = "";
				i += 1;
				continue;
			}
			if (ch === ";" || ch === "|" || ch === "\n") {
				if (current.trim()) rawSegments.push(current.trim());
				current = "";
				continue;
			}
		}
		current += ch;
	}
	if (current.trim()) rawSegments.push(current.trim());

	return rawSegments.map(parseSingleSegment);
}

function parseSingleSegment(raw: string): ShellSegment {
	const tokens = tokenizeSegment(raw);
	const redirectionTargets: string[] = [];
	let hasOutputRedirection = false;

	const cleanTokens: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]!;
		// Handle `>`, `>>`, `2>`, `1>`, `&>`, `>|`
		const redirMatch = /^(?:[0-9&]*)>>(?:(.+))?$|^(?:[0-9&]*)>\|?(?:(.+))?$/.exec(tok);
		if (redirMatch) {
			hasOutputRedirection = true;
			const attached = redirMatch[1] ?? redirMatch[2];
			if (attached) {
				redirectionTargets.push(stripQuotes(attached));
			} else if (i + 1 < tokens.length) {
				redirectionTargets.push(stripQuotes(tokens[++i]!));
			}
			continue;
		}
		cleanTokens.push(tok);
	}

	// Skip leading env assignments like `FOO=bar cmd`
	let headIdx = 0;
	while (headIdx < cleanTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(cleanTokens[headIdx]!)) {
		headIdx += 1;
	}
	const commandHead = stripQuotes(cleanTokens[headIdx] ?? "");
	const normalizedHead = normalizeCommandHead(commandHead);

	// Capture `tee [-a] <file...>` output targets as well
	if (normalizedHead === "tee") {
		hasOutputRedirection = true;
		for (let i = headIdx + 1; i < cleanTokens.length; i++) {
			const arg = cleanTokens[i]!;
			if (arg.startsWith("-")) continue;
			redirectionTargets.push(stripQuotes(arg));
		}
	}

	return {
		raw,
		tokens: cleanTokens.slice(headIdx),
		commandHead,
		normalizedHead,
		redirectionTargets,
		hasOutputRedirection,
	};
}

function tokenizeSegment(raw: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let hasContent = false;

	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < raw.length) {
			current += raw[++i]!;
			hasContent = true;
			continue;
		}
		if ((ch === "'" || ch === '"') && quote === null) {
			quote = ch;
			hasContent = true;
			continue;
		}
		if (ch === quote) {
			quote = null;
			continue;
		}
		if (quote === null && /\s/.test(ch)) {
			if (hasContent) {
				tokens.push(current);
				current = "";
				hasContent = false;
			}
			continue;
		}
		current += ch;
		hasContent = true;
	}
	if (hasContent) tokens.push(current);
	return tokens;
}

function stripQuotes(token: string): string {
	const t = token.trim();
	if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
		return t.slice(1, -1);
	}
	return t;
}

function tryDecodePowerShellEncodedCommand(command: string): string | null {
	const m = /(?:^|\s)-(?:enc|encodedcommand)\s+["']?([A-Za-z0-9+/=]{8,})["']?/i.exec(command);
	if (!m) return null;
	try {
		const decoded = Buffer.from(m[1]!, "base64").toString("utf16le").trim();
		return decoded.length > 0 ? decoded : null;
	} catch {
		return null;
	}
}

function looksLikePathToken(token: string): boolean {
	if (!token || token.startsWith("-")) return false;
	if (token === "/dev/null") return false;
	return (
		token.startsWith("/") ||
		token.startsWith("~") ||
		token.startsWith("./") ||
		token.startsWith("../") ||
		token.startsWith(".\\") ||
		token.startsWith("..\\") ||
		/^[a-zA-Z]:[\\/]/.test(token) ||
		/(?:^|[\\/])\.git(?:[\\/]|$)/i.test(token) ||
		/(?:^|[\\/])\.ssh(?:[\\/]|$)/i.test(token) ||
		token.includes("/") ||
		token.includes("\\")
	);
}

function containsDynamicShellVar(token: string): boolean {
	return /\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)|%[A-Za-z_][A-Za-z0-9_]*%/.test(token);
}

function extractLocalScriptCandidate(segments: readonly ShellSegment[], cwd: string): string | undefined {
	if (segments.length !== 1) return undefined;
	const seg = segments[0]!;
	const head = seg.normalizedHead;
	if (!["python", "python3", "py", "node", "deno", "bun", "tsx", "bash", "sh"].includes(head)) {
		return undefined;
	}
	for (let i = 1; i < seg.tokens.length; i++) {
		const tok = seg.tokens[i]!;
		if (tok === "-c" || tok === "-e" || tok === "-m" || tok === "--eval") return undefined;
		if (tok.startsWith("-")) continue;
		const winPath = msysToWindowsPath(tok);
		const abs = isAbsolute(winPath) ? resolve(winPath) : resolve(cwd, winPath);
		if (/\.(?:py|js|mjs|cjs|ts|mts|sh)$/i.test(abs)) {
			return abs;
		}
		break;
	}
	return undefined;
}

/**
 * Full deterministic Bash semantic analyzer covering all 5 categories, Windows nested shells,
 * LOLBins, MSYS path mapping, redirection target checking, and static path read/write boundary checks.
 */
export function analyzeHostBashCommand(
	command: string,
	options: {
		cwd?: string;
		workspaceRoot?: string;
		env?: NodeJS.ProcessEnv;
		extraReadDenyGlobs?: readonly string[];
	} = {},
): HostCommandAnalysis {
	const reasons: string[] = [];
	const nestedShells: string[] = [];
	const lolBins: string[] = [];
	const extractedWindowsPaths: string[] = [];
	const redirectionTargets: string[] = [];
	let dynamicPathUnresolved = false;
	let risk: "low" | "high" | "blocked" = "low";

	const trimmed = command.trim();
	if (!trimmed) {
		return {
			policyVersion: HOST_EXEC_POLICY_VERSION,
			risk: "blocked",
			reasons: ["空命令禁止执行。"],
			nestedShells,
			lolBins,
			extractedWindowsPaths,
			redirectionTargets,
			dynamicPathUnresolved: false,
			hasSubshellOrSubst: false,
			hasOutputRedirection: false,
			segments: [],
		};
	}

	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const segments = splitShellSegments(trimmed);
	const hasSubshellOrSubst = /\$\([^)]*\)|`[^`]+`|<\(|>\(/.test(trimmed);
	const hasOutputRedirection = segments.some((s) => s.hasOutputRedirection);

	if (hasSubshellOrSubst) {
		risk = "high";
		reasons.push("包含命令替换或进程替换（$(...) / 反引号 / <(...)）。");
	}

	// Detect base64 piped into interpreter/shell
	if (/\bbase64\s+(?:-d|--decode)\b[\s\S]*\|\s*(?:sh|bash|zsh|pwsh|powershell|python3?|node)/i.test(trimmed)) {
		risk = "high";
		reasons.push("检测到 base64 解码管道执行混淆模式。");
	}

	const boundaryCtx: BoundaryContext | undefined = options.workspaceRoot
		? { cwd, workspaceRoot: options.workspaceRoot, env, extraReadDenyGlobs: options.extraReadDenyGlobs }
		: undefined;

	for (const seg of segments) {
		const head = seg.normalizedHead;
		const rest = seg.tokens.slice(1);

		// 1. Windows nested shells (strip path/ext) + UTF-16LE Base64 decode re-inspection
		if (WINDOWS_NESTED_SHELLS.has(head)) {
			if (!nestedShells.includes(head)) nestedShells.push(head);
			if (risk !== "blocked") risk = "high";
			reasons.push(`检测到嵌套调用 Windows Shell/解释宿主（${head}），强制升级层 3 审查。`);
			const decodedPs = tryDecodePowerShellEncodedCommand(seg.raw);
			if (decodedPs) {
				reasons.push(`已解码 PowerShell -EncodedCommand 载荷供复检：${decodedPs.slice(0, 120)}`);
				const inner = analyzeHostBashCommand(decodedPs, options);
				if (inner.risk !== "low" || /\b(?:iex|invoke-expression)\b/i.test(decodedPs)) {
					risk = "blocked";
					reasons.push("PowerShell -EncodedCommand 解码载荷含高危/动态执行指令，直接阻断。", ...inner.reasons);
				}
			} else if (/(?:-enc(?:odedcommand)?)\b/i.test(seg.raw)) {
				risk = "blocked";
				reasons.push("检测到无法安全解码的 PowerShell -EncodedCommand 混淆载荷，直接阻断。");
			} else if (/(?:invoke-expression|\biex\b)/i.test(seg.raw)) {
				if (risk !== "blocked") risk = "high";
				reasons.push("检测到 PowerShell Invoke-Expression 动态执行。");
			}
		}

		// 2. Windows LOLBins
		if (WINDOWS_LOLBINS.has(head)) {
			if (!lolBins.includes(head)) lolBins.push(head);
			if (risk !== "blocked") risk = "high";
			reasons.push(`检测到 Windows 原生高危/持久化 LOLBin（${head}）。`);
		}

		// 3. Category ①: Destructive, links & permissions
		if (
			(head === "rm" && rest.some((t) => /^-[a-z]*[rf]/i.test(t) || t === "--recursive" || t === "--force")) ||
			(head === "find" && rest.some((t) => t === "-exec" || t === "-execdir" || t === "-ok" || t === "-delete")) ||
			(head === "xargs" && rest.some((t) => /^(?:rm|del|mv|cp|shred|unlink)$/i.test(normalizeCommandHead(t)))) ||
			head === "ln" ||
			head === "mklink" ||
			head === "chmod" ||
			head === "dd" ||
			head === "shred" ||
			head === "mkfs"
		) {
			if (risk !== "blocked") risk = "high";
			reasons.push(`命中破坏/链接/权限高危模式（${head}）。`);
		}

		// 4. Category ②: Dynamic execution, inline interpreters & git global injection flags
		if (head === "eval" || head === "exec" || head === "source") {
			if (risk !== "blocked") risk = "high";
			reasons.push(`命中动态执行命令（${head}）。`);
		}
		if ((head === "bash" || head === "sh" || head === "zsh") && rest.includes("-c")) {
			if (risk !== "blocked") risk = "high";
			reasons.push(`命中嵌套 Shell -c 动态执行（${head} -c）。`);
		}
		if (
			(["python", "python3", "py"].includes(head) && rest.includes("-c")) ||
			(["node", "deno", "bun", "tsx"].includes(head) && rest.some((t) => t === "-e" || t === "--eval")) ||
			((head === "ruby" || head === "perl") && rest.includes("-e")) ||
			head === "npx" ||
			(head === "uv" && rest[0] === "run")
		) {
			if (risk !== "blocked") risk = "high";
			reasons.push(`命中宿主机内联解释器或在线包执行（${head}）。`);
		}
		if (head === "git") {
			const hasForbiddenFlag = rest.some(
				(t) =>
					FORBIDDEN_GIT_GLOBAL_FLAGS.has(t) ||
					t.startsWith("--config-env=") ||
					t.startsWith("--exec-path=") ||
					t.startsWith("--git-dir=") ||
					t.startsWith("--work-tree=") ||
					t.startsWith("--upload-pack="),
			);
			if (hasForbiddenFlag) {
				if (risk !== "blocked") risk = "high";
				reasons.push("检测到 bash 内直接调用 git -c / 全局注入参数。");
			}
		}

		// 5. Category ③: Outbound transfer commands
		if (
			["curl", "wget", "ssh", "scp", "rsync", "nc", "ncat", "ftp", "iwr", "irm", "invoke-webrequest"].includes(head)
		) {
			if (risk !== "blocked") risk = "high";
			reasons.push(`检测到宿主机外联/传输命令（${head}）。`);
		}

		// System-level catastrophic commands -> blocked
		if (/\b(?:bcdedit|diskpart)\b/i.test(seg.raw) || /\bformat\s+[a-z]:/i.test(seg.raw)) {
			risk = "blocked";
			reasons.push("检测到磁盘格式化或系统启动项破坏命令，直接阻断。");
		}

		// 6. Category ④: Output redirection targets -> Layer 1 write boundary check!
		for (const target of seg.redirectionTargets) {
			redirectionTargets.push(target);
			if (target === "/dev/null") continue;
			if (containsDynamicShellVar(target)) {
				dynamicPathUnresolved = true;
				if (risk !== "blocked") risk = "high";
				reasons.push(`输出重定向目标含未解析变量（dynamic_path_unresolved）：${target}`);
				continue;
			}
			if (/^\/(?:etc|usr)(?:\/|$)/i.test(target)) {
				risk = "blocked";
				reasons.push(`禁止重定向写入系统路径：${target}`);
				continue;
			}
			const winPath = msysToWindowsPath(target, env);
			if (!extractedWindowsPaths.includes(winPath)) extractedWindowsPaths.push(winPath);
			if (boundaryCtx) {
				const wCheck = evaluateWriteBoundary(winPath, boundaryCtx);
				if (wCheck.kind === "deny" && wCheck.code === "SECURITY_BLOCKED") {
					risk = "blocked";
					reasons.push(
						`重定向目标命中硬性写 Deny-list（${target} -> ${wCheck.normalizedPath}）：${wCheck.reason}`,
					);
				} else if (wCheck.kind === "deny" || wCheck.kind === "require_layer3_approval") {
					if (risk !== "blocked") risk = "high";
					reasons.push(`重定向目标越出默认写边界（${target}）。`);
				}
			} else if (isGitInternalPath(winPath.replace(/\\/g, "/"))) {
				risk = "blocked";
				reasons.push(`禁止重定向写入 .git 内部路径：${target}`);
			}
		}

		// 7. Category ⑤: Static argument read/write path checks
		for (const tok of rest) {
			const cleaned = stripQuotes(tok);
			if (
				containsDynamicShellVar(cleaned) &&
				(cleaned.includes("/") || cleaned.includes("\\") || cleaned.startsWith("$"))
			) {
				dynamicPathUnresolved = true;
				if (risk !== "blocked") risk = "high";
				reasons.push(`命令参数含未解析动态路径（dynamic_path_unresolved）：${cleaned}`);
				continue;
			}
			if (!looksLikePathToken(cleaned)) continue;
			const winPath = msysToWindowsPath(cleaned, env);
			if (!extractedWindowsPaths.includes(winPath)) extractedWindowsPaths.push(winPath);

			if (isPermanentReadDenyPath(winPath, { cwd, env, extraReadDenyGlobs: options.extraReadDenyGlobs })) {
				risk = "blocked";
				reasons.push(`命令参数静态命中层 1 永久禁读红线（${cleaned}）。`);
				continue;
			}
			const normForward = winPath.replace(/\\/g, "/");
			if (
				["rm", "mv", "cp", "dd", "sed", "chmod", "shred", "touch", "truncate"].includes(head) &&
				isGitInternalPath(normForward)
			) {
				risk = "blocked";
				reasons.push(`禁止命令修改 .git 内部路径（${cleaned}）。`);
				continue;
			}
			if (boundaryCtx && ["rm", "mv", "cp", "dd", "touch", "truncate"].includes(head)) {
				const wCheck = evaluateWriteBoundary(winPath, boundaryCtx);
				if (wCheck.kind === "deny" && wCheck.code === "SECURITY_BLOCKED") {
					risk = "blocked";
					reasons.push(`写命令参数命中硬性 Deny-list（${cleaned}）：${wCheck.reason}`);
				}
			}
		}
	}

	return {
		policyVersion: HOST_EXEC_POLICY_VERSION,
		risk,
		reasons: [...new Set(reasons)],
		nestedShells,
		lolBins,
		extractedWindowsPaths,
		redirectionTargets,
		dynamicPathUnresolved,
		hasSubshellOrSubst,
		hasOutputRedirection,
		segments,
		localScriptPath: extractLocalScriptCandidate(segments, cwd),
	};
}

/**
 * Evaluate the 4 hard preconditions for the host-fallback strict read-only command whitelist (Section 4.5.2):
 * 1. No output redirection, no subshell/command substitution, no `dynamic_path_unresolved`.
 * 2. EVERY segment matches either a version/env probe OR a controlled read-only stats command with all literal paths
 *    inside Layer 1 Tier-3 readable allowlist (explicitly excluding `sed`/`awk`/`find`/`xargs`/`env`/`printenv`/`cat`).
 * 3. `tainted === false`.
 * 4. Caller must still pass Layer 4 Sidecar returning `allow`!
 */
export function isEligibleForStrictReadOnlyHostWhitelist(
	analysis: HostCommandAnalysis,
	options: {
		tainted: boolean;
		cwd: string;
		workspaceRoot: string;
		env?: NodeJS.ProcessEnv;
		extraReadDenyGlobs?: readonly string[];
	},
): boolean {
	if (options.tainted) return false;
	if (analysis.risk !== "low") return false;
	if (analysis.hasOutputRedirection || analysis.hasSubshellOrSubst || analysis.dynamicPathUnresolved) return false;
	if (analysis.segments.length === 0) return false;

	const ctx: BoundaryContext = {
		cwd: options.cwd,
		workspaceRoot: options.workspaceRoot,
		env: options.env,
		extraReadDenyGlobs: options.extraReadDenyGlobs,
	};

	for (const seg of analysis.segments) {
		const head = seg.normalizedHead;
		const rest = seg.tokens.slice(1);

		// A. Environment / version probes
		if (VERSION_PROBE_HEADS.has(head)) {
			if (rest.length === 1 && (rest[0] === "--version" || rest[0] === "-v" || rest[0] === "-V")) {
				continue;
			}
			return false;
		}
		if (head === "pip" || head === "pip3") {
			if (rest.length === 1 && rest[0] === "list") continue;
			if (rest.length === 2 && rest[0] === "show" && !rest[1]!.startsWith("-")) continue;
			return false;
		}
		if (head === "which" || head === "pwd") {
			continue;
		}
		if (head === "command" && rest.length >= 2 && rest[0] === "-v") {
			continue;
		}

		// B. Controlled directory read-only stats commands (strictly NO sed/awk/find/xargs/env/printenv/cat)
		if (READONLY_STATS_HEADS.has(head)) {
			if (head === "sort" && rest.some((t) => t === "-o" || t.startsWith("-o") || t.startsWith("--output"))) {
				return false;
			}
			for (const tok of rest) {
				if (tok.startsWith("-")) continue;
				if (head === "tr" || head === "cut") continue;
				const cleaned = stripQuotes(tok);
				if (containsDynamicShellVar(cleaned)) return false;
				if (
					looksLikePathToken(cleaned) ||
					(!/^\d+$/.test(cleaned) && existsSync(resolve(options.cwd, msysToWindowsPath(cleaned, options.env))))
				) {
					const winPath = msysToWindowsPath(cleaned, options.env);
					const readCheck = evaluateReadBoundary(winPath, ctx);
					if (readCheck.kind !== "allow") return false;
				}
			}
			continue;
		}

		return false;
	}

	return true;
}

/** Validate that every MSYS or Windows path referenced in a host command stays within Layer 1 authorized zones. */
export function checkHostCommandPathBoundaries(
	command: string,
	cwd: string,
	policy: PathBoundaryPolicy,
): { allowed: boolean; violations: string[] } {
	const analysis = analyzeHostBashCommand(command, { cwd });
	const violations: string[] = [];
	for (const winPath of analysis.extractedWindowsPaths) {
		const zone = classifyPath(winPath, cwd, policy);
		if (zone.kind === "unauthorized") {
			violations.push(`宿主机路径边界越权（PA-SEC-09）：转换路径 "${winPath}" 不在已授权工作区或任务目录内。`);
		}
	}
	return { allowed: violations.length === 0, violations };
}

/**
 * Same-run non-destructive script exemption store (Section 4.5.2):
 * Strictly bound to `(run_id, normalized_cwd, script_file_sha256)`.
 */
export class RunScriptExemptionStore {
	private readonly keys = new Set<string>();

	computeBindingKey(runId: string, cwd: string, scriptPath: string): string | null {
		if (!existsSync(scriptPath)) return null;
		try {
			const normCwd = normalizeWindowsPath(cwd);
			const sha = createHash("sha256").update(readFileSync(scriptPath)).digest("hex");
			return `${runId}\0${normCwd}\0${sha}`;
		} catch {
			return null;
		}
	}

	grant(runId: string, cwd: string, scriptPath: string): boolean {
		const key = this.computeBindingKey(runId, cwd, scriptPath);
		if (!key) return false;
		this.keys.add(key);
		return true;
	}

	isExempt(runId: string, cwd: string, scriptPath: string): boolean {
		const key = this.computeBindingKey(runId, cwd, scriptPath);
		if (!key) return false;
		return this.keys.has(key);
	}

	clearRun(runId: string): void {
		const prefix = `${runId}\0`;
		for (const k of this.keys) {
			if (k.startsWith(prefix)) this.keys.delete(k);
		}
	}

	clearAll(): void {
		this.keys.clear();
	}
}

function probeWhereGitBash(): string | undefined {
	if (process.platform !== "win32") return undefined;
	try {
		const out = execFileSync("where.exe", ["bash.exe"], {
			encoding: "utf8",
			timeout: 4000,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const lines = out
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);
		return lines.find((line) => !/\\system32\\bash\.exe$/i.test(line));
	} catch {
		return undefined;
	}
}
