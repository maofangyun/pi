// Canonical Windows path normalization, project_key resolution, and Deny-list-first dual-directory write boundaries.

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const DRIVE_ROOT_REGEX = /^[a-z]:\/$/;
const UNC_ROOT_REGEX = /^\/\/[^/]+\/[^/]+\/?$/;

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
	piAgentDir: string;
	genericUserDirs: Set<string>;
	systemRoots: string[];
} {
	const rawHome = env.USERPROFILE?.trim() || homedir();
	const userProfile = normalizeWindowsPath(rawHome);
	const appData = normalizeWindowsPath(env.APPDATA?.trim() || join(rawHome, "AppData", "Roaming"));
	const localAppData = normalizeWindowsPath(env.LOCALAPPDATA?.trim() || join(rawHome, "AppData", "Local"));
	const assistantAppData = normalizeWindowsPath(join(appData, "pi-assistant"));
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
}

export type WriteBoundaryDecision =
	| { kind: "allow_cwd"; normalizedPath: string }
	| { kind: "allow_notes"; normalizedPath: string; relativeToWorkspace: string }
	| { kind: "require_diff_approval"; zone: "experience"; normalizedPath: string; relativeToWorkspace: string }
	| { kind: "require_layer3_approval"; normalizedPath: string; reason: string }
	| { kind: "deny"; code: "PATH_OUT_OF_BOUNDS" | "SECURITY_BLOCKED"; normalizedPath: string; reason: string };

export type ReadBoundaryDecision =
	| {
			kind: "allow";
			zone: "cwd" | "notes" | "experience" | "raw_docs" | "artifacts" | "skills" | "prompts" | "memory_readonly";
			normalizedPath: string;
			triggersExternalSource: boolean;
	  }
	| { kind: "deny"; code: "PATH_OUT_OF_BOUNDS" | "SECURITY_BLOCKED"; normalizedPath: string; reason: string };

/**
 * Evaluate write/edit/delete boundary for regular model file tools with Hard Deny-list absolute priority (Section 1.3).
 */
export function evaluateWriteBoundary(targetPath: string, context: BoundaryContext): WriteBoundaryDecision {
	const normTarget = normalizeWindowsPath(targetPath, context.cwd);
	const normWs = normalizeWindowsPath(context.workspaceRoot);
	const normCwd = normalizeWindowsPath(context.cwd);
	const sys = getSystemAndGenericDirs(context.env);

	// 1. Hard Deny-list (ABSOLUTE PRIORITY over cwd Allow-list!)
	if (
		/(?:^|\/)\.git\/(?:hooks(?:\/|$)|config$)/i.test(normTarget) ||
		/(?:^|\/)\.pi(?:\/|$)/i.test(normTarget) ||
		/(?:^|\/)\.vscode\/(?:tasks|settings|launch|extensions)\.json$/i.test(normTarget) ||
		/(?:^|\/)\.env(?:\.[^/]+)?$/i.test(normTarget)
	) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason:
				"硬性 Deny-list：禁止模型工具直接写入仓库钩子/配置 (.git/hooks, .git/config)、.pi/、.vscode/ 敏感配置或 .env* 环境变量文件。",
		};
	}
	if (isSubpathOrEqual(normTarget, sys.assistantAppData)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：禁止模型工具直接写入 %APPDATA%\\pi-assistant 系统配置与 DPAPI 凭证目录。",
		};
	}
	if (normTarget === `${sys.piAgentDir}/trust.json` || normTarget === `${sys.piAgentDir}/auth.json`) {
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
	if (isSubpathOrEqual(normTarget, `${normWs}/evidence`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "硬性 Deny-list：evidence/ 原始证据区严格只读，禁止模型写入、覆盖或删除。",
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
 * Evaluate read boundary for model file tools (Section 1.1 & Table 1.1):
 * Blocks reading DPAPI credentials, state/, index/, and evidence/{traces,feedback,sessions}.
 */
export function evaluateReadBoundary(targetPath: string, context: BoundaryContext): ReadBoundaryDecision {
	const normTarget = normalizeWindowsPath(targetPath, context.cwd);
	const normWs = normalizeWindowsPath(context.workspaceRoot);
	const normCwd = normalizeWindowsPath(context.cwd);
	const sys = getSystemAndGenericDirs(context.env);

	if (normTarget === `${sys.assistantAppData}/credentials.dat` || normTarget === `${sys.piAgentDir}/auth.json`) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "安全红线：禁止读取加密凭证文件或认证密钥文件。",
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/state`) || isSubpathOrEqual(normTarget, `${normWs}/index`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason: "运行态 state/ 与纯派生 index/ 数据库禁止模型文件工具直接读取。",
		};
	}
	if (
		isSubpathOrEqual(normTarget, `${normWs}/evidence/raw_docs`) ||
		isSubpathOrEqual(normTarget, `${normWs}/evidence/parsed_cache`)
	) {
		return { kind: "allow", zone: "raw_docs", normalizedPath: normTarget, triggersExternalSource: true };
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/evidence/artifacts`)) {
		return { kind: "allow", zone: "artifacts", normalizedPath: normTarget, triggersExternalSource: true };
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/evidence`)) {
		return {
			kind: "deny",
			code: "SECURITY_BLOCKED",
			normalizedPath: normTarget,
			reason:
				"evidence/ 下仅开放 raw_docs/ 与 artifacts/ 供模型只读，会话轨迹请使用 search_session_history / memory_get。",
		};
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/notes`)) {
		return { kind: "allow", zone: "notes", normalizedPath: normTarget, triggersExternalSource: false };
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/experience`)) {
		return { kind: "allow", zone: "experience", normalizedPath: normTarget, triggersExternalSource: false };
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/skills`)) {
		return { kind: "allow", zone: "skills", normalizedPath: normTarget, triggersExternalSource: false };
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/prompts`)) {
		return { kind: "allow", zone: "prompts", normalizedPath: normTarget, triggersExternalSource: false };
	}
	if (isSubpathOrEqual(normTarget, `${normWs}/knowledge/memory`)) {
		return { kind: "allow", zone: "memory_readonly", normalizedPath: normTarget, triggersExternalSource: false };
	}
	if (isSubpathOrEqual(normTarget, normCwd)) {
		return { kind: "allow", zone: "cwd", normalizedPath: normTarget, triggersExternalSource: true };
	}

	return {
		kind: "deny",
		code: "PATH_OUT_OF_BOUNDS",
		normalizedPath: normTarget,
		reason: `读取路径越出当前受控目录（${normCwd}）与工作区只读范围。`,
	};
}
