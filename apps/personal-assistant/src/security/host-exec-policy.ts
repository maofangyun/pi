// Windows host execution policy (PA-SEC-09):
// 1. Git Bash availability probe (fail-closed, never silently falls back to PowerShell);
// 2. MSYS/POSIX path <-> Windows path conversion for Layer 1 boundary checks;
// 3. Static risk analysis detecting destructive commands & nested PowerShell/cmd invocations.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { classifyPath, type PathBoundaryPolicy } from "./path-guard.ts";

export interface GitBashProbeResult {
	available: boolean;
	path?: string;
	reason?: string;
}

export interface HostCommandAnalysis {
	risk: "low" | "high" | "blocked";
	reasons: string[];
	nestedShells: string[];
	extractedWindowsPaths: string[];
}

const DEFAULT_GIT_BASH_CANDIDATES = [
	"C:\\Program Files\\Git\\bin\\bash.exe",
	"C:\\Program Files\\Git\\usr\\bin\\bash.exe",
	"C:\\Program Files (x86)\\Git\\bin\\bash.exe",
];

/** Convert a Git Bash MSYS path (e.g. /c/Users/alice/notes) into a Windows absolute path (C:\Users\alice\notes). */
export function msysToWindowsPath(rawPath: string): string {
	const trimmed = rawPath.trim();
	const match = trimmed.match(/^\/([a-zA-Z])(?:\/(.*))?$/);
	if (!match) {
		return trimmed;
	}
	const drive = match[1].toUpperCase();
	const rest = (match[2] ?? "").replace(/\//g, "\\");
	return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
}

/** Convert a Windows absolute path (C:\Users\alice) into a Git Bash MSYS path (/c/Users/alice). */
export function windowsToMsysPath(winPath: string): string {
	const trimmed = winPath.trim();
	const match = trimmed.match(/^([a-zA-Z]):[\\/]?(.*)$/);
	if (!match) {
		return trimmed.replace(/\\/g, "/");
	}
	const drive = match[1].toLowerCase();
	const rest = match[2].replace(/\\/g, "/");
	return rest ? `/${drive}/${rest}` : `/${drive}`;
}

/**
 * Probe Windows Git Bash availability (PA-SEC-09).
 * Fail-closed when unavailable: never silently fall back to PowerShell or cmd.exe.
 */
export function detectGitBashPath(
	options: { env?: NodeJS.ProcessEnv; existsFn?: (p: string) => boolean; whereFn?: () => string | undefined } = {},
): GitBashProbeResult {
	const env = options.env ?? process.env;
	const exists = options.existsFn ?? existsSync;

	const envOverride = env.PI_GIT_BASH_PATH?.trim();
	if (envOverride) {
		if (exists(envOverride)) {
			return { available: true, path: envOverride };
		}
		return {
			available: false,
			reason: `环境变量 PI_GIT_BASH_PATH 指向的路径不存在：${envOverride}`,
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
			"未检测到 Windows Git Bash（已禁用不安全的 PowerShell 自动降级）。请安装 Git for Windows 或设置 PI_GIT_BASH_PATH。",
	};
}

/** Analyze a host Bash command for destructive operations, subshell obfuscation, and nested PowerShell/cmd calls. */
export function analyzeHostBashCommand(command: string): HostCommandAnalysis {
	const reasons: string[] = [];
	const nestedShells: string[] = [];
	let risk: "low" | "high" | "blocked" = "low";

	const trimmed = command.trim();
	if (!trimmed) {
		return { risk: "blocked", reasons: ["空命令禁止执行。"], nestedShells: [], extractedWindowsPaths: [] };
	}

	// 1. Nested Windows shell detection (powershell / pwsh / cmd) -> always high-risk and inspect inner payload
	const nestedMatches = trimmed.matchAll(/\b(powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?)\b/gi);
	for (const match of nestedMatches) {
		const shellName = match[1].toLowerCase();
		if (!nestedShells.includes(shellName)) {
			nestedShells.push(shellName);
		}
	}
	if (nestedShells.length > 0) {
		risk = "high";
		reasons.push(`检测到嵌套调用 Windows Shell（${nestedShells.join(", ")}），强制升级为高风险操作并审查内部参数。`);
		if (/(?:-enc(?:odedcommand)?|-e\s+[A-Za-z0-9+/=]{16,}|invoke-expression|\biex\b)/i.test(trimmed)) {
			risk = "blocked";
			reasons.push("检测到编码执行或动态求值参数（-EncodedCommand / Invoke-Expression），直接阻断。");
		}
	}

	// 2. Destructive / obfuscated shell constructs
	const highRiskRules: ReadonlyArray<{ regex: RegExp; reason: string; block?: boolean }> = [
		{ regex: /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/i, reason: "包含递归强制删除（rm -rf）" },
		{ regex: /\beval\b/i, reason: "包含动态求值（eval）" },
		{ regex: /\$\([^)]+\)|`[^`]+`/, reason: "包含命令替换子 shell（$(...) 或反引号）" },
		{ regex: /\bfind\b[^\n]*-exec\b/i, reason: "包含 find -exec 批量执行" },
		{ regex: /\b(?:curl|wget|invoke-webrequest|iwr)\b/i, reason: "包含宿主机网络请求命令（curl/wget/iwr）" },
		{
			regex: /\b(?:reg\s+add|reg\s+delete|bcdedit|diskpart|format\s+[a-z]:)\b/i,
			reason: "包含系统级危险修改命令",
			block: true,
		},
	];

	for (const rule of highRiskRules) {
		if (rule.regex.test(trimmed)) {
			reasons.push(rule.reason);
			if (rule.block) {
				risk = "blocked";
			} else if (risk !== "blocked") {
				risk = "high";
			}
		}
	}

	// 3. Extract MSYS and Windows absolute paths for boundary validation
	const extractedWindowsPaths: string[] = [];
	const msysRegex = /(?:^|[\s"'=])(\/[a-zA-Z](?:\/[^\s"'|;&<>]+)*)/g;
	for (const match of trimmed.matchAll(msysRegex)) {
		const winPath = msysToWindowsPath(match[1]);
		if (!extractedWindowsPaths.includes(winPath)) {
			extractedWindowsPaths.push(winPath);
		}
	}
	const winPathRegex = /(?:^|[\s"'=])([a-zA-Z]:\\[^\s"'|;&<>]+)/g;
	for (const match of trimmed.matchAll(winPathRegex)) {
		if (!extractedWindowsPaths.includes(match[1])) {
			extractedWindowsPaths.push(match[1]);
		}
	}

	return { risk, reasons, nestedShells, extractedWindowsPaths };
}

/** Validate that every MSYS or Windows path referenced in a host command stays within Layer 1 authorized zones. */
export function checkHostCommandPathBoundaries(
	command: string,
	cwd: string,
	policy: PathBoundaryPolicy,
): { allowed: boolean; violations: string[] } {
	const analysis = analyzeHostBashCommand(command);
	const violations: string[] = [];
	for (const winPath of analysis.extractedWindowsPaths) {
		const zone = classifyPath(winPath, cwd, policy);
		if (zone.kind === "unauthorized") {
			violations.push(`宿主机路径边界越权（PA-SEC-09）：转换路径 "${winPath}" 不在已授权工作区或任务目录内。`);
		}
	}
	return { allowed: violations.length === 0, violations };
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
