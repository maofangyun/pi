// 1A Graded Knowledge Approval & Atomic `apply_note_changeset` Tool (`PA-MEM-01`, Section 3.4):
// - Single-repo branchless `knowledge/` (`main`)
// - `knowledge/notes/` single-turn new file creation `<= 3` files (case-insensitive non-existence check) writes directly without popup;
//   `> 3` new files in one turn escalates to human Diff/Changeset confirmation
// - `knowledge/experience/*.md` ALWAYS requires human Diff/Changeset confirmation for both create & edit!
// - `apply_note_changeset(operations, commitMessage)` locks `base_sha256` at preview time, performs TOCTOU disk hash re-check (`FILE_STALE_READ`),
//   rolls back all already-written files on mid-batch write failure (e.g. Windows `EBUSY`), refreshes `notes/_index.md`,
//   triggers immediate single-file FTS5 sync (deleting stale vectors in one transaction), and creates 1 path-scoped Git commit!

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	generateUnifiedPatch,
	parseFrontmatter,
	renderDiff,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { SOURCE_INDEX_CUSTOM_TYPE, type SourceIndexStore } from "../context/source-index.ts";
import { AssistantError } from "../errors.ts";
import { type KnowledgeDatabase, refreshNotesIndexMarkdown } from "../rag/knowledge-db.ts";
import { extractMarkdownWikilinks } from "../rag/parser.ts";
import type { WorkspaceWriterLock } from "../runtime/writer-lock.ts";
import { commitKnowledgePaths, type WorkspacePaths } from "../workspace.ts";

export type NoteChangesetOpKind = "create" | "update" | "delete";

export interface NoteChangesetOperationInput {
	op: NoteChangesetOpKind;
	/** Path relative to workspace root or `knowledge/` (e.g. `notes/finance/summary.md` or `knowledge/experience/pitfall.md`). */
	path: string;
	content?: string;
}

export interface PreparedChangesetItem {
	op: NoteChangesetOpKind;
	zone: "notes" | "experience";
	relToWorkspace: string;
	relToKnowledge: string;
	absPath: string;
	/** Locked SHA-256 of the file on disk at preview time (`null` if file did not exist). */
	baseSha256: string | null;
	beforeBuffer: Buffer | null;
	nextContent: string | null;
	unifiedDiff: string;
	requiresApprovalReason:
		| "experience_mandatory"
		| "existing_note_mutation"
		| "turn_new_note_quota_exceeded"
		| "exempt_new_note";
	validationWarnings: string[];
}

export type ChangesetApprovalDecision =
	| { action: "approve_all" }
	| { action: "exclude_files"; excludedRelPaths: string[] }
	| { action: "cancel_all"; reason?: string };

export type ChangesetApproverFn = (
	items: readonly PreparedChangesetItem[],
	commitMessage: string,
	ctx?: ExtensionContext,
) => Promise<ChangesetApprovalDecision>;

export interface LowLevelDiskMutator {
	writeFile(absPath: string, content: string): void;
	removeFile(absPath: string): void;
	restoreBuffer(absPath: string, buf: Buffer): void;
}

export interface ExecuteNoteChangesetResult {
	status: "committed" | "cancelled";
	appliedPaths: string[];
	excludedPaths: string[];
	autoExemptedCount: number;
	approvalPrompted: boolean;
	commitSha?: string;
	brokenWikilinks: Array<{ file: string; target: string }>;
	warnings: string[];
}

export interface NoteChangesetControllerDeps {
	workspace: WorkspacePaths;
	knowledgeDb?: KnowledgeDatabase;
	writerLock?: WorkspaceWriterLock;
	sourceIndex?: SourceIndexStore;
	/** Injectable approval handler for deterministic offline unit tests; defaults to interactive TUI `renderDiff` panel. */
	approver?: ChangesetApproverFn;
	/** Injectable disk writer for deterministic partial-failure (`EBUSY`) rollback tests. */
	diskMutator?: LowLevelDiskMutator;
	/** Maximum auto-exempted brand-new `knowledge/notes/` files per turn (default `3`). */
	maxAutoNewNotesPerTurn?: number;
}

const defaultDiskMutator: LowLevelDiskMutator = {
	writeFile(absPath, content) {
		mkdirSync(dirname(absPath), { recursive: true });
		writeFileSync(absPath, content, "utf8");
	},
	removeFile(absPath) {
		if (existsSync(absPath)) {
			rmSync(absPath, { force: true });
		}
	},
	restoreBuffer(absPath, buf) {
		mkdirSync(dirname(absPath), { recursive: true });
		writeFileSync(absPath, buf);
	},
};

/**
 * Resolve & validate that a changeset target path stays strictly inside `knowledge/notes/**` (excluding `_index.md`)
 * or `knowledge/experience/*.md`.
 */
export function resolveScopedNoteOrExperiencePath(
	workspace: WorkspacePaths,
	rawPath: string,
): { zone: "notes" | "experience"; absPath: string; relToWorkspace: string; relToKnowledge: string } {
	let cleaned = rawPath
		.trim()
		.replace(/\\/g, "/")
		.replace(/^\.\/+/, "")
		.replace(/^\/+/, "");
	if (cleaned.toLowerCase().startsWith("notes/")) {
		cleaned = `knowledge/${cleaned}`;
	} else if (cleaned.toLowerCase().startsWith("experience/")) {
		cleaned = `knowledge/${cleaned}`;
	}

	const absPath = resolve(workspace.root, cleaned);
	const relToWorkspace = relative(workspace.root, absPath).replace(/\\/g, "/");
	const relToKnowledge = relative(workspace.knowledgeDir, absPath).replace(/\\/g, "/");

	if (
		relToWorkspace.startsWith("..") ||
		relToWorkspace.includes(":") ||
		relToKnowledge.startsWith("..") ||
		relToKnowledge.includes(":")
	) {
		throw new AssistantError(
			"PATH_OUT_OF_BOUNDS",
			`笔记变更集路径越界（仅限 knowledge/notes/ 与 knowledge/experience/）：${rawPath}`,
		);
	}

	const relLow = relToKnowledge.toLowerCase();
	if (relLow.startsWith("notes/")) {
		if (basename(relLow) === "_index.md") {
			throw new AssistantError("SECURITY_BLOCKED", "禁止通过变更集直接覆盖自动维护的 knowledge/notes/_index.md。");
		}
		return { zone: "notes", absPath, relToWorkspace, relToKnowledge };
	}

	if (relLow.startsWith("experience/")) {
		if (extname(relLow) !== ".md") {
			throw new AssistantError("CONFIG_INVALID", `行动经验文档必须为 .md 格式：${rawPath}`);
		}
		return { zone: "experience", absPath, relToWorkspace, relToKnowledge };
	}

	throw new AssistantError(
		"PATH_OUT_OF_BOUNDS",
		`apply_note_changeset 仅允许操作 knowledge/notes/ 与 knowledge/experience/，拒绝访问：${relToWorkspace}`,
	);
}

/**
 * Case-insensitive Windows NTFS collision check: returns the actual existing file path if any sibling in `dirname(absPath)`
 * matches `basename(absPath)` case-insensitively!
 */
export function findCaseInsensitiveExistingFile(absPath: string): string | null {
	if (existsSync(absPath)) return absPath;
	const dir = dirname(absPath);
	if (!existsSync(dir)) return null;
	const targetLow = basename(absPath).toLowerCase();
	for (const entry of readdirSync(dir)) {
		if (entry.toLowerCase() === targetLow) {
			const candidate = join(dir, entry);
			if (existsSync(candidate)) return candidate;
		}
	}
	return null;
}

function sha256Buffer(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function validateMarkdownFrontmatterAndExperience(
	zone: "notes" | "experience",
	relPath: string,
	content: string,
): string[] {
	const warnings: string[] = [];
	const normalized = content.replace(/\r\n/g, "\n");
	if (!relPath.toLowerCase().endsWith(".md")) {
		return warnings;
	}

	// Verify frontmatter delimiters are balanced if opening `---` is present
	if (normalized.startsWith("---\n")) {
		const closingIdx = normalized.indexOf("\n---", 4);
		if (closingIdx < 0) {
			throw new AssistantError("CONFIG_INVALID", `Markdown YAML frontmatter 未闭合（缺少结束 ---）：${relPath}`);
		}
	}

	const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(normalized);
	if (zone === "experience") {
		const title = typeof frontmatter.title === "string" ? frontmatter.title.trim() : "";
		const whenToUse = typeof frontmatter.when_to_use === "string" ? frontmatter.when_to_use.trim() : "";
		const tags = Array.isArray(frontmatter.tags)
			? frontmatter.tags.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
			: [];
		if (!title || !whenToUse || tags.length === 0) {
			throw new AssistantError(
				"CONFIG_INVALID",
				`行动经验文档 ${relPath} 必须包含非空 YAML frontmatter 字段：title、when_to_use 与 tags[]。`,
			);
		}
		const nonWsChars = body.replace(/\s+/g, "").length;
		if (nonWsChars > 600) {
			warnings.push(`行动经验 ${relPath} 正文达 ${nonWsChars} 字（建议精简至 <= 600 字以免挤占上下文）。`);
		}
	}

	return warnings;
}

/**
 * Stateful controller tracking per-turn new-note quota (`<= 3` brand-new `notes/` files auto-exempted)
 * and executing atomic, TOCTOU-checked, rollback-safe knowledge changesets!
 */
export class NoteChangesetController {
	private readonly deps: NoteChangesetControllerDeps;
	private newNotesCreatedInCurrentTurn = 0;

	constructor(deps: NoteChangesetControllerDeps) {
		this.deps = deps;
	}

	resetTurnQuota(): void {
		this.newNotesCreatedInCurrentTurn = 0;
	}

	getTurnNewNotesCount(): number {
		return this.newNotesCreatedInCurrentTurn;
	}

	/**
	 * Execute a single-file or multi-file changeset with graded approval, `base_sha256` TOCTOU guard,
	 * partial-write rollback, `_index.md` refresh, immediate FTS5 sync, and 1 path-scoped Git commit!
	 */
	async executeChangeset(
		operations: readonly NoteChangesetOperationInput[],
		commitMessage: string,
		ctx?: ExtensionContext,
	): Promise<ExecuteNoteChangesetResult> {
		if (this.deps.writerLock && !this.deps.writerLock.canWriteWorkspace()) {
			throw new AssistantError(
				"LOCK_TIMEOUT",
				"当前会话处于只读模式（另一存活实例持有 state/writer.lock），拒绝写入 knowledge/ 笔记或经验。",
			);
		}
		if (operations.length === 0) {
			throw new AssistantError("CONFIG_INVALID", "apply_note_changeset 至少需要 1 项文件操作。");
		}

		const maxAutoNew = this.deps.maxAutoNewNotesPerTurn ?? 3;
		const seenPathsInBatch = new Set<string>();
		const prepared: PreparedChangesetItem[] = [];
		let projectedNewNotesInTurn = this.newNotesCreatedInCurrentTurn;

		// Phase 1: Path scope check, case-insensitive existence check, `base_sha256` lock & diff generation
		for (const rawOp of operations) {
			const scoped = resolveScopedNoteOrExperiencePath(this.deps.workspace, rawOp.path);
			const dedupKey = scoped.relToWorkspace.toLowerCase();
			if (seenPathsInBatch.has(dedupKey)) {
				throw new AssistantError("CONFIG_INVALID", `同一变更集包含重复目标路径：${scoped.relToWorkspace}`);
			}
			seenPathsInBatch.add(dedupKey);

			const existingDiskFile = findCaseInsensitiveExistingFile(scoped.absPath);
			const effectiveAbsPath = existingDiskFile ?? scoped.absPath;
			const beforeBuffer = existingDiskFile ? readFileSync(existingDiskFile) : null;
			const baseSha256 = beforeBuffer ? sha256Buffer(beforeBuffer) : null;
			const beforeText = beforeBuffer ? beforeBuffer.toString("utf8") : "";

			if (rawOp.op === "create" && existingDiskFile !== null) {
				throw new AssistantError(
					"FILE_STALE_READ",
					`新建失败：目标路径（含大小写不敏感匹配）已存在文件 ${relative(this.deps.workspace.root, existingDiskFile).replace(/\\/g, "/")}，请改用 update 操作以触发差异审批。`,
				);
			}
			if ((rawOp.op === "update" || rawOp.op === "delete") && existingDiskFile === null) {
				throw new AssistantError("FILE_STALE_READ", `${rawOp.op} 失败：目标文件不存在 ${scoped.relToWorkspace}。`);
			}

			let nextContent: string | null = null;
			let validationWarnings: string[] = [];
			if (rawOp.op !== "delete") {
				if (typeof rawOp.content !== "string") {
					throw new AssistantError(
						"CONFIG_INVALID",
						`${rawOp.op} 操作必须提供字符串 content：${scoped.relToWorkspace}`,
					);
				}
				nextContent = rawOp.content;
				validationWarnings = validateMarkdownFrontmatterAndExperience(
					scoped.zone,
					scoped.relToWorkspace,
					nextContent,
				);
			}

			let requiresApprovalReason: PreparedChangesetItem["requiresApprovalReason"];
			if (scoped.zone === "experience") {
				// `knowledge/experience/*.md` ALWAYS requires human approval (both create and edit/delete)!
				requiresApprovalReason = "experience_mandatory";
			} else if (rawOp.op === "create" && existingDiskFile === null) {
				projectedNewNotesInTurn += 1;
				requiresApprovalReason =
					projectedNewNotesInTurn <= maxAutoNew ? "exempt_new_note" : "turn_new_note_quota_exceeded";
			} else {
				requiresApprovalReason = "existing_note_mutation";
			}

			const unifiedDiff = generateUnifiedPatch(scoped.relToWorkspace, beforeText, nextContent ?? "");

			prepared.push({
				op: rawOp.op,
				zone: scoped.zone,
				relToWorkspace: scoped.relToWorkspace,
				relToKnowledge: scoped.relToKnowledge,
				absPath: effectiveAbsPath,
				baseSha256,
				beforeBuffer,
				nextContent,
				unifiedDiff,
				requiresApprovalReason,
				validationWarnings,
			});
		}

		// Phase 2: Graded Approval Check
		// If ANY item in the batch is not `exempt_new_note`, present the batch Changeset approval flow!
		const needsHumanApproval = prepared.some((item) => item.requiresApprovalReason !== "exempt_new_note");
		let approvedItems = prepared;
		const excludedPaths: string[] = [];
		let approvalPrompted = false;

		if (needsHumanApproval) {
			approvalPrompted = true;
			const approver = this.deps.approver ?? interactiveTuiChangesetApprover;
			const decision = await approver(prepared, commitMessage, ctx);
			if (decision.action === "cancel_all") {
				return {
					status: "cancelled",
					appliedPaths: [],
					excludedPaths: prepared.map((p) => p.relToWorkspace),
					autoExemptedCount: 0,
					approvalPrompted: true,
					brokenWikilinks: [],
					warnings: decision.reason ? [decision.reason] : ["用户已取消变更集写入。"],
				};
			}
			if (decision.action === "exclude_files") {
				const excludedSet = new Set(decision.excludedRelPaths.map((p) => p.replace(/\\/g, "/").toLowerCase()));
				approvedItems = [];
				for (const item of prepared) {
					if (excludedSet.has(item.relToWorkspace.toLowerCase())) {
						excludedPaths.push(item.relToWorkspace);
					} else {
						approvedItems.push(item);
					}
				}
				if (approvedItems.length === 0) {
					return {
						status: "cancelled",
						appliedPaths: [],
						excludedPaths,
						autoExemptedCount: 0,
						approvalPrompted: true,
						brokenWikilinks: [],
						warnings: ["所有待变更文件均已被排除，本次未写入任何文件。"],
					};
				}
			}
		}

		// Phase 3: TOCTOU Disk `base_sha256` Re-Verification IMMEDIATELY before writing!
		for (const item of approvedItems) {
			const currentDiskFile = findCaseInsensitiveExistingFile(item.absPath);
			const currentHash = currentDiskFile ? sha256Buffer(readFileSync(currentDiskFile)) : null;
			if (currentHash !== item.baseSha256) {
				throw new AssistantError(
					"FILE_STALE_READ",
					`TOCTOU 冲突拦截：文件 ${item.relToWorkspace} 在审批期间已被外部进程修改（预期哈希=${item.baseSha256 ?? "不存在"}，当前磁盘=${currentHash ?? "已删除"}），已拒绝覆写以保护手写修改。`,
				);
			}
		}

		// Phase 4: Atomic Batch Write with Full Rollback on Partial Failure (e.g. `EBUSY`)
		const mutator = this.deps.diskMutator ?? defaultDiskMutator;
		const touchedForRollback: PreparedChangesetItem[] = [];

		try {
			for (const item of approvedItems) {
				touchedForRollback.push(item);
				if (item.op === "delete") {
					mutator.removeFile(item.absPath);
				} else {
					mutator.writeFile(item.absPath, item.nextContent ?? "");
				}
			}
		} catch (writeErr) {
			// Roll back every file touched so far in reverse order!
			for (let i = touchedForRollback.length - 1; i >= 0; i--) {
				const rb = touchedForRollback[i]!;
				try {
					if (rb.beforeBuffer === null) {
						mutator.removeFile(rb.absPath);
					} else {
						mutator.restoreBuffer(rb.absPath, rb.beforeBuffer);
					}
				} catch {
					// Best-effort rollback of already touched files
				}
			}
			throw new AssistantError(
				"IO_ERROR",
				`笔记变更集写入中途失败（已完整回滚本批 ${touchedForRollback.length} 个文件）：${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
				{ cause: writeErr },
			);
		}

		// Update per-turn new note counter
		let autoExemptedCount = 0;
		for (const item of approvedItems) {
			if (item.zone === "notes" && item.op === "create") {
				this.newNotesCreatedInCurrentTurn += 1;
				if (!approvalPrompted) autoExemptedCount += 1;
			}
		}

		// Phase 5: Post-write broken `[[wikilink]]` check, `_index.md` refresh, immediate FTS5 sync & 1 path-scoped Git commit!
		const warnings = approvedItems.flatMap((i) => i.validationWarnings);
		const brokenWikilinks = collectBrokenWikilinks(this.deps.workspace, approvedItems);
		if (brokenWikilinks.length > 0) {
			warnings.push(
				`检测到尚未创建的 [[双链]] 目标（非阻断提示）：${brokenWikilinks.map((b) => `${b.file} -> [[${b.target}]]`).join(", ")}`,
			);
		}

		refreshNotesIndexMarkdown(this.deps.workspace);

		if (this.deps.knowledgeDb) {
			for (const item of approvedItems) {
				await this.deps.knowledgeDb.syncSingleWrittenFileImmediate(this.deps.workspace, item.relToWorkspace);
			}
		}

		if (this.deps.sourceIndex) {
			for (const item of approvedItems) {
				if (item.op === "delete") continue;
				this.deps.sourceIndex.record(
					{
						kind: item.zone === "experience" ? "experience" : "note",
						key: item.relToWorkspace,
						op: item.op === "create" ? "create" : "write",
					},
					this.deps.workspace.root,
				);
			}
		}

		const gitPaths = [...approvedItems.map((i) => i.relToKnowledge), "notes/_index.md"];
		const gitRes = commitKnowledgePaths(
			this.deps.workspace.knowledgeDir,
			gitPaths,
			commitMessage.trim() || `docs(knowledge): update ${approvedItems.length} knowledge files`,
		);

		return {
			status: "committed",
			appliedPaths: approvedItems.map((i) => i.relToWorkspace),
			excludedPaths,
			autoExemptedCount,
			approvalPrompted,
			...(gitRes.commitSha ? { commitSha: gitRes.commitSha } : {}),
			brokenWikilinks,
			warnings,
		};
	}
}

async function interactiveTuiChangesetApprover(
	items: readonly PreparedChangesetItem[],
	commitMessage: string,
	ctx?: ExtensionContext,
): Promise<ChangesetApprovalDecision> {
	if (!ctx || !ctx.hasUI) {
		throw new AssistantError(
			"USER_REJECTED",
			"无交互式 TUI 上下文（Headless 模式），涉及已有笔记修改、单轮超 3 篇新建或 experience/ 行动经验变更一律 fail-closed 拒绝。",
		);
	}

	const excluded = new Set<string>();

	while (true) {
		const activeItems = items.filter((i) => !excluded.has(i.relToWorkspace));
		const summaryHeader = [
			`[知识库变更集审批 (PA-MEM-01)] 提交说明: ${commitMessage}`,
			...items.map((item) => {
				const mark = excluded.has(item.relToWorkspace) ? "[已排除]" : `[${item.op.toUpperCase()}]`;
				const badge = item.zone === "experience" ? " (行动经验强审)" : "";
				return `  ${mark} ${item.relToWorkspace}${badge}`;
			}),
		].join("\n");

		const options = [
			`全部批准写入 (${activeItems.length} 个文件)`,
			...items.map((i) => `预览单文件 Diff / 切换排除: ${i.relToWorkspace}`),
			"全部取消 (Cancel)",
		];

		const choice = await ctx.ui.select(summaryHeader, options);
		if (!choice || choice === "全部取消 (Cancel)") {
			return { action: "cancel_all", reason: "用户在 TUI 变更集面板选择了取消。" };
		}

		if (choice.startsWith("全部批准写入")) {
			if (excluded.size > 0) {
				return { action: "exclude_files", excludedRelPaths: [...excluded] };
			}
			return { action: "approve_all" };
		}

		const targetItem = items.find((i) => choice.endsWith(i.relToWorkspace));
		if (targetItem) {
			const renderedDiff = targetItem.unifiedDiff ? renderDiff(targetItem.unifiedDiff) : "(无文本差异)";
			const isExcluded = excluded.has(targetItem.relToWorkspace);
			const subChoice = await ctx.ui.select(
				`[${targetItem.op.toUpperCase()}] ${targetItem.relToWorkspace}\n\n${renderedDiff}`,
				[
					"返回变更集列表 (Keep)",
					isExcluded
						? `恢复包含此文件 (${targetItem.relToWorkspace})`
						: `排除此文件 (${targetItem.relToWorkspace})`,
				],
			);
			if (subChoice?.startsWith("排除此文件")) {
				excluded.add(targetItem.relToWorkspace);
			} else if (subChoice?.startsWith("恢复包含此文件")) {
				excluded.delete(targetItem.relToWorkspace);
			}
		}
	}
}

function collectBrokenWikilinks(
	workspace: WorkspacePaths,
	items: readonly PreparedChangesetItem[],
): Array<{ file: string; target: string }> {
	const existingStems = new Set<string>();
	const walk = (dir: string) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile()) {
				const stem = basename(entry.name, extname(entry.name)).toLowerCase();
				const relFromNotes = relative(workspace.notesDir, full)
					.replace(/\\/g, "/")
					.replace(/\.[^.]+$/, "")
					.toLowerCase();
				existingStems.add(stem);
				existingStems.add(relFromNotes);
			}
		}
	};
	walk(workspace.notesDir);

	const broken: Array<{ file: string; target: string }> = [];
	for (const item of items) {
		if (item.op === "delete" || !item.nextContent || !item.relToWorkspace.toLowerCase().endsWith(".md")) continue;
		for (const link of extractMarkdownWikilinks(item.nextContent)) {
			const normLink = link
				.replace(/\.md$/i, "")
				.replace(/^notes\//i, "")
				.toLowerCase();
			const linkBase = basename(normLink);
			if (!existingStems.has(normLink) && !existingStems.has(linkBase)) {
				broken.push({ file: item.relToWorkspace, target: link });
			}
		}
	}
	return broken;
}

const ApplyNoteChangesetParams = Type.Object({
	operations: Type.Array(
		Type.Object({
			op: Type.Union([Type.Literal("create"), Type.Literal("update"), Type.Literal("delete")], {
				description: "文件操作类型：create（新建）| update（修改）| delete（删除）",
			}),
			path: Type.String({
				description:
					"目标路径（仅限 knowledge/notes/** 或 knowledge/experience/*.md，支持简写 notes/... 或 experience/...）",
			}),
			content: Type.Optional(
				Type.String({ description: "create 或 update 时的完整文件内容（含 YAML frontmatter）" }),
			),
		}),
		{ minItems: 1, description: "本批原子变更操作列表" },
	),
	commitMessage: Type.String({
		description: "单仓 main 分支 Git 提交说明（如 docs(notes): 整理 Q4 财务对账规范）",
	}),
});

/**
 * Attach `apply_note_changeset` tool and per-turn new-note quota reset onto pi's ExtensionAPI.
 */
export function attachNoteChangesetModule(
	pi: ExtensionAPI,
	deps: NoteChangesetControllerDeps,
): NoteChangesetController {
	const controller = new NoteChangesetController(deps);

	pi.on("before_agent_start", () => {
		controller.resetTurnQuota();
		return undefined;
	});

	pi.registerTool({
		name: "apply_note_changeset",
		label: "Apply Knowledge Note Changeset",
		description:
			"在单仓无分支（main）下新建、修改或批量整理个人笔记（knowledge/notes/）与行动经验（knowledge/experience/）：notes/ 单轮新建 <=3 篇免弹窗直写，修改已有笔记、超 3 篇批量新建或任何 experience/*.md 变更均展示 Diff 汇总审批，锁 base_sha256 防 TOCTOU 覆盖，写后自动刷新 _index.md、同步 FTS5 并提交 Git。",
		promptSnippet:
			"受控新建/修改/批量整理 knowledge/notes/ 笔记与 experience/ 行动经验（含 TOCTOU 保护与即时索引同步）",
		executionMode: "sequential",
		parameters: ApplyNoteChangesetParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const res = await controller.executeChangeset(params.operations, params.commitMessage, ctx);
			if (deps.sourceIndex && res.status === "committed") {
				pi.appendEntry(SOURCE_INDEX_CUSTOM_TYPE, {
					entries: deps.sourceIndex.getAllEntries(),
				});
			}

			if (res.status === "cancelled") {
				return {
					content: [{ type: "text", text: `变更集未执行：${res.warnings.join("；") || "用户已取消"}` }],
					details: res,
				};
			}

			const lines = [
				`知识库变更集已落盘（共应用 ${res.appliedPaths.length} 个文件${res.commitSha ? `，Git commit=${res.commitSha.slice(0, 8)}` : ""}）：`,
				...res.appliedPaths.map((p) => `- ${p}`),
				...(res.excludedPaths.length > 0 ? [`已按用户要求跳过：${res.excludedPaths.join(", ")}`] : []),
				...(res.warnings.length > 0 ? [`提示：${res.warnings.join("；")}`] : []),
			];
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: res,
			};
		},
	});

	return controller;
}
