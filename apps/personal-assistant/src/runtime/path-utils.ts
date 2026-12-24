// Canonical Windows path normalization, project_key resolution, and Deny-list-first dual-directory write boundaries.

import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { AssistantError } from "../errors.ts";

const DRIVE_ROOT_REGEX = /^[a-z]:\/$/;
const UNC_ROOT_REGEX = /^\/\/[^/]+\/[^/]+\/?$/;
const WINDOWS_RESERVED_DEVICE_REGEX = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** Detect Windows-specific path traps: null byte, NTFS ADS colon outside drive root, or reserved device names. */
export function detectWindowsPathTrap(rawPath: string): string | null {
	if (rawPath.includes("\0")) {
		return "路径包含非法空字节 (\\0)";
	}
	const trimmed = rawPath.trim();
	const stripped = stripExtendedWindowsPrefix(trimmed);
	// Outside optional leading drive prefix like `C:`, any colon designates an NTFS Alternate Data Stream (ADS).
	const withoutDrive = /^[a-zA-Z]:/.test(stripped) ? stripped.slice(2) : stripped;
	if (withoutDrive.includes(":")) {
		return "检测到 NTFS 备用数据流 (ADS) 冒号语法，已拦截";
	}
	const segments = withoutDrive.split(/[\\/]+/).filter(Boolean);
	for (const seg of segments) {
		if (WINDOWS_RESERVED_DEVICE_REGEX.test(seg)) {
			return `路径包含 Windows 保留设备名 "${seg}"，已拦截`;
		}
	}
	return null;
}

/** Check whether a normalized path targets an auto-execution config file requiring Layer 3 escalation. */
export function isAutoExecConfigPath(normPath: string): boolean {
	return (
		/(?:^|\/)\.gitattributes$/i.test(normPath) ||
		/(?:^|\/)\.gitmodules$/i.test(normPath) ||
		/(?:^|\/)\.vscode\/tasks\.json$/i.test(normPath) ||
		/(?:^|\/)\.envrc$/i.test(normPath)
	);
}

/** Check whether a normalized path targets a `.git` directory or worktree/submodule `.git` pointer file (never `.gitignore`). */
export function isGitInternalPath(normPath: string): boolean {
	return /(?:^|\/)\.git(?:\/|$)/i.test(normPath);
}

/** Check whether a normalized path matches a simple glob pattern (`**`, `*`, `?`, case-insensitive). */
export function matchesSimpleGlob(normPath: string, pattern: string): boolean {
	const pat = pattern.trim().replace(/\\/g, "/").toLowerCase();
	if (!pat) return false;
	let regexStr = "^";
	for (let i = 0; i < pat.length; i++) {
		const ch = pat[i]!;
		if (ch === "*") {
			if (pat[i + 1] === "*") {
				if (pat[i + 2] === "/") {
					regexStr += "(?:.*/)?";
					i += 2;
				} else {
					regexStr += ".*";
					i += 1;
				}
			} else {
				regexStr += "[^/]*";
			}
		} else if (ch === "?") {
			regexStr += "[^/]";
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			regexStr += `\\${ch}`;
		} else {
			regexStr += ch;
		}
	}
	regexStr += "$";
	return new RegExp(regexStr, "i").test(normPath.toLowerCase());
}

function isProjectSensitiveCredentialFile(normPath: string): boolean {
	const base = basename(normPath).toLowerCase();
	if (base === ".env" || base.startsWith(".env.")) return true;
	return /\.(?:pem|key|p12|pfx)$/i.test(base);
}

function stripExtendedWindowsPrefix(rawPath: string): string {
	const forward = rawPath.replace(/\\/g, "/");
	if (forward.toLowerCase().startsWith("//?/unc/")) {
		return `//${forward.slice("//?/unc/".length)}`;
	}
	if (forward.toLowerCase().startsWith("//?/")) {
		return forward.slice("//?/".length);
	}
	return forward;
}

function resolveRealOrParent(absPath: string): string {
	if (existsSync(absPath)) {
		try {
			return realpathSync.native(absPath);
		} catch {
			return absPath;
		}
	}
	const pendingSegments: string[] = [];
	let current = absPath;
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) {
			break;
		}
		pendingSegments.unshift(basename(current));
		current = parent;
	}
	let resolvedBase = current;
	if (existsSync(current)) {
		try {
			resolvedBase = realpathSync.native(current);
		} catch {
			resolvedBase = current;
		}
	}
	return pendingSegments.length > 0 ? join(resolvedBase, ...pendingSegments) : resolvedBase;
}

/**
 * Single project-wide Windows path normalization function (Section 1.3):
 * 1. Resolve relative path against baseDir (or process.cwd())
 * 2. Resolve symlinks / junctions / 8.3 short names via fs.realpathSync.native (or nearest existing ancestor)
 * 3. Strip Windows extended-length prefix \\?\ (convert \\?\UNC\ to //)
 * 4. Normalize separators to '/', lowercase, and strip trailing '/' (preserving drive root like "c:/").
 */
export function normalizeWindowsPath(inputPath: string, baseDir?: string): string {
	if (inputPath.includes("\0")) {
		throw new AssistantError("SECURITY_BLOCKED", "路径包含非法空字节 (\\0)，已拒绝规范化。");
	}
	const raw = inputPath.trim();
	const strippedInput = stripExtendedWindowsPrefix(raw);
	const abs = isAbsolute(strippedInput)
		? resolve(strippedInput)
		: resolve(baseDir ? stripExtendedWindowsPrefix(baseDir) : process.cwd(), strippedInput);
	const real = resolveRealOrParent(abs);
	let norm = stripExtendedWindowsPrefix(real).replace(/\/{2,}/g, "/");
	// Restore leading double-slash for UNC paths if collapsed
	if (real.startsWith("\\\\") && !real.toLowerCase().startsWith("\\\\?\\") && !norm.startsWith("//")) {
		norm = `/${norm}`;
	} else if (real.toLowerCase().startsWith("\\\\?\\unc\\") && !norm.startsWith("//")) {
		norm = `/${norm}`;
	}
	norm = norm.toLowerCase();
	if (DRIVE_ROOT_REGEX.test(norm)) {
		return norm;
	}
	if (UNC_ROOT_REGEX.test(norm)) {
		return norm.endsWith("/") ? norm.slice(0, -1) : norm;
	}
	while (norm.length > 1 && norm.endsWith("/")) {
		norm = norm.slice(0, -1);
	}
	if (/^[a-z]:$/.test(norm)) {
		return `${norm}/`;
	}
	return norm;
}

/** Check whether targetNorm is equal to or strictly inside parentNorm (expects pre-normalized paths). */
export function isSubpathOrEqual(targetNorm: string, parentNorm: string): boolean {
	if (targetNorm === parentNorm) return true;
	const prefix = parentNorm.endsWith("/") ? parentNorm : `${parentNorm}/`;
	return targetNorm.startsWith(prefix);
}

/** Check whether normPath is a Windows drive root (e.g. "c:/") or filesystem root ("/"). */
export function isDriveOrFsRoot(normPath: string): boolean {
	return normPath === "/" || DRIVE_ROOT_REGEX.test(normPath) || UNC_ROOT_REGEX.test(normPath);
}

/** Locate the nearest enclosing Git repository root (normalized), or null if outside Git. */
export function findGitRoot(startDir: string): string | null {
	let current = resolve(stripExtendedWindowsPrefix(startDir.trim()));
	while (true) {
		if (existsSync(join(current, ".git"))) {
			return normalizeWindowsPath(current);
		}
		const parent = dirname(current);
		if (parent === current) {
			return null;
		}
		current = parent;
	}
}

export interface ProjectIdentity {
	normalizedCwd: string;
	projectKey: string | null;
	projectLabel: string | null;
	gitRoot: string | null;
}

function getSystemAndGenericDirs(env: NodeJS.ProcessEnv = process.env): {
	userProfile: string;
	appData: string;
	localAppData: string;
	assistantAppData: string;
	assistantPiAgentDir: string;
	piAgentDir: string;
	genericUserDirs: Set<string>;
	systemRoots: string[];
} {
	const rawHome = env.USERPROFILE?.trim() || homedir();
	const userProfile = normalizeWindowsPath(rawHome);
	const appData = normalizeWindowsPath(env.APPDATA?.trim() || join(rawHome, "AppData", "Roaming"));
	const localAppData = normalizeWindowsPath(env.LOCALAPPDATA?.trim() || join(rawHome, "AppData", "Local"));
	const assistantAppData = normalizeWindowsPath(join(appData, "pi-assistant"));
	const assistantPiAgentDir = normalizeWindowsPath(
		env.PI_ASSISTANT_AGENT_DIR?.trim() || join(appData, "pi-assistant", "pi-agent"),
	);
	const piAgentDir = normalizeWindowsPath(env.PI_CODING_AGENT_DIR?.trim() || join(rawHome, ".pi", "agent"));

	const genericUserDirs = new Set<string>([
		userProfile,
		normalizeWindowsPath(join(rawHome, "Desktop")),
		normalizeWindowsPath(join(rawHome, "Downloads")),
		normalizeWindowsPath(join(rawHome, "Documents")),
	]);

	const winDir = normalizeWindowsPath(env.WINDIR?.trim() || "C:\\Windows");
	const progFiles = normalizeWindowsPath(env.ProgramFiles?.trim() || "C:\\Program Files");
	const progFilesX86 = normalizeWindowsPath(env["ProgramFiles(x86)"]?.trim() || "C:\\Program Files (x86)");
	const progData = normalizeWindowsPath(env.ProgramData?.trim() || "C:\\ProgramData");

	return {
		userProfile,
		appData,
		localAppData,
		assistantAppData,
		assistantPiAgentDir,
		piAgentDir,
		genericUserDirs,
		systemRoots: [winDir, progFiles, progFilesX86, progData],
	};
}

/**
 * Compute project_key and project_label for a startup cwd (Section 1.3):
 * - null when cwd is inside assistant-workspace, a drive root, a system/AppData directory,
 *   or a non-Git generic user directory (%USERPROFILE%, Desktop, Downloads, Documents).
 * - Git repository root when cwd is inside a Git repo.
 * - Normalized cwd for concrete non-Git project subdirectories.
 */
export function computeProjectIdentity(
	cwd: string,
	workspaceRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): ProjectIdentity {
	const normCwd = normalizeWindowsPath(cwd);
	const normWs = normalizeWindowsPath(workspaceRoot);
	const sys = getSystemAndGenericDirs(env);

	// Inside assistant-workspace or drive/system/AppData roots -> always project_key = null
	if (
		isSubpathOrEqual(normCwd, normWs) ||
		isDriveOrFsRoot(normCwd) ||
		isSubpathOrEqual(normCwd, sys.appData) ||
		isSubpathOrEqual(normCwd, sys.localAppData) ||
		sys.systemRoots.some((root) => isSubpathOrEqual(normCwd, root))
	) {
		return { normalizedCwd: normCwd, projectKey: null, projectLabel: null, gitRoot: null };
	}

	const gitRoot = findGitRoot(cwd);
	if (gitRoot && !isSubpathOrEqual(gitRoot, normWs) && !isDriveOrFsRoot(gitRoot)) {
		const label = basename(gitRoot) || null;
		return { normalizedCwd: normCwd, projectKey: gitRoot, projectLabel: label, gitRoot };
	}

	// Non-Git generic user directories (%USERPROFILE%, Desktop, Downloads, Documents)
	if (sys.genericUserDirs.has(normCwd)) {
		return { normalizedCwd: normCwd, projectKey: null, projectLabel: null, gitRoot: null };
	}

	const label = basename(normCwd) || null;
	return { normalizedCwd: normCwd, projectKey: normCwd, projectLabel: label, gitRoot: null };
}

/**
 * Determine whether cwd is a high-risk startup directory where automatic subtree write permission is withheld:
 * drive roots, Windows system directories, %USERPROFILE%, %APPDATA%, or assistant-workspace itself and any ancestor of it.
 */
export function isHighRiskCwd(
	cwd: string,
	workspaceRoot: string,
	env: NodeJS.ProcessEnv = process.env,
): { highRisk: boolean; reason?: string } {
	const normCwd = normalizeWindowsPath(cwd);
	const normWs = normalizeWindowsPath(workspaceRoot);
	const sys = getSystemAndGenericDirs(env);

	if (isDriveOrFsRoot(normCwd)) {
		return { highRisk: true, reason: "启动目录为盘符根目录，不自动授予整盘可写权限" };
	}
	if (normCwd === normWs) {
		return { highRisk: true, reason: "启动目录为助理主工作区根目录，仅开放受控笔记/经验子区写入" };
	}
	if (isSubpathOrEqual(normWs, normCwd)) {
		return { highRisk: true, reason: "启动目录包含助理主工作区（为其祖先目录），禁止自动授予整子树写权限" };
	}
	if (normCwd === sys.userProfile) {
		return { highRisk: true, reason: "启动目录为用户主目录 %USERPROFILE%，写入需升级人工授权" };
	}
	if (isSubpathOrEqual(normCwd, sys.appData) || isSubpathOrEqual(normCwd, sys.localAppData)) {
		return { highRisk: true, reason: "启动目录位于 AppData 系统配置区，写入需升级人工授权" };
	}
	if (sys.systemRoots.some((root) => isSubpathOrEqual(normCwd, root))) {
		return { highRisk: true, reason: "启动目录位于操作系统目录，写入需升级人工授权" };
	}
	return { highRisk: false };
}

export interface BoundaryContext {
	cwd: string;
	workspaceRoot: string;
	env?: NodeJS.ProcessEnv;
	/** Global config `security.extraReadDenyGlobs` (workspace cannot override). */
	extraReadDenyGlobs?: readonly string[];
	/** Global config `security.trustedRawDocDirs` (relative to workspace or absolute). */
	trustedRawDocDirs?: readonly string[];
	/** Allow 1B `fetch_url(saveTo)` controlled download strictly inside `evidence/raw_docs/inbox/`. */
	allowControlledInboxDownload?: boolean;
}

export type WriteBoundaryDecision =
	| { kind: "allow_cwd"; normalizedPath: string; autoExecConfig?: boolean }
	| { kind: "allow_notes"; normalizedPath: string; relativeToWorkspace: string }
	| { kind: "allow_inbox_download"; normalizedPath: string; relativeToWorkspace: string }
	| { kind: "require_diff_approval"; zone: "experience"; normalizedPath: string; relativeToWorkspace: string }
	| { kind: "require_layer3_approval"; normalizedPath: string; reason: string }
	| { kind: "deny"; code: "PATH_OUT_OF_BOUNDS" | "SECURITY_BLOCKED"; normalizedPath: string; reason: string };

export type ReadBoundaryDecision =
	| {
			kind: "allow";
			zone: "cwd" | "notes" | "experience" | "raw_docs" | "artifacts" | "skills" | "prompts";
			normalizedPath: string;
			triggersExternalSource: boolean;
			triggersTaint: boolean;
	  }
	| { kind: "require_layer3_approval"; normalizedPath: string; reason: string; triggersTaint: true }
	| { kind: "deny"; code: "PATH_OUT_OF_BOUNDS" | "SECURITY_BLOCKED"; normalizedPath: string; reason: string };

function getPermanentReadDenyGlobs(
	sys: ReturnType<typeof getSystemAndGenericDirs>,
	extraGlobs: readonly string[] = [],
): string[] {
	const u = sys.userProfile;
	const a = sys.appData;
	const l = sys.localAppData;
	return [
		`${sys.assistantAppData}/credentials.dat`,
		`${sys.assistantPiAgentDir}/auth.json`,
		`${sys.piAgentDir}/auth.json`,
		`${u}/.ssh/**`,
		`${u}/.aws/**`,
		`${u}/.azure/**`,
		`${a}/gcloud/**`,
		`${u}/.gnupg/**`,
		`${u}/.kube/**`,
		`${u}/.docker/config.json`,
		`${u}/.git-credentials`,
		`${u}/.npmrc`,
		`${u}/.pypirc`,
		`${u}/.netrc`,
		`${u}/.config/gh/hosts.yml`,
		`${u}/.cargo/credentials*`,
		`${u}/.m2/settings.xml`,
		`${u}/.gradle/gradle.properties`,
		`${u}/.terraform.d/credentials.tfrc.json`,
		`${u}/.vault-token`,
		`${a}/microsoft/windows/powershell/psreadline/consolehost_history.txt`,
		`**/*.kdbx`,
		`${u}/.claude/**`,
		`${u}/.codex/**`,
		`${u}/.gemini/**`,
		`${l}/google/chrome/user data/*/login data`,
		`${l}/google/chrome/user data/*/cookies`,
		`${l}/google/chrome/user data/local state`,
		`${l}/microsoft/edge/user data/*/login data`,
		`${l}/microsoft/edge/user data/*/cookies`,
		`${l}/microsoft/edge/user data/local state`,
		`${a}/mozilla/firefox/profiles/*/logins.json`,
		`${a}/mozilla/firefox/profiles/*/key4.db`,
		`${a}/microsoft/protect/**`,
		`${a}/microsoft/credentials/**`,
		`${l}/microsoft/credentials/**`,
		`${l}/microsoft/vault/**`,
		...extraGlobs,
	];
}

function getCriticalHardlinkRedlineFiles(sys: ReturnType<typeof getSystemAndGenericDirs>): string[] {
	const u = sys.userProfile;
	return [
		`${sys.assistantAppData}/credentials.dat`,
		`${sys.assistantPiAgentDir}/auth.json`,
		`${sys.piAgentDir}/auth.json`,
		`${u}/.ssh/id_rsa`,
		`${u}/.ssh/id_ed25519`,
		`${u}/.git-credentials`,
		`${u}/.npmrc`,
		`${u}/.pypirc`,
		`${u}/.netrc`,
		`${u}/.aws/credentials`,
		`${u}/.kube/config`,
		`${u}/.docker/config.json`,
	];
}

function matchesRedlineHardlinkAlias(normTarget: string, sys: ReturnType<typeof getSystemAndGenericDirs>): boolean {
	try {
		if (!existsSync(normTarget)) return false;
		const targetStat = statSync(normTarget, { bigint: true });
		if (targetStat.nlink <= 1n) return false;
		for (const critical of getCriticalHardlinkRedlineFiles(sys)) {
			if (!existsSync(critical)) continue;
			try {
				const critStat = statSync(critical, { bigint: true });
				if (critStat.dev === targetStat.dev && critStat.ino === targetStat.ino) {
					return true;
				}
			} catch {
				// Ignore unreadable critical file
			}
		}
	} catch {
		return false;
	}
	return false;
}

/** Check whether a normalized path hits Layer 1 permanent forbidden-read redline (never approvable). */
export function isPermanentReadDenyPath(
	targetPath: string,
	context: Pick<BoundaryContext, "cwd" | "env" | "extraReadDenyGlobs">,
): boolean {
	if (detectWindowsPathTrap(targetPath)) return true;
	const normTarget = normalizeWindowsPath(targetPath, context.cwd);
	const sys = getSystemAndGenericDirs(context.env);
	const globs = getPermanentReadDenyGlobs(sys, context.extraReadDenyGlobs);
	if (globs.some((g) => matchesSimpleGlob(normTarget, g))) return true;
	if (matchesRedlineHardlinkAlias(normTarget, sys)) return true;
	return false;
}

/** Check whether a normalized path inside `evidence/raw_docs/` belongs to global `security.trustedRawDocDirs`. */
export function isTrustedRawDocPath(
	normTarget: string,
	workspaceRoot: string,
	trustedRawDocDirs: readonly string[] = [],
): boolean {
	if (trustedRawDocDirs.length === 0) return false;
	const normWs = normalizeWindowsPath(workspaceRoot);
	for (const rawDir of trustedRawDocDirs) {
		const trimmed = rawDir.trim();
		if (!trimmed) continue;
		const abs = isAbsolute(trimmed) ? trimmed : join(normWs, trimmed);
		const normDir = normalizeWindowsPath(abs);
		if (isSubpathOrEqual(normDir, `${normWs}/evidence/raw_docs`) && isSubpathOrEqual(normTarget, normDir)) {
			return true;
		}
	}
	return false;
}

/**
 * Evaluate write/edit/fs_manage boundary for regular model file tools with Hard Deny-list absolute priority (Section 1.3 & 4.3.1).
 */
export function evaluateWriteBoundary(targetPath: string, context: BoundaryContext): WriteBoundaryDecision {
	const trap = detectWindowsPathTrap(targetPath);
	if (trap) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: targetPath,
			reason: `硬性 Deny-list（Windows 路径陷阱）：${trap}。`,
		};
	}

	const normTarget = normalizeWindowsPath(targetPath, context.cwd);
	const normWs = normalizeWindowsPath(context.workspaceRoot);
	const normCwd = normalizeWindowsPath(context.cwd);
	const sys = getSystemAndGenericDirs(context.env);

	// 1. Hard Deny-list (ABSOLUTE PRIORITY over cwd Allow-list!)
	// Seals ALL `**/.git` (dirs & worktree/submodule pointer files) and `**/.git/**` without hitting `.gitignore`!
	if (
		isGitInternalPath(normTarget) ||
		/(?:^|\/)\.pi(?:\/|$)/i.test(normTarget) ||
		/(?:^|\/)\.vscode\/(?:tasks|settings|launch|extensions)\.json$/i.test(normTarget) ||
		/(?:^|\/)\.env(?:\.[^/]+)?$/i.test(normTarget)
	) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason:
				"硬性 Deny-list：禁止模型工具直接写入 **/.git 与 **/.git/**、.pi/、.vscode/ 敏感配置或 .env* 环境变量文件。",
		};
	}
	if (isPermanentReadDenyPath(normTarget, context)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：禁止模型工具直接写入永久敏感红线目录（如 ~/.ssh、~/.aws、浏览器凭证库或系统目录）。",
		};
	}
	if (isSubpathOrEqual(normTarget, sys.assistantAppData)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：禁止模型工具直接写入 %APPDATA%\\pi-assistant 系统配置、mcp.json 与 DPAPI 凭证目录。",
		};
	}
	if (
		normTarget === `${sys.piAgentDir}/trust.json` ||
		normTarget === `${sys.piAgentDir}/auth.json` ||
		normTarget === `${sys.assistantPiAgentDir}/trust.json` ||
		normTarget === `${sys.assistantPiAgentDir}/auth.json`
	) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：禁止模型工具直接写入 pi 信任根或认证文件。",
		};
	}
	if (normTarget === `${normWs}/assistant.config.json`) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：禁止模型工具修改工作区配置文件 assistant.config.json。",
		};
	}
	if (
		context.allowControlledInboxDownload &&
		isSubpathOrEqual(normTarget, `${normWs}/evidence/raw_docs/inbox`) &&
		normTarget !== `${normWs}/evidence/raw_docs/inbox`
	) {
		const rel = relative(normWs, normTarget).replace(/\\/g, "/");
		return { kind: "allow_inbox_download", normalizedPath: normTarget, relativeToWorkspace: rel };
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/evidence`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：evidence/ 原始证据区严格只读（仅 1B fetch_url(saveTo) 受控下载允许写入 inbox/）。",
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/state`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：state/ 运行态与写锁目录禁止模型工具直接访问。",
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/index`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：index/ 纯派生索引区禁止模型工具直接写入。",
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/.git`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：禁止直接改写 knowledge/.git 仓库内部文件。",
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/memory`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：knowledge/memory/ 仅允许经受控记忆管道或 profile_revoke / /memory 命令维护。",
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/skills`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：knowledge/skills/ 禁止模型常规工具直写，须经人工命令或 /evolve 更新。",
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/prompts`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：knowledge/prompts/ 自定义命令模板禁止模型常规工具直写。",
		};
	}

	// 2. Workspace controlled knowledge zones (notes/ and experience/)
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/notes`) && normTarget !== `${normWs}/knowledge/notes`) {
		const rel = relative(normWs, normTarget).replace(/\\/g, "/");
		return {
			kind: "allow_notes",
			normalizedPath: normTarget,
			relativeToWorkspace: rel,
		};
	}
	if (
		isSubpathOrEqual(normTarget, `${normWs}/knowledge/experience`) &&
		normTarget !== `${normWs}/knowledge/experience`
	) {
		const rel = relative(normWs, normTarget).replace(/\\/g, "/");
		return {
			kind: "require_diff_approval",
			zone: "experience",
			normalizedPath: normTarget,
			relativeToWorkspace: rel,
		};
	}
	if (isSubpathOrEqual(normTarget, normWs)) {
		return {
			kind: "deny",
			code: "PATH_OUT_OF_BOUNDS",
			normalizedPath: normTarget,
			reason: "助理主工作区内仅允许受控写入 knowledge/notes/ 与 knowledge/experience/。",
		};
	}

	// 3. Current task directory (cwd) evaluation with high-risk startup downgrade
	if (isSubpathOrEqual(normTarget, normCwd)) {
		const highRisk = isHighRiskCwd(context.cwd, context.workspaceRoot, context.env);
		if (highRisk.highRisk) {
			return {
				kind: "require_layer3_approval",
				normalizedPath: normTarget,
				reason: highRisk.reason ?? "高危启动目录写入需升级层 3 人工授权",
			};
		}
		if (isAutoExecConfigPath(normTarget)) {
			return {
				kind: "require_layer3_approval",
				normalizedPath: normTarget,
				reason: "目标文件为自动执行配置（.gitattributes/.gitmodules/.vscode/tasks.json/.envrc），强制升级层 3 确认",
			};
		}
		return {
			kind: "allow_cwd",
			normalizedPath: normTarget,
		};
	}

	// 4. Outside both workspace legal zones and cwd -> PATH_OUT_OF_BOUNDS
	return {
		kind: "deny",
		code: "PATH_OUT_OF_BOUNDS",
		normalizedPath: normTarget,
		reason: `路径越出当前受控工作目录（${normCwd}）与知识库允许区。`,
	};
}

/**
 * Evaluate 4-tier read boundary for model file tools (Section 4.3.1):
 * - Tier 1: Permanent forbidden-read redlines (never approvable, SECURITY_BLOCKED) + Windows traps + hardlink aliases
 * - Tier 2: Internal runtime-only zones (state/, index/, any .git dir, evidence/sessions|traces|feedback, knowledge/memory/)
 * - Tier 3: Default readable allowlist (0 popups; excludes project sensitive `.env`/`.pem`/`.key`/`.p12`/`.pfx`)
 * - Tier 4: Out-of-bounds normal paths, project sensitive files, and high-risk cwd paths -> require_layer3_approval (Headless -> PATH_OUT_OF_BOUNDS).
 */
export function evaluateReadBoundary(targetPath: string, context: BoundaryContext): ReadBoundaryDecision {
	const trap = detectWindowsPathTrap(targetPath);
	if (trap) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: targetPath,
			reason: `安全红线（Windows 路径陷阱）：${trap}。`,
		};
	}

	const normTarget = normalizeWindowsPath(targetPath, context.cwd);
	const normWs = normalizeWindowsPath(context.workspaceRoot);
	const normCwd = normalizeWindowsPath(context.cwd);
	const sys = getSystemAndGenericDirs(context.env);

	// Tier 1: Permanent forbidden-read redlines (absolute deny, NEVER approvable)
	const denyGlobs = getPermanentReadDenyGlobs(sys, context.extraReadDenyGlobs);
	if (denyGlobs.some((g) => matchesSimpleGlob(normTarget, g))) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "永久禁读红线（层 1）：禁止读取凭证、私钥、浏览器登录库或全局受限规则匹配文件。",
		};
	}
	if (matchesRedlineHardlinkAlias(normTarget, sys)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "永久禁读红线（层 1）：检测到目标文件为关键凭证文件的硬链接别名。",
		};
	}

	// Tier 2: Internal runtime-only zones (must use dedicated tools/commands)
	if (isGitInternalPath(normTarget)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "内部专有区（层 1）：禁止常规文件工具直读 .git 内部数据，请使用 host_git。",
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/state`) || isSubpathOrEqual(normTarget, `${normWs}/index`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "内部专有区（层 1）：运行态 state/ 与纯派生 index/ 数据库禁止模型文件工具直接读取。",
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/memory`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "内部专有区（层 1）：knowledge/memory/ 禁止常规文件工具直读，请使用 memory_search / memory_get。",
		};
	}
	if (
		isSubpathOrEqual(normTarget, `${normWs}/evidence/raw_docs`) ||
		isSubpathOrEqual(normTarget, `${normWs}/evidence/parsed_cache`)
	) {
		const isTrusted = isTrustedRawDocPath(normTarget, context.workspaceRoot, context.trustedRawDocDirs);
		return {
			kind: "allow",
			zone: "raw_docs",
			normalizedPath: normTarget,
			triggersExternalSource: !isTrusted,
			triggersTaint: !isTrusted,
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/evidence/artifacts`)) {
		return {
			kind: "allow",
			zone: "artifacts",
			normalizedPath: normTarget,
			triggersExternalSource: true,
			triggersTaint: true,
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/evidence`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason:
				"内部专有区（层 1）：evidence/ 下仅开放 raw_docs/ 与 artifacts/ 供模型只读，会话轨迹请使用 search_session_history / memory_get。",
		};
	}

	// Tier 3: Workspace readable allowlist
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/notes`)) {
		return {
			kind: "allow",
			zone: "notes",
			normalizedPath: normTarget,
			triggersExternalSource: false,
			triggersTaint: false,
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/experience`)) {
		return {
			kind: "allow",
			zone: "experience",
			normalizedPath: normTarget,
			triggersExternalSource: false,
			triggersTaint: false,
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/skills`)) {
		return {
			kind: "allow",
			zone: "skills",
			normalizedPath: normTarget,
			triggersExternalSource: false,
			triggersTaint: false,
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/prompts`)) {
		return {
			kind: "allow",
			zone: "prompts",
			normalizedPath: normTarget,
			triggersExternalSource: false,
			triggersTaint: false,
		};
	}

	// Project sensitive files always drop to Tier 4 confirmation (even inside non-high-risk cwd)
	if (isProjectSensitiveCredentialFile(normTarget)) {
		return {
			kind: "require_layer3_approval",
			normalizedPath: normTarget,
			reason: "目标为项目敏感凭据文件（.env/.pem/.key/.p12/.pfx），已降入第 4 档需单次人工确认后方可读取。",
			triggersTaint: true,
		};
	}

	// cwd read check (high-risk startup dir drops cwd reads outside workspace allowlist to Tier 4)
	if (isSubpathOrEqual(normTarget, normCwd)) {
		const highRisk = isHighRiskCwd(context.cwd, context.workspaceRoot, context.env);
		if (highRisk.highRisk) {
			return {
				kind: "require_layer3_approval",
				normalizedPath: normTarget,
				reason: `高危启动目录读取（${highRisk.reason ?? "受限目录"}），需单次人工确认后方可读取。`,
				triggersTaint: true,
			};
		}
		return {
			kind: "allow",
			zone: "cwd",
			normalizedPath: normTarget,
			triggersExternalSource: true,
			triggersTaint: false,
		};
	}

	// Tier 4: Out-of-bounds normal local host path (interactive -> single-path Layer 3 confirm, Headless -> PATH_OUT_OF_BOUNDS)
	return {
		kind: "require_layer3_approval",
		normalizedPath: normTarget,
		reason: `读取路径越出当前受控目录（${normCwd}）与工作区只读范围，需单次人工确认。`,
		triggersTaint: true,
	};
}
