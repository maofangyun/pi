// Layer 2 execution security (Section 4.3.2):
// - Zero-user-code-execution post-write syntax validators:
//   * Markdown (`notes/` & `experience/`): YAML frontmatter, dangling/ambiguous [[wikilinks]], `source_doc`, experience required fields & 600-char warning
//   * JSON / YAML: pure in-process syntax parse (<5ms)
//   * TS / JS: Node >=22.13 in-process `module.stripTypeScriptTypes` (NO vm.Script, NO node --check subprocess; .tsx/.jsx skipped)
//   * Python: real Python 3 (excludes Windows Store stub, `py -3` fallback) streaming bytes to `ast.parse` (NEVER `py_compile`!)
// - Never auto-rolls back; caps diagnostics to <= 10 issues & <= 1KB; skips files > 2MB.
// - Retains RollbackBackupStore & SideEffectIdempotencyLedger exports for downstream M5/M6 compatibility.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parse as parseYaml } from "yaml";
import type { AssistantRuntime } from "../extension.ts";
import { appendJsonlAtomic } from "../runtime/file-lock.ts";
import { discoverRealPythonBinary } from "../runtime/python-runtime.ts";
import { canonicalizeArgs } from "../runtime/resilience.ts";
import { stripCredentialsFromEnv } from "../secrets/credential-store.ts";
import { checkFileToolAccess, type PathBoundaryPolicy } from "./path-guard.ts";

const POST_WRITE_MAX_FILE_BYTES = 2 * 1024 * 1024;
const POST_WRITE_MAX_ISSUES = 10;
const POST_WRITE_MAX_FEEDBACK_BYTES = 1024;
const PYTHON_AST_TIMEOUT_MS = 1500;

export interface BackupSnapshotRecord {
	id: string;
	timestamp: string;
	sessionId: string;
	originalPath: string;
	backupPath: string | null;
	existedBefore: boolean;
}

export interface RollbackResult {
	ok: boolean;
	snapshotId?: string;
	restoredPath?: string;
	action?: "restored" | "deleted_new_file";
	message: string;
}

export interface VerificationIssue {
	line?: number;
	severity: "error" | "warning";
	message: string;
}

export interface PostWriteVerificationResult {
	filePath: string;
	kind: "markdown" | "json" | "yaml" | "python" | "typescript_js" | "skipped";
	ok: boolean;
	issues: VerificationIssue[];
}

export interface SideEffectIdempotencyRecord {
	key: string;
	runId: string;
	toolName: string;
	argsHash: string;
	targetPath?: string;
	executedAt: string;
	resultSummary?: string;
}

export interface RollbackGuardOptions {
	policy?: PathBoundaryPolicy;
	idempotencyLedger?: SideEffectIdempotencyLedger;
	getActiveRunId?: () => string | undefined;
	/** Optional custom Python syntax checker (injectable for tests). */
	pythonSyntaxChecker?: (filePath: string) => VerificationIssue[];
	/** Optional explicit Python path from config. */
	pythonPath?: string;
}

const SIDE_EFFECT_TOOLS = new Set(["write", "edit", "generate_html_report"]);

/** Legacy JSONL idempotency ledger retained for M5/M6 module callers. */
export class SideEffectIdempotencyLedger {
	private readonly ledgerFilePath: string;
	private readonly cache = new Map<string, SideEffectIdempotencyRecord>();

	constructor(ledgerFilePath: string) {
		this.ledgerFilePath = ledgerFilePath;
		this.reload();
	}

	computeKey(runId: string, toolName: string, args: Record<string, unknown>, explicitKey?: string): string {
		if (explicitKey && explicitKey.trim().length > 0) {
			return `${runId}::${toolName}::${explicitKey.trim()}`;
		}
		const argsHash = createHash("sha256").update(canonicalizeArgs(args)).digest("hex").slice(0, 16);
		return `${runId}::${toolName}::${argsHash}`;
	}

	getCompleted(key: string): SideEffectIdempotencyRecord | undefined {
		return this.cache.get(key);
	}

	recordCompleted(params: {
		key: string;
		runId: string;
		toolName: string;
		args: Record<string, unknown>;
		targetPath?: string;
		resultSummary?: string;
	}): SideEffectIdempotencyRecord {
		const record: SideEffectIdempotencyRecord = {
			key: params.key,
			runId: params.runId,
			toolName: params.toolName,
			argsHash: createHash("sha256").update(canonicalizeArgs(params.args)).digest("hex").slice(0, 16),
			targetPath: params.targetPath,
			executedAt: new Date().toISOString(),
			resultSummary: params.resultSummary,
		};
		this.cache.set(record.key, record);
		mkdirSync(dirname(this.ledgerFilePath), { recursive: true });
		appendJsonlAtomic(this.ledgerFilePath, record);
		return record;
	}

	listCompletedKeys(runId?: string): string[] {
		const records = [...this.cache.values()];
		return (runId ? records.filter((r) => r.runId === runId) : records).map((r) => r.key);
	}

	reload(): void {
		this.cache.clear();
		if (!existsSync(this.ledgerFilePath)) return;
		const lines = readFileSync(this.ledgerFilePath, "utf8").split(/\r?\n/);
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const rec = JSON.parse(trimmed) as SideEffectIdempotencyRecord;
				if (rec.key) this.cache.set(rec.key, rec);
			} catch {
				// Ignore malformed ledger line.
			}
		}
	}
}

/** Pre-write reversible backup store retained for direct unit tests / `/rollback`. */
export class RollbackBackupStore {
	private readonly backupsRootDir: string;
	private seq = 0;

	constructor(backupsRootDir: string) {
		this.backupsRootDir = backupsRootDir;
	}

	captureBeforeWrite(sessionId: string, targetPath: string, now = new Date()): BackupSnapshotRecord {
		const resolvedTarget = resolve(targetPath);
		const safeSession = sanitizeSegment(sessionId);
		const sessionDir = join(this.backupsRootDir, safeSession);
		mkdirSync(sessionDir, { recursive: true });

		this.seq += 1;
		const tsTag = now.toISOString().replace(/[:.]/g, "-");
		const id = `snap-${tsTag}-${this.seq}`;
		const existedBefore = existsSync(resolvedTarget);
		let backupPath: string | null = null;

		if (existedBefore) {
			const snapDir = join(sessionDir, id);
			mkdirSync(snapDir, { recursive: true });
			backupPath = join(snapDir, basename(resolvedTarget));
			copyFileSync(resolvedTarget, backupPath);
		}

		const record: BackupSnapshotRecord = {
			id,
			timestamp: now.toISOString(),
			sessionId: safeSession,
			originalPath: resolvedTarget,
			backupPath,
			existedBefore,
		};

		appendJsonlAtomic(join(sessionDir, "manifest.jsonl"), record);
		return record;
	}

	listSnapshots(sessionId: string): BackupSnapshotRecord[] {
		const manifestPath = join(this.backupsRootDir, sanitizeSegment(sessionId), "manifest.jsonl");
		if (!existsSync(manifestPath)) return [];
		const lines = readFileSync(manifestPath, "utf8").split(/\r?\n/);
		const records: BackupSnapshotRecord[] = [];
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				records.push(JSON.parse(trimmed) as BackupSnapshotRecord);
			} catch {
				// Ignore malformed entries.
			}
		}
		return records.reverse();
	}

	rollback(sessionId: string, snapshotId?: string): RollbackResult {
		const snapshots = this.listSnapshots(sessionId);
		if (snapshots.length === 0) {
			return { ok: false, message: "当前会话暂无可回滚的写前快照。" };
		}
		const target = snapshotId && snapshotId !== "last" ? snapshots.find((s) => s.id === snapshotId) : snapshots[0];
		if (!target) {
			return { ok: false, message: `未找到快照 ID "${snapshotId}"。` };
		}
		if (target.existedBefore) {
			if (!target.backupPath || !existsSync(target.backupPath)) {
				return { ok: false, message: `快照备份文件丢失：${target.backupPath ?? "(none)"}` };
			}
			mkdirSync(dirname(target.originalPath), { recursive: true });
			copyFileSync(target.backupPath, target.originalPath);
			return {
				ok: true,
				snapshotId: target.id,
				restoredPath: target.originalPath,
				action: "restored",
				message: `已从快照 ${target.id} 完整恢复文件：${target.originalPath}`,
			};
		}
		if (existsSync(target.originalPath)) {
			rmSync(target.originalPath, { force: true });
		}
		return {
			ok: true,
			snapshotId: target.id,
			restoredPath: target.originalPath,
			action: "deleted_new_file",
			message: `已按快照 ${target.id} 回滚并删除新建文件：${target.originalPath}`,
		};
	}
}

/**
 * Zero-code-execution post-write syntax validator (<= 500ms in-memory, skips > 2MB files, caps issues to 10 / 1KB).
 */
export function verifyWrittenFile(
	filePath: string,
	options: {
		notesDir?: string;
		experienceDir?: string;
		workspaceRoot?: string;
		pythonSyntaxChecker?: (filePath: string) => VerificationIssue[];
		pythonPath?: string;
	} = {},
): PostWriteVerificationResult {
	const resolved = resolve(filePath);
	if (!existsSync(resolved)) {
		return { filePath: resolved, kind: "skipped", ok: true, issues: [] };
	}

	try {
		if (statSync(resolved).size > POST_WRITE_MAX_FILE_BYTES) {
			return { filePath: resolved, kind: "skipped", ok: true, issues: [] };
		}
	} catch {
		return { filePath: resolved, kind: "skipped", ok: true, issues: [] };
	}

	const ext = extname(resolved).toLowerCase();
	let kind: PostWriteVerificationResult["kind"] = "skipped";
	let issues: VerificationIssue[] = [];

	if (ext === ".md" || ext === ".markdown") {
		kind = "markdown";
		issues = verifyMarkdownFile(resolved, options.notesDir, {
			experienceDir: options.experienceDir,
			workspaceRoot: options.workspaceRoot,
		});
	} else if (ext === ".json") {
		kind = "json";
		issues = verifyJsonSyntax(resolved);
	} else if (ext === ".yaml" || ext === ".yml") {
		kind = "yaml";
		issues = verifyYamlSyntax(resolved);
	} else if (ext === ".py") {
		kind = "python";
		issues = options.pythonSyntaxChecker
			? options.pythonSyntaxChecker(resolved)
			: verifyPythonAstSyntax(resolved, options.pythonPath);
	} else if (ext === ".tsx" || ext === ".jsx") {
		// Honest boundary: Node `stripTypeScriptTypes` does not parse JSX; delegate to `todo.verify_cmd`.
		return { filePath: resolved, kind: "skipped", ok: true, issues: [] };
	} else if (ext === ".ts" || ext === ".mts" || ext === ".cts" || ext === ".js" || ext === ".mjs" || ext === ".cjs") {
		kind = "typescript_js";
		issues = verifyJsTsWithStripTypes(resolved, ext);
	}

	const capped = issues.slice(0, POST_WRITE_MAX_ISSUES);
	return {
		filePath: resolved,
		kind,
		ok: !capped.some((i) => i.severity === "error"),
		issues: capped,
	};
}

/** Verify Markdown YAML frontmatter, `[[wikilinks]]` (dangling + ambiguous duplicates), `source_doc`, and experience rules. */
export function verifyMarkdownFile(
	filePath: string,
	notesDir?: string,
	options: { experienceDir?: string; workspaceRoot?: string } = {},
): VerificationIssue[] {
	const issues: VerificationIssue[] = [];
	const content = readFileSync(filePath, "utf8");
	let parsedFm: Record<string, unknown> | undefined;

	if (content.startsWith("---\n") || content.startsWith("---\r\n")) {
		const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
		if (!fmMatch) {
			issues.push({ line: 1, severity: "error", message: "YAML frontmatter 缺少结束分隔符 `---`。" });
		} else {
			try {
				const parsed: unknown = parseYaml(fmMatch[1]);
				if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
					issues.push({ line: 2, severity: "error", message: "YAML frontmatter 必须是键值对对象。" });
				} else {
					parsedFm = parsed as Record<string, unknown>;
				}
			} catch (error) {
				const errObj = error as { linePos?: Array<{ line?: number }>; message?: string };
				issues.push({
					line: errObj.linePos?.[0]?.line !== undefined ? errObj.linePos[0].line + 1 : 2,
					severity: "error",
					message: `YAML frontmatter 语法错误：${errObj.message ?? String(error)}`,
				});
			}
		}
	}

	// Check `source_doc` existence when workspaceRoot is supplied
	if (parsedFm && options.workspaceRoot && typeof parsedFm.source_doc === "string" && parsedFm.source_doc.trim()) {
		const ref = parsedFm.source_doc.trim();
		const absRef = resolve(options.workspaceRoot, ref);
		const rawDocAlt = resolve(options.workspaceRoot, "evidence", "raw_docs", ref);
		if (!existsSync(absRef) && !existsSync(rawDocAlt)) {
			issues.push({
				line: 2,
				severity: "warning",
				message: `source_doc 引用目标不存在：${ref}`,
			});
		}
	}

	// Experience *.md mandatory frontmatter fields & 600-char soft warning
	const normPath = filePath.replace(/\\/g, "/").toLowerCase();
	const isExperience =
		normPath.includes("/knowledge/experience/") ||
		(options.experienceDir && normPath.startsWith(options.experienceDir.replace(/\\/g, "/").toLowerCase()));
	if (isExperience) {
		const title = typeof parsedFm?.title === "string" ? parsedFm.title.trim() : "";
		const whenToUse = typeof parsedFm?.when_to_use === "string" ? parsedFm.when_to_use.trim() : "";
		const tags = Array.isArray(parsedFm?.tags)
			? parsedFm.tags.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
			: [];
		if (!title || !whenToUse || tags.length === 0) {
			issues.push({
				line: 1,
				severity: "error",
				message: "experience/*.md 必填 YAML frontmatter 字段缺失：title、when_to_use 或 tags[]。",
			});
		}
		const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
		const nonWsChars = body.replace(/\s+/g, "").length;
		if (nonWsChars > 600) {
			issues.push({
				severity: "warning",
				message: `experience 正文共 ${nonWsChars} 字，建议精简至 <= 600 字以免挤占上下文。`,
			});
		}
	}

	// Validate [[wikilinks]] for dangling targets and ambiguous duplicate stems
	if (notesDir && existsSync(notesDir)) {
		const noteIndex = collectNoteTargetCounts(notesDir);
		const lines = content.split(/\r?\n/);
		let inCodeFence = false;
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!;
			if (/^\s*(?:```|~~~)/.test(line)) {
				inCodeFence = !inCodeFence;
				continue;
			}
			if (inCodeFence) continue;
			for (const match of line.matchAll(/\[\[([^[\]|#]+)(?:#[^[\]|]+)?(?:\|[^[\]]+)?\]\]/g)) {
				const target = match[1]?.trim();
				if (!target) continue;
				const normalized = target.replace(/\\/g, "/").replace(/\.md$/i, "").toLowerCase();
				const count = noteIndex.get(normalized) ?? 0;
				if (count === 0) {
					issues.push({
						line: i + 1,
						severity: "warning",
						message: `未找到双向链接目标 [[${target}]] 对应的笔记文件。`,
					});
				} else if (count > 1 && !normalized.includes("/")) {
					issues.push({
						line: i + 1,
						severity: "warning",
						message: `双向链接 [[${target}]] 存在重名歧义（${count} 个同名笔记），建议补全相对路径。`,
					});
				}
			}
		}
	}

	return issues;
}

/** Pure in-process JSON syntax validation (<5ms). */
export function verifyJsonSyntax(filePath: string): VerificationIssue[] {
	try {
		const raw = readFileSync(filePath, "utf8");
		JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
		return [];
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return [{ severity: "error", message: `JSON 语法错误：${msg}` }];
	}
}

/** Pure in-process YAML syntax validation (<5ms). */
export function verifyYamlSyntax(filePath: string): VerificationIssue[] {
	try {
		parseYaml(readFileSync(filePath, "utf8"));
		return [];
	} catch (error) {
		const errObj = error as { linePos?: Array<{ line?: number }>; message?: string };
		return [
			{
				line: errObj.linePos?.[0]?.line,
				severity: "error",
				message: `YAML 语法错误：${errObj.message ?? String(error)}`,
			},
		];
	}
}

/**
 * In-process TS/JS syntax check using Node >=22.13 `module.stripTypeScriptTypes` (zero subprocess, zero user code exec):
 * - `.ts`/`.mts`/`.cts`: `mode: "transform"` (supports ESM/CJS, enum, namespace, parameter properties)
 * - `.js`/`.mjs`/`.cjs`: `mode: "strip"` (fails on syntax error OR if TS annotations slipped into JS)
 */
export function verifyJsTsWithStripTypes(filePath: string, ext: string): VerificationIssue[] {
	const code = readFileSync(filePath, "utf8");
	const isTs = ext === ".ts" || ext === ".mts" || ext === ".cts";
	try {
		const stripped = stripTypeScriptTypes(code, {
			mode: isTs ? "transform" : "strip",
			sourceUrl: filePath,
		});
		if (!isTs && stripped !== code) {
			return [
				{
					severity: "error",
					message: `JS 文件 (${ext}) 中误写入 TypeScript 类型语法，请移除类型注解或改为 .ts 扩展名。`,
				},
			];
		}
		return [];
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		const lineMatch = msg.match(/:(\d+)(?::\d+)?/);
		return [
			{
				line: lineMatch ? Number.parseInt(lineMatch[1]!, 10) : undefined,
				severity: "error",
				message: `JS/TS 语法校验失败：${msg.split(/\r?\n/)[0]}`,
			},
		];
	}
}

/**
 * Zero-bytecode Python syntax check streaming file bytes into `ast.parse(sys.stdin.buffer.read())`:
 * NEVER uses `py_compile`, NEVER generates `__pycache__`, excludes Windows Store stub, 1500ms hard timeout.
 */
export function verifyPythonAstSyntax(filePath: string, explicitPythonPath?: string): VerificationIssue[] {
	const py = discoverRealPythonBinary({ explicitPath: explicitPythonPath });
	if (!py.available || !py.command) {
		return [];
	}
	try {
		const bytes = readFileSync(filePath);
		execFileSync(
			py.command,
			[
				...py.argsPrefix,
				"-c",
				"import ast, sys; ast.parse(sys.stdin.buffer.read(), filename=sys.argv[1])",
				filePath,
			],
			{
				input: bytes,
				encoding: "utf8",
				timeout: PYTHON_AST_TIMEOUT_MS,
				env: stripCredentialsFromEnv(process.env),
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		return [];
	} catch (error) {
		const err = error as { stderr?: string; message?: string; code?: string };
		if (err.code === "ENOENT" || err.code === "ETIMEDOUT") return [];
		const stderr = (err.stderr ?? err.message ?? "Python SyntaxError").trim();
		const lineMatch = stderr.match(/line\s+(\d+)/i);
		return [
			{
				line: lineMatch ? Number.parseInt(lineMatch[1]!, 10) : undefined,
				severity: "error",
				message: `Python ast.parse 语法错误：${stderr.split(/\r?\n/).slice(-2).join(" | ")}`,
			},
		];
	}
}

/** Format post-write verification diagnostics capped at <= 10 issues and <= 1KB UTF-8. */
export function formatVerificationFeedback(result: PostWriteVerificationResult): string {
	if (result.issues.length === 0) return "";
	const status = result.ok ? "warning" : "failed";
	const header = `<post_write_verification status="${status}" kind="${result.kind}" file="${result.filePath.replace(/\\/g, "/")}">`;
	const footer = "</post_write_verification>";
	const bodyLines: string[] = [];
	let byteBudget = POST_WRITE_MAX_FEEDBACK_BYTES - Buffer.byteLength(`${header}${footer}\n\n`, "utf8");

	for (const issue of result.issues.slice(0, POST_WRITE_MAX_ISSUES)) {
		const linePart = issue.line !== undefined ? `L${issue.line} ` : "";
		const line = `- [${issue.severity}] ${linePart}${issue.message}`;
		const bytes = Buffer.byteLength(`${line}\n`, "utf8");
		if (byteBudget - bytes < 0) break;
		bodyLines.push(line);
		byteBudget -= bytes;
	}
	return [header, ...bodyLines, footer].join("\n");
}

/**
 * Attach Layer 2 zero-code-execution post-write validator onto `write`/`edit`/`apply_note_changeset`
 * (never rolls back automatically; never listens to `bash`).
 */
export function attachRollbackGuard(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	options: RollbackGuardOptions = {},
): RollbackBackupStore {
	const backupStore = new RollbackBackupStore(runtime.workspace.backupsDir);
	const ledger =
		options.idempotencyLedger ??
		new SideEffectIdempotencyLedger(join(runtime.workspace.stateDir, "idempotency-ledger.jsonl"));

	pi.on("tool_call", (event, ctx) => {
		const input = event.input as Record<string, unknown>;
		const runId = options.getActiveRunId?.() ?? ctx.sessionManager.getSessionId();
		const explicitKey = extractIdempotencyKey(input);
		if (SIDE_EFFECT_TOOLS.has(event.toolName) && explicitKey) {
			const compositeKey = ledger.computeKey(runId, event.toolName, input, explicitKey);
			const existing = ledger.getCompleted(compositeKey);
			if (existing) {
				return {
					block: true,
					reason: `幂等防重入拦截（TLS-009）：工具 "${event.toolName}" 的幂等键 "${explicitKey}" 已于 ${existing.executedAt} 执行完成。`,
				};
			}
		}
		if (event.toolName === "write" || event.toolName === "edit") {
			if (typeof input.path === "string" && input.path.trim().length > 0 && options.policy) {
				const access = checkFileToolAccess(event.toolName, input.path, ctx.cwd, options.policy);
				if (access.allowed) {
					backupStore.captureBeforeWrite(ctx.sessionManager.getSessionId(), resolve(ctx.cwd, input.path));
				}
			}
		}
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		if (event.isError) return undefined;
		const runId = options.getActiveRunId?.() ?? ctx.sessionManager.getSessionId();
		const explicitKey = extractIdempotencyKey(event.input);
		if (SIDE_EFFECT_TOOLS.has(event.toolName) && explicitKey) {
			const compositeKey = ledger.computeKey(runId, event.toolName, event.input, explicitKey);
			if (!ledger.getCompleted(compositeKey)) {
				ledger.recordCompleted({
					key: compositeKey,
					runId,
					toolName: event.toolName,
					args: event.input,
					targetPath: typeof event.input.path === "string" ? resolve(ctx.cwd, event.input.path) : undefined,
				});
			}
		}

		if (event.toolName !== "write" && event.toolName !== "edit") {
			return undefined;
		}
		const rawPath = event.input.path;
		if (typeof rawPath !== "string" || rawPath.trim().length === 0) return undefined;

		const targetPath = resolve(ctx.cwd, rawPath);
		const verification = verifyWrittenFile(targetPath, {
			notesDir: runtime.workspace.notesDir,
			experienceDir: runtime.workspace.experienceDir,
			workspaceRoot: runtime.workspace.root,
			pythonSyntaxChecker: options.pythonSyntaxChecker,
			pythonPath: options.pythonPath ?? runtime.config.runtime.pythonPath,
		});
		if (verification.issues.length === 0) return undefined;

		const feedback = formatVerificationFeedback(verification);
		// Report-only diagnostic: NEVER auto-roll back; surface compact diagnostic for model self-repair!
		return {
			content: [...event.content, { type: "text", text: `\n${feedback}` }],
			isError: !verification.ok ? true : event.isError,
		};
	});

	return backupStore;
}

function collectNoteTargetCounts(notesDir: string): Map<string, number> {
	const counts = new Map<string, number>();
	const walk = (dir: string, prefix: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full, prefix ? `${prefix}/${entry.name}` : entry.name);
			} else if (entry.isFile() && /\.(?:md|markdown)$/i.test(entry.name)) {
				const stem = entry.name.replace(/\.(?:md|markdown)$/i, "").toLowerCase();
				counts.set(stem, (counts.get(stem) ?? 0) + 1);
				if (prefix) {
					const relKey = `${prefix}/${stem}`.toLowerCase();
					counts.set(relKey, (counts.get(relKey) ?? 0) + 1);
				}
			}
		}
	};
	walk(notesDir, "");
	return counts;
}

function extractIdempotencyKey(input: Record<string, unknown>): string | undefined {
	const raw = input.idempotency_key ?? input.idempotencyKey;
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function sanitizeSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
}
