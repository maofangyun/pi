// Layer 1 execution security (Section 4.3.1):
// - 4-tier read boundary & Hard Deny-list-first write boundary (fixes prior evidence/sessions|traces|feedback bypass!)
// - Safe thin wrappers for `ls`, `find`, `grep` (filtering `.git`, permanent redlines, out-of-bounds symlinks; grep wraps execute())
// - `read` non-text format short-circuit guidance (`.pdf`/`.docx`/`.xlsx`/`.pptx`).

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import {
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { AssistantRuntime } from "../extension.ts";
import {
	evaluateReadBoundary,
	evaluateWriteBoundary,
	isGitInternalPath,
	isPermanentReadDenyPath,
	isSubpathOrEqual,
	normalizeWindowsPath,
} from "../runtime/path-utils.ts";
import { type HitlAuditStore, requestHumanApproval, SECURITY_POLICY_VERSION } from "../tools/hitl.ts";
import type { WorkspacePaths } from "../workspace.ts";
import type { SidecarCircuitBreaker } from "./sidecar.ts";

export type PathZone =
	| { kind: "read_only"; zoneName: string; resolvedPath: string }
	| { kind: "controlled_rw"; scope: "knowledge" | "notes" | "artifacts" | "skills" | "task_dir"; resolvedPath: string }
	| { kind: "unauthorized"; reason: string; resolvedPath: string };

export interface PathBoundaryPolicy {
	readOnlyDirs: Array<{ name: string; path: string }>;
	controlledRwDirs: Array<{ scope: "knowledge" | "notes" | "artifacts" | "skills" | "task_dir"; path: string }>;
}

export type PathAccessDecision = { allowed: true; zone: PathZone } | { allowed: false; zone: PathZone; reason: string };

const READ_TOOLS = new Set(["read", "grep", "find", "ls", "analyze_visual"]);
const MUTATION_TOOLS = new Set(["write", "edit", "fs_manage"]);
const NON_TEXT_BINARY_EXTS = new Set([".pdf", ".docx", ".xlsx", ".pptx", ".doc", ".xls", ".ppt"]);

/** Build legacy 3-zone policy descriptor (strictly EXCLUDES internal evidence/sessions|traces|feedback!). */
export function createPathBoundaryPolicy(
	workspace: WorkspacePaths,
	authorizedTaskDirs: readonly string[] = [],
): PathBoundaryPolicy {
	return {
		readOnlyDirs: [
			{ name: "evidence/raw_docs", path: resolve(workspace.rawDocsDir) },
			{ name: "evidence/parsed_cache", path: resolve(workspace.parsedCacheDir) },
		],
		controlledRwDirs: [
			{ scope: "knowledge", path: resolve(workspace.knowledgeDir) },
			{ scope: "notes", path: resolve(workspace.notesDir) },
			{ scope: "artifacts", path: resolve(workspace.artifactsDir) },
			{ scope: "skills", path: resolve(workspace.skillsDir) },
			...authorizedTaskDirs.map((dir) => ({ scope: "task_dir" as const, path: resolve(dir) })),
		],
	};
}

/** Normalize a raw path relative to cwd and classify it into read_only, controlled_rw, or unauthorized. */
export function classifyPath(rawPath: string, cwd: string, policy: PathBoundaryPolicy): PathZone {
	if (rawPath.includes("\0")) {
		return { kind: "unauthorized", reason: "路径包含非法空字节 (\\0)", resolvedPath: rawPath };
	}
	const trimmed = rawPath.trim();
	const resolvedPath = resolve(isAbsolute(trimmed) ? trimmed : join(cwd, trimmed));

	for (const ro of policy.readOnlyDirs) {
		if (isPathWithin(resolvedPath, ro.path)) {
			return { kind: "read_only", zoneName: ro.name, resolvedPath };
		}
	}
	for (const rw of policy.controlledRwDirs) {
		if (isPathWithin(resolvedPath, rw.path)) {
			return { kind: "controlled_rw", scope: rw.scope, resolvedPath };
		}
	}
	return {
		kind: "unauthorized",
		reason: `目标路径 "${resolvedPath}" 不在已授权工作区或任务目录边界内（默认拒绝宿主机未授权区域）`,
		resolvedPath,
	};
}

/** Evaluate whether a specific tool is permitted to access rawPath under the 3-zone policy descriptor. */
export function checkFileToolAccess(
	toolName: string,
	rawPath: string,
	cwd: string,
	policy: PathBoundaryPolicy,
): PathAccessDecision {
	const zone = classifyPath(rawPath, cwd, policy);
	if (MUTATION_TOOLS.has(toolName)) {
		if (zone.kind === "read_only") {
			return {
				allowed: false,
				zone,
				reason: `层 1 安全拦截：禁止工具 "${toolName}" 修改只读证据区 "${zone.zoneName}"（${zone.resolvedPath}）。`,
			};
		}
		if (zone.kind === "unauthorized") {
			return {
				allowed: false,
				zone,
				reason: `层 1 安全拦截：禁止工具 "${toolName}" 写入未授权宿主机路径（${zone.reason}）。`,
			};
		}
		return { allowed: true, zone };
	}
	if (READ_TOOLS.has(toolName) && zone.kind === "unauthorized") {
		return {
			allowed: false,
			zone,
			reason: `层 1 安全拦截：禁止工具 "${toolName}" 读取未授权路径（${zone.reason}）。`,
		};
	}
	return { allowed: true, zone };
}

/** Extract the target path argument from a file/visual tool call input, if any. */
export function extractToolTargetPath(toolName: string, input: Record<string, unknown>): string | undefined {
	if (toolName === "analyze_visual" && typeof input.file_path === "string") {
		return input.file_path;
	}
	if (typeof input.path === "string" && input.path.trim().length > 0) {
		return input.path;
	}
	if (toolName === "ls" || toolName === "find" || toolName === "grep") {
		return ".";
	}
	return undefined;
}

/** Check whether a filesystem entry (following symlinks safely via realpath) is safe to expose in ls/find/grep. */
function isEntrySafeToExpose(
	candidatePath: string,
	baseRoot: string,
	workspaceRoot: string,
	extraReadDenyGlobs: readonly string[] = [],
): boolean {
	try {
		const normRaw = candidatePath.replace(/\\/g, "/");
		if (isGitInternalPath(normRaw)) return false;
		const lst = lstatSync(candidatePath);
		const targetReal = lst.isSymbolicLink() ? realpathSync.native(candidatePath) : candidatePath;
		const normReal = normalizeWindowsPath(targetReal);
		if (isGitInternalPath(normReal)) return false;
		if (isPermanentReadDenyPath(targetReal, { cwd: baseRoot, extraReadDenyGlobs })) return false;
		// Prevent symlink escapes outside allowed baseRoot or workspaceRoot!
		const normBase = normalizeWindowsPath(baseRoot);
		const normWs = normalizeWindowsPath(workspaceRoot);
		if (lst.isSymbolicLink() && !isSubpathOrEqual(normReal, normBase) && !isSubpathOrEqual(normReal, normWs)) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

/** Build non-text binary file short-circuit routing guidance for `read` (Section 4.1.1). */
export function getNonTextReadShortCircuitMessage(
	targetPath: string,
	cwd: string,
	workspaceRoot: string,
): string | null {
	const ext = extname(targetPath).toLowerCase();
	if (!NON_TEXT_BINARY_EXTS.has(ext)) return null;
	const normTarget = normalizeWindowsPath(targetPath, cwd);
	const normWs = normalizeWindowsPath(workspaceRoot);
	const inRawDocs = isSubpathOrEqual(normTarget, `${normWs}/evidence/raw_docs`);
	if (ext === ".pdf") {
		if (inRawDocs) {
			return `read 仅支持纯文本文件（已短路拒绝返回 PDF 二进制乱码）。该文件位于 evidence/raw_docs/，请改用 search_knowledge 工具检索其内容，或用 analyze_visual 查看特定扫描页/图表（1B）。`;
		}
		return `read 仅支持纯文本文件（已短路拒绝返回 PDF 二进制乱码）。外部 PDF 请经「数据处理 Skill」调用 scripts/parse_pdf.py 按页提取文本，或用 analyze_visual 解读扫描页/图表（1B）。`;
	}
	return `read 仅支持纯文本文件（已短路拒绝返回 ${ext} 二进制乱码）。${inRawDocs ? "若已入库请改用 search_knowledge；" : ""}外部 Office 文档请经「数据处理 Skill」使用受控 Python 脚本读取解析。`;
}

/**
 * Register safe thin wrappers for `ls`, `find`, `grep`, and `read` (zero changes to `packages/*`).
 */
export function registerSafeDiscoveryTools(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	options: {
		onTaint?: (source: string, reason?: string) => void;
		onWaitStateChange?: (state: "waiting_for_approval" | "running", reason: string) => void;
	} = {},
): void {
	const defaultCwd = process.cwd();
	const wsRoot = runtime.workspace.root;
	const extraGlobs = runtime.config.security.extraReadDenyGlobs;

	// 1. Safe `read` wrapper: short-circuit binary PDF/Office docs before returning binary garbage
	const baseRead = createReadToolDefinition(defaultCwd);
	pi.registerTool({
		...baseRead,
		executionMode: "parallel",
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const effectiveCwd = ctx?.cwd ?? defaultCwd;
			const shortMsg = getNonTextReadShortCircuitMessage(params.path, effectiveCwd, wsRoot);
			if (shortMsg) {
				return {
					content: [{ type: "text", text: shortMsg }],
					details: undefined,
				};
			}
			const inner = createReadToolDefinition(effectiveCwd);
			return inner.execute(toolCallId, params, signal, onUpdate, ctx);
		},
	});

	// 2. Safe `ls` wrapper via `createLsToolDefinition(cwd, { operations })`
	const baseLs = createLsToolDefinition(defaultCwd);
	pi.registerTool({
		...baseLs,
		executionMode: "parallel",
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const effectiveCwd = ctx?.cwd ?? defaultCwd;
			const safeLs = createLsToolDefinition(effectiveCwd, {
				operations: {
					exists: (p) => existsSync(p) && isEntrySafeToExpose(p, effectiveCwd, wsRoot, extraGlobs),
					stat: (p) => statSync(p),
					readdir: (dir) =>
						readdirSync(dir).filter((name) =>
							isEntrySafeToExpose(join(dir, name), effectiveCwd, wsRoot, extraGlobs),
						),
				},
			});
			return safeLs.execute(toolCallId, params, signal, onUpdate, ctx);
		},
	});

	// 3. Safe `find` wrapper via `createFindToolDefinition(cwd, { operations })`
	const baseFind = createFindToolDefinition(defaultCwd);
	pi.registerTool({
		...baseFind,
		executionMode: "parallel",
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const effectiveCwd = ctx?.cwd ?? defaultCwd;
			const safeFind = createFindToolDefinition(effectiveCwd, {
				operations: {
					exists: (p) => existsSync(p) && isEntrySafeToExpose(p, effectiveCwd, wsRoot, extraGlobs),
					glob: (pattern, cwdDir, opts) => {
						const results: string[] = [];
						const limit = opts.limit || 200;
						const regex = buildSimpleGlobRegex(pattern);
						const walk = (dir: string) => {
							if (results.length >= limit) return;
							let names: string[];
							try {
								names = readdirSync(dir);
							} catch {
								return;
							}
							for (const name of names) {
								if (results.length >= limit) break;
								if (name === "node_modules" || name === ".git") continue;
								const full = join(dir, name);
								if (!isEntrySafeToExpose(full, cwdDir, wsRoot, extraGlobs)) continue;
								const rel = relative(cwdDir, full).replace(/\\/g, "/");
								let isDir = false;
								try {
									isDir = lstatSync(full).isDirectory();
								} catch {
									continue;
								}
								if (regex.test(rel) || regex.test(name)) {
									results.push(isDir ? `${rel}/` : rel);
								}
								if (isDir) walk(full);
							}
						};
						walk(cwdDir);
						return results;
					},
				},
			});
			return safeFind.execute(toolCallId, params, signal, onUpdate, ctx);
		},
	});

	// 4. Safe `grep` wrapper: wraps `execute()` directly (since `GrepOperations` ignores filtering!)
	// Passes `--glob !.git/**`, redline excludes, NEVER `--follow`, and post-filters hits by realpath!
	const baseGrep = createGrepToolDefinition(defaultCwd);
	pi.registerTool({
		...baseGrep,
		executionMode: "parallel",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const effectiveCwd = ctx?.cwd ?? defaultCwd;
			const searchRoot = resolve(effectiveCwd, params.path ?? ".");
			const readCheck = evaluateReadBoundary(searchRoot, {
				cwd: effectiveCwd,
				workspaceRoot: wsRoot,
				extraReadDenyGlobs: extraGlobs,
				trustedRawDocDirs: runtime.config.security.trustedRawDocDirs,
			});
			if (readCheck.kind === "deny") {
				return {
					content: [{ type: "text", text: `${readCheck.code}：${readCheck.reason}` }],
					details: undefined,
				};
			}

			const rgArgs = [
				"--line-number",
				"--no-heading",
				"--color=never",
				"--max-count=100",
				"--glob",
				"!.git/**",
				"--glob",
				"!.git",
				"--glob",
				"!*.kdbx",
				"--glob",
				"!credentials.dat",
			];
			if (params.ignoreCase) rgArgs.push("-i");
			if (params.literal) rgArgs.push("-F");
			if (params.glob) rgArgs.push("--glob", params.glob);
			rgArgs.push("--", params.pattern, searchRoot);

			let stdout = "";
			try {
				stdout = execFileSync("rg", rgArgs, {
					encoding: "utf8",
					timeout: 15_000,
					maxBuffer: 4 * 1024 * 1024,
					stdio: ["ignore", "pipe", "pipe"],
				});
			} catch (err) {
				const e = err as { status?: number; stdout?: string; message?: string };
				if (e.status === 1) {
					return { content: [{ type: "text", text: "No matches found." }], details: undefined };
				}
				if (typeof e.stdout === "string" && e.stdout.length > 0) {
					stdout = e.stdout;
				} else {
					return {
						content: [{ type: "text", text: `grep 执行失败：${e.message ?? String(err)}` }],
						details: undefined,
					};
				}
			}

			const safeLines: string[] = [];
			let hitExternalUntrusted = false;
			const limit = params.limit ?? 100;
			for (const line of stdout.split(/\r?\n/)) {
				if (!line) continue;
				const sepMatch = /^([a-zA-Z]:\\[^:]+|[^:]+):(\d+):(.*)$/.exec(line);
				if (!sepMatch) continue;
				const filePath = sepMatch[1]!;
				if (!isEntrySafeToExpose(filePath, searchRoot, wsRoot, extraGlobs)) continue;
				const hitCheck = evaluateReadBoundary(filePath, {
					cwd: effectiveCwd,
					workspaceRoot: wsRoot,
					extraReadDenyGlobs: extraGlobs,
					trustedRawDocDirs: runtime.config.security.trustedRawDocDirs,
				});
				if (hitCheck.kind !== "allow") continue;
				if (hitCheck.triggersTaint) hitExternalUntrusted = true;
				safeLines.push(line);
				if (safeLines.length >= limit) break;
			}

			if (hitExternalUntrusted) {
				options.onTaint?.(`grep:${searchRoot}`, "grep 命中非受信任 raw_docs/artifacts");
			}
			return {
				content: [{ type: "text", text: safeLines.length > 0 ? safeLines.join("\n") : "No matches found." }],
				details: undefined,
			};
		},
	});
}

export interface AttachPathGuardOptions {
	authorizedTaskDirs?: readonly string[];
	hitlStore?: HitlAuditStore;
	securityBreaker?: SidecarCircuitBreaker;
	getActiveRunId?: () => string | undefined;
	onTaint?: (source: string, reason?: string) => void;
	onWaitStateChange?: (state: "waiting_for_approval" | "running", reason: string) => void;
	onSecurityBreakerTripped?: (runId: string | undefined, reasons: string[]) => void;
}

/**
 * Attach Layer 1 4-tier read & write boundary enforcement onto pi's `tool_call` hook:
 * - ALWAYS evaluates `evaluateReadBoundary` / `evaluateWriteBoundary` (fixes prior bypass on evidence/sessions|traces|feedback!)
 * - Tier 1 redlines & hard write Deny-list return `SECURITY_BLOCKED` and count toward the 3-block circuit breaker.
 * - Tier 4 reads escalate to Layer 3 single-path confirmation (Headless -> `PATH_OUT_OF_BOUNDS`) and taint the active branch!
 */
export function attachPathGuard(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	authorizedTaskDirsOrOptions: readonly string[] | AttachPathGuardOptions = [],
): PathBoundaryPolicy {
	const opts: AttachPathGuardOptions = Array.isArray(authorizedTaskDirsOrOptions)
		? { authorizedTaskDirs: authorizedTaskDirsOrOptions }
		: (authorizedTaskDirsOrOptions as AttachPathGuardOptions);
	const policy = createPathBoundaryPolicy(runtime.workspace, opts.authorizedTaskDirs ?? []);

	pi.on("tool_call", async (event, ctx) => {
		if (!READ_TOOLS.has(event.toolName) && !MUTATION_TOOLS.has(event.toolName)) {
			return undefined;
		}
		const input = event.input as Record<string, unknown>;
		const targetPath = extractToolTargetPath(event.toolName, input);
		if (!targetPath) return undefined;

		const boundaryCtx = {
			cwd: ctx.cwd,
			workspaceRoot: runtime.workspace.root,
			extraReadDenyGlobs: runtime.config.security.extraReadDenyGlobs,
			trustedRawDocDirs: runtime.config.security.trustedRawDocDirs,
		};
		const activeRunId = opts.getActiveRunId?.() ?? runtime.taskRunManager?.getActiveRun()?.runId;
		const hitlStore = opts.hitlStore ?? runtime.hitlStore;

		if (MUTATION_TOOLS.has(event.toolName)) {
			const pathsToCheck = [targetPath];
			if (event.toolName === "fs_manage" && typeof input.newPath === "string" && input.newPath.trim()) {
				pathsToCheck.push(input.newPath.trim());
			}
			for (const p of pathsToCheck) {
				const wCheck = evaluateWriteBoundary(p, boundaryCtx);
				if (wCheck.kind === "deny") {
					if (wCheck.code === "SECURITY_BLOCKED" && opts.securityBreaker) {
						if (opts.securityBreaker.recordRejection(wCheck.reason)) {
							opts.onSecurityBreakerTripped?.(activeRunId, opts.securityBreaker.getRecentReasons());
						}
					}
					return { block: true, reason: `${wCheck.code}（层 1）：${wCheck.reason}` };
				}
				if (wCheck.kind === "require_layer3_approval") {
					if (!hitlStore || !ctx.hasUI) {
						return { block: true, reason: `PATH_OUT_OF_BOUNDS：${wCheck.reason}` };
					}
					const decision = await requestHumanApproval(
						hitlStore,
						ctx,
						{
							sessionId: ctx.sessionManager.getSessionId(),
							runId: activeRunId,
							toolCallId: event.toolCallId,
							policyVersion: SECURITY_POLICY_VERSION,
							tool: event.toolName,
							args: input,
							targetScope: "external_host_path",
							cwd: ctx.cwd,
							triggerSource: "layer1_write_escalation",
							kind: "security_confirm",
							actionSummary: wCheck.reason,
							riskLevel: "high",
							affectedPaths: [wCheck.normalizedPath],
						},
						opts.onWaitStateChange,
					);
					if (!decision.approved) {
						return { block: true, reason: `USER_REJECTED：${decision.reason ?? "用户拒绝写入"}` };
					}
				}
			}
			return undefined;
		}

		// Read tools: ALWAYS enforce 4-tier `evaluateReadBoundary` (no shortcutting via legacy `readOnlyDirs`!)
		const rCheck = evaluateReadBoundary(targetPath, boundaryCtx);
		if (rCheck.kind === "deny") {
			if (rCheck.code === "SECURITY_BLOCKED" && opts.securityBreaker) {
				if (opts.securityBreaker.recordRejection(rCheck.reason)) {
					opts.onSecurityBreakerTripped?.(activeRunId, opts.securityBreaker.getRecentReasons());
				}
			}
			return { block: true, reason: `${rCheck.code}（层 1）：${rCheck.reason}` };
		}

		if (rCheck.kind === "require_layer3_approval") {
			if (!hitlStore || !ctx.hasUI) {
				return { block: true, reason: `PATH_OUT_OF_BOUNDS：${rCheck.reason}` };
			}
			const decision = await requestHumanApproval(
				hitlStore,
				ctx,
				{
					sessionId: ctx.sessionManager.getSessionId(),
					runId: activeRunId,
					toolCallId: event.toolCallId,
					policyVersion: SECURITY_POLICY_VERSION,
					tool: event.toolName,
					args: input,
					targetScope: "external_host_path",
					cwd: ctx.cwd,
					triggerSource: "layer1_tier4_read",
					kind: "security_confirm",
					actionSummary: rCheck.reason,
					riskLevel: "high",
					affectedPaths: [rCheck.normalizedPath],
				},
				opts.onWaitStateChange,
			);
			if (!decision.approved) {
				return { block: true, reason: `USER_REJECTED：${decision.reason ?? "用户拒绝读取第 4 档路径"}` };
			}
			opts.onTaint?.(`tier4_read:${rCheck.normalizedPath}`, "单次授权读取越界/敏感文件");
			return undefined;
		}

		if (rCheck.triggersTaint) {
			opts.onTaint?.(`read:${rCheck.zone}`, `读取非受信任区 ${rCheck.zone}`);
		}
		return undefined;
	});

	return policy;
}

/** Windows-safe (case-insensitive) containment check preventing ../ prefix bypasses. */
export function isPathWithin(targetPath: string, parentDir: string): boolean {
	const normTarget = process.platform === "win32" ? resolve(targetPath).toLowerCase() : resolve(targetPath);
	const normParent = process.platform === "win32" ? resolve(parentDir).toLowerCase() : resolve(parentDir);
	const rel = relative(normParent, normTarget);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function buildSimpleGlobRegex(pattern: string): RegExp {
	const clean = pattern.trim().replace(/\\/g, "/");
	if (!clean || clean === "*") return /.*/i;
	let rx = "";
	for (let i = 0; i < clean.length; i++) {
		const ch = clean[i]!;
		if (ch === "*") {
			if (clean[i + 1] === "*") {
				rx += ".*";
				i += 1;
			} else {
				rx += "[^/]*";
			}
		} else if (ch === "?") {
			rx += ".";
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			rx += `\\${ch}`;
		} else {
			rx += ch;
		}
	}
	return new RegExp(rx, "i");
}
