// Two-layer progressive compaction (1A C1 write-time spill + `[1B]` C2 task-aware structured summary),
// branch-isolated `/pin` & `/unpin` (20% hard cap), low-yield <15% cooldown debounce, 2-failure circuit breaker,
// and active-branch literal/ReDoS-safe `search_session_history` tool (PA-CTX-02).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model, TextContent, Usage } from "@earendil-works/pi-ai";
import {
	type CompactionEntryDraft,
	type CompactionResult,
	type ExtensionAPI,
	findCutPoint,
	formatSize,
	parseSessionEntries,
	type SessionEntry,
	sessionEntryToContextMessages,
	truncateHead,
	truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AssistantConfig } from "../config.ts";
import { AssistantError } from "../errors.ts";
import { isSubpathOrEqual, normalizeWindowsPath } from "../runtime/path-utils.ts";
import { generateUlid } from "../runtime/ulid.ts";
import type { WorkspacePaths } from "../workspace.ts";
import type { ActiveSkillRecord } from "./project-context.ts";
import { SOURCE_INDEX_CUSTOM_TYPE, type SourceIndexStore } from "./source-index.ts";
import type { TodoItem, TodoStore } from "./todo.ts";
import {
	computeC2SoftThreshold,
	estimateConversationTokens,
	estimateTextTokens,
	HARD_CONTEXT_WINDOW_RATIO,
} from "./token-estimator.ts";

export interface C1SpillResult {
	spilled: boolean;
	artifactPath?: string;
	artifactRelPath?: string;
	previewText: string;
	bytes: number;
	lineCount: number;
	antiMatryoshkaBlocked?: boolean;
}

export interface PinnedAnchor {
	pinId: string;
	kind: "text" | "entry";
	entryId?: string;
	content: string;
	tokenEstimate: number;
	createdAt: string;
}

export interface SessionHistoryHit {
	entryId: string;
	role: string;
	timestamp: string;
	snippet: string;
	onCurrentBranch: boolean;
}

// Keep L3SummaryRequest / L3SummarizerFn aliases so cli.ts / existing tests compile seamlessly
export interface L3SummaryRequest {
	messages: AgentMessage[];
	turnPrefixMessages?: AgentMessage[];
	isSplitTurn?: boolean;
	model?: Model<Api>;
	reserveTokens?: number;
	apiKey?: string;
	customInstructions?: string;
	previousSummary?: string;
	thinkingLevel?: ThinkingLevel;
	signal?: AbortSignal;
	sessionId?: string;
}

export type C2SummarizerFn = (request: L3SummaryRequest) => Promise<{ text: string; usage?: Usage }>;
export type L3SummarizerFn = C2SummarizerFn;

export const PINNED_ANCHORS_CUSTOM_TYPE = "pinned_anchors";
export const C1_DEFAULT_MAX_BYTES = 8192;
export const C1_DEFAULT_MAX_LINES = 200;
export const MAX_CONSECUTIVE_C2_FAILURES = 2;

const ITEM_LIST_TOOLS = new Set(["search_knowledge", "memory_search", "search_session_history", "grep", "find", "ls"]);

// Detect nested quantifiers like `(a+)+`, `([a-z]*)*`, `(.+)+` that cause catastrophic backtracking (ReDoS)
const REDOS_NESTED_QUANTIFIER_REGEX = /\([^()]*[+*?][^()]*\)[+*{]/;

const SearchSessionHistoryParams = Type.Object({
	query: Type.String({ description: "检索关键词或正则模式（默认字面量匹配且仅在当前活跃分支检索）" }),
	includeAllBranches: Type.Optional(
		Type.Boolean({ description: "是否跨全部分支检索（默认 false，开启后非活跃分支结果会标注 [非当前分支]）" }),
	),
	regex: Type.Optional(
		Type.Boolean({
			description: "是否按正则表达式匹配（默认 false 字面量；开启时模式长度 <= 200 且做防 ReDoS 校验）",
		}),
	),
	limit: Type.Optional(Type.Integer({ description: "返回条数上限，默认 10，最大 30", minimum: 1, maximum: 30 })),
});

/**
 * 1A C1 Write-Time Spill + Frozen Preview (Section 2.4):
 * - Exempts ONLY `read`!
 * - Anti-Matryoshka Guard: when `bash` / `grep` / `powershell` targets `evidence/artifacts/`, NEVER spills a second artifact!
 * - Structured search/list tools (`search_knowledge`, `grep`, etc.) truncate along complete item/line boundaries.
 */
export function processC1ToolOutput(params: {
	toolName: string;
	toolCallId: string;
	toolInput: Record<string, unknown>;
	fullText: string;
	workspaceRoot: string;
	artifactsDir: string;
	sessionId: string;
	cwd: string;
	maxBytes?: number;
	maxLines?: number;
}): C1SpillResult {
	const bytes = Buffer.byteLength(params.fullText, "utf8");
	const lines = params.fullText.split(/\r?\n/);
	const maxBytes = params.maxBytes ?? C1_DEFAULT_MAX_BYTES;
	const maxLines = params.maxLines ?? C1_DEFAULT_MAX_LINES;

	// White-list: ONLY `read` is exempt from C1!
	if (params.toolName === "read" || (bytes <= maxBytes && lines.length <= maxLines)) {
		return {
			spilled: false,
			previewText: params.fullText,
			bytes,
			lineCount: lines.length,
		};
	}

	// Anti-Matryoshka Guard: inspect if command/path targets `evidence/artifacts`
	if (isTargetingArtifactsDir(params.toolName, params.toolInput, params.workspaceRoot, params.cwd)) {
		const head = truncateHead(params.fullText, { maxBytes: Math.floor(maxBytes * 0.75), maxLines: 80 });
		const preview = [
			`[C1 防套娃截断: 检测到对 evidence/artifacts/ 执行 ${params.toolName} 产出超长输出 (${lines.length} 行, ${formatSize(bytes)})，禁止二次落盘新 artifact。请改用 read(path, offset, limit) 分段读取原文件]`,
			head.content,
		].join("\n");
		return {
			spilled: false,
			previewText: preview,
			bytes,
			lineCount: lines.length,
			antiMatryoshkaBlocked: true,
		};
	}

	const safeSession = sanitizeSegment(params.sessionId);
	const sessionArtDir = join(params.artifactsDir, safeSession);
	mkdirSync(sessionArtDir, { recursive: true });

	const safeCallId = sanitizeSegment(params.toolCallId || generateUlid("art"));
	const fileName = `art-${safeCallId}.txt`;
	const artifactPath = join(sessionArtDir, fileName);
	const previewCachePath = join(sessionArtDir, `art-${safeCallId}.preview.txt`);
	const artifactRelPath = `evidence/artifacts/${safeSession}/${fileName}`;

	if (existsSync(artifactPath) && existsSync(previewCachePath)) {
		return {
			spilled: true,
			artifactPath,
			artifactRelPath,
			previewText: readFileSync(previewCachePath, "utf8"),
			bytes,
			lineCount: lines.length,
		};
	}

	writeFileSync(artifactPath, params.fullText, "utf8");

	let previewText: string;
	if (ITEM_LIST_TOOLS.has(params.toolName)) {
		previewText = buildItemWiseFrozenPreview(
			params.toolName,
			artifactRelPath,
			params.fullText,
			bytes,
			lines.length,
			maxBytes,
		);
	} else {
		const head = truncateHead(params.fullText, { maxBytes: 3072, maxLines: 30 });
		const tail = truncateTail(params.fullText, { maxBytes: 2048, maxLines: 20 });
		previewText = [
			`[C1 已落盘冻结预览 | tool=${params.toolName} | 共 ${lines.length} 行, ${formatSize(bytes)} | 完整输出见: ${artifactRelPath}（按需用 read(offset, limit) 精读）]`,
			"--- [头部预览] ---",
			head.content,
			"--- [中间已省略] ---",
			tail.content,
		].join("\n");
	}

	writeFileSync(previewCachePath, previewText, "utf8");
	return {
		spilled: true,
		artifactPath,
		artifactRelPath,
		previewText,
		bytes,
		lineCount: lines.length,
	};
}

/** Convenience wrapper used by `web.ts` to spill large external tool payloads to `evidence/artifacts/<session>/`. */
export function spillLargeToolOutput(params: {
	artifactsDir: string;
	sessionId: string;
	toolCallId: string;
	toolName: string;
	fullText: string;
	maxBytes?: number;
	maxLines?: number;
}): { artifactPath: string; previewText: string } | null {
	const wsRoot = join(params.artifactsDir, "..", "..");
	const res = processC1ToolOutput({
		toolName: params.toolName,
		toolCallId: params.toolCallId,
		toolInput: {},
		fullText: params.fullText,
		workspaceRoot: wsRoot,
		artifactsDir: params.artifactsDir,
		sessionId: params.sessionId,
		cwd: wsRoot,
		maxBytes: params.maxBytes,
		maxLines: params.maxLines,
	});
	if (!res.spilled || !res.artifactPath) return null;
	return {
		artifactPath: res.artifactPath,
		previewText: res.previewText,
	};
}

function isTargetingArtifactsDir(
	toolName: string,
	input: Record<string, unknown>,
	workspaceRoot: string,
	cwd: string,
): boolean {
	if (
		toolName !== "bash" &&
		toolName !== "powershell" &&
		toolName !== "grep" &&
		toolName !== "find" &&
		toolName !== "ls"
	) {
		return false;
	}
	const normArtifacts = `${normalizeWindowsPath(workspaceRoot)}/evidence/artifacts`;
	if (typeof input.path === "string" && input.path.trim()) {
		const normPath = normalizeWindowsPath(input.path, cwd);
		if (isSubpathOrEqual(normPath, normArtifacts)) return true;
	}
	if (typeof input.command === "string") {
		const cmdNorm = input.command.replace(/\\/g, "/").toLowerCase();
		if (cmdNorm.includes("evidence/artifacts") || cmdNorm.includes(normArtifacts)) {
			return true;
		}
	}
	return false;
}

function buildItemWiseFrozenPreview(
	toolName: string,
	artifactRelPath: string,
	fullText: string,
	totalBytes: number,
	totalLines: number,
	maxBytes: number,
): string {
	// Split on numbered result blocks `\n\n` or newline items without chopping a single item mid-line
	const blocks = fullText.includes("\n\n") ? fullText.split(/\n{2,}/) : fullText.split(/\r?\n/);
	const kept: string[] = [];
	const sep = fullText.includes("\n\n") ? "\n\n" : "\n";
	const budget = Math.max(1024, Math.floor(maxBytes * 0.65));
	let usedBytes = 0;

	for (const blk of blocks) {
		const b = Buffer.byteLength(blk, "utf8");
		if (kept.length > 0 && usedBytes + b > budget) {
			break;
		}
		if (kept.length === 0 && b > budget) {
			kept.push(truncateHead(blk, { maxBytes: budget, maxLines: 40 }).content);
			break;
		}
		kept.push(blk);
		usedBytes += b + 2;
	}

	return [
		`[Top-${kept.length}/${blocks.length} 条完整结果预览，全量 ${formatSize(totalBytes)} (${totalLines} 行) 已落盘至 ${artifactRelPath}（tool=${toolName}）]`,
		kept.join(sep),
	].join("\n");
}

/**
 * Branch-isolated `/pin` & `/unpin` store (`[1B]` Section 2.4):
 * - Enforces hard addition cap `<= softThreshold * pinMaxRatio` (default `20%`)
 * - Never silently drops existing pins if window shrinks later (`> 20%` warns, `> 50%` pauses auto-C2).
 */
export class PinStore {
	private pins: PinnedAnchor[] = [];

	reset(): void {
		this.pins = [];
	}

	getAll(): PinnedAnchor[] {
		return this.pins.map((p) => ({ ...p }));
	}

	getTotalTokens(): number {
		let sum = 0;
		for (const p of this.pins) sum += p.tokenEstimate;
		return sum;
	}

	/** Add a text or entry pin while enforcing the 20% softThreshold hard cap! */
	addPin(
		input: { kind: "text" | "entry"; content: string; entryId?: string },
		options: { softThresholdTokens: number; pinMaxRatio?: number; now?: Date },
	): { ok: true; pin: PinnedAnchor; totalTokens: number } | { ok: false; reason: string } {
		const text = input.content.trim();
		if (!text) {
			return { ok: false, reason: "钉住内容不能为空。" };
		}
		const maxRatio = options.pinMaxRatio ?? 0.2;
		const capTokens = Math.floor(options.softThresholdTokens * maxRatio);
		const addTokens = estimateTextTokens(text);
		const currentTokens = this.getTotalTokens();

		if (currentTokens + addTokens > capTokens) {
			return {
				ok: false,
				reason: `/pin 容量超限：当前已钉住 ${currentTokens} Tokens，新增需 ${addTokens} Tokens，超过压缩阈值 20% 硬上限（${capTokens} Tokens）。请先执行 /unpin 释放旧锚点。`,
			};
		}

		if (input.entryId && this.pins.some((p) => p.entryId === input.entryId)) {
			return { ok: false, reason: `历史消息节点 ${input.entryId} 已在钉住列表中。` };
		}

		const pin: PinnedAnchor = {
			pinId: generateUlid("pin"),
			kind: input.kind,
			...(input.entryId ? { entryId: input.entryId } : {}),
			content: text,
			tokenEstimate: addTokens,
			createdAt: (options.now ?? new Date()).toISOString(),
		};
		this.pins.push(pin);
		return { ok: true, pin, totalTokens: currentTokens + addTokens };
	}

	removePin(idOrIndex: string): PinnedAnchor | undefined {
		const trimmed = idOrIndex.trim();
		let idx = this.pins.findIndex((p) => p.pinId === trimmed || p.entryId === trimmed);
		if (idx < 0 && /^\d+$/.test(trimmed)) {
			const oneBased = Number.parseInt(trimmed, 10) - 1;
			if (oneBased >= 0 && oneBased < this.pins.length) {
				idx = oneBased;
			}
		}
		if (idx < 0) return undefined;
		const [removed] = this.pins.splice(idx, 1);
		return removed;
	}

	/** Check pin budget health against current `softThresholdTokens` (in case model/window changed mid-session). */
	evaluatePinRatioStatus(
		softThresholdTokens: number,
		pinMaxRatio = 0.2,
	): "ok" | "warn_over_20pct" | "pause_over_50pct" {
		if (softThresholdTokens <= 0) return "ok";
		const total = this.getTotalTokens();
		if (total > Math.floor(softThresholdTokens * 0.5)) {
			return "pause_over_50pct";
		}
		if (total > Math.floor(softThresholdTokens * pinMaxRatio)) {
			return "warn_over_20pct";
		}
		return "ok";
	}

	replayFromBranch(branchEntries: readonly SessionEntry[]): PinnedAnchor[] {
		let latest: PinnedAnchor[] = [];
		for (const entry of branchEntries) {
			if (
				entry.type === "custom" &&
				(entry.customType === PINNED_ANCHORS_CUSTOM_TYPE || entry.customType === "assistant-pin-state")
			) {
				const data = entry.data as { pins?: unknown } | undefined;
				if (Array.isArray(data?.pins)) {
					latest = data.pins
						.filter(
							(x): x is PinnedAnchor =>
								typeof x === "object" && x !== null && typeof (x as PinnedAnchor).content === "string",
						)
						.map((p) => ({
							pinId: typeof p.pinId === "string" ? p.pinId : generateUlid("pin"),
							kind: p.kind === "entry" ? "entry" : "text",
							...(typeof p.entryId === "string" ? { entryId: p.entryId } : {}),
							content: p.content,
							tokenEstimate:
								typeof p.tokenEstimate === "number" ? p.tokenEstimate : estimateTextTokens(p.content),
							createdAt: typeof p.createdAt === "string" ? p.createdAt : "",
						}));
				}
			}
		}
		this.pins = latest;
		return this.getAll();
	}
}

/**
 * 2-failure circuit breaker + low-yield `< 15%` cooldown debounce for `[1B]` C2 automatic compaction (Section 2.4).
 */
export class CompactionCircuitBreaker {
	private consecutiveFailures = 0;
	private cooldownBaselineTokens: number | null = null;
	private cooldownUnlockDeltaTokens = 0;

	recordSuccess(
		tokensBefore: number,
		tokensAfter: number,
		softThresholdTokens: number,
		hardWindowTokens: number,
	): {
		enteredCooldown: boolean;
		freedRatio: number;
	} {
		this.consecutiveFailures = 0;
		const freed = Math.max(0, tokensBefore - tokensAfter);
		const freedRatio = tokensBefore > 0 ? freed / tokensBefore : 1;

		// Low-yield < 15% and still above softThreshold (while safely below 90% hard window) -> enter cooldown!
		if (freedRatio < 0.15 && tokensAfter >= softThresholdTokens && tokensAfter < hardWindowTokens) {
			this.cooldownBaselineTokens = tokensAfter;
			this.cooldownUnlockDeltaTokens = Math.max(4000, Math.floor(softThresholdTokens * 0.15));
			return { enteredCooldown: true, freedRatio };
		}

		this.cooldownBaselineTokens = null;
		this.cooldownUnlockDeltaTokens = 0;
		return { enteredCooldown: false, freedRatio };
	}

	recordFailure(): { circuitOpen: boolean; failures: number } {
		this.consecutiveFailures += 1;
		return {
			circuitOpen: this.isOpen(),
			failures: this.consecutiveFailures,
		};
	}

	isOpen(): boolean {
		return this.consecutiveFailures >= MAX_CONSECUTIVE_C2_FAILURES;
	}

	getFailureCount(): number {
		return this.consecutiveFailures;
	}

	isCoolingDown(currentTokens: number, hardWindowTokens: number): boolean {
		if (currentTokens >= hardWindowTokens) {
			return false;
		}
		if (this.cooldownBaselineTokens === null) {
			return false;
		}
		if (currentTokens - this.cooldownBaselineTokens >= this.cooldownUnlockDeltaTokens) {
			this.cooldownBaselineTokens = null;
			this.cooldownUnlockDeltaTokens = 0;
			return false;
		}
		return true;
	}

	reset(): void {
		this.consecutiveFailures = 0;
		this.cooldownBaselineTokens = null;
		this.cooldownUnlockDeltaTokens = 0;
	}
}

/**
 * Deterministic active-branch / all-branch `search_session_history` implementation:
 * - Defaults to active branch ONLY (`branchEntries`)
 * - Defaults to literal case-insensitive match and EXCLUDES `reasoning_content` / `thinking` blocks!
 * - `regex: true` enforces pattern length `<= 200`, blocks nested ReDoS quantifiers, and enforces time budget.
 */
export function searchSessionHistoryEntries(options: {
	activeBranchEntries: readonly SessionEntry[];
	allSessionEntries?: readonly SessionEntry[];
	query: string;
	includeAllBranches?: boolean;
	regex?: boolean;
	limit?: number;
}): SessionHistoryHit[] {
	const rawQuery = options.query.trim();
	if (!rawQuery) return [];
	const limit = Math.min(30, Math.max(1, options.limit ?? 10));

	let matcher: (haystack: string) => boolean;
	if (options.regex) {
		if (rawQuery.length > 200) {
			throw new AssistantError("TOOL_EXECUTION_ERROR", "正则表达式长度不能超过 200 字符（防 ReDoS 保护）。");
		}
		if (REDOS_NESTED_QUANTIFIER_REGEX.test(rawQuery)) {
			throw new AssistantError("TOOL_EXECUTION_ERROR", "正则表达式包含高风险嵌套量词，已被防 ReDoS 规则拦截。");
		}
		let compiled: RegExp;
		try {
			compiled = new RegExp(rawQuery, "i");
		} catch (error) {
			throw new AssistantError(
				"TOOL_EXECUTION_ERROR",
				`正则表达式语法错误：${error instanceof Error ? error.message : String(error)}`,
			);
		}
		matcher = (haystack: string) => compiled.test(haystack);
	} else {
		const needle = rawQuery.toLowerCase();
		matcher = (haystack: string) => haystack.toLowerCase().includes(needle);
	}

	const activeBranchIds = new Set(options.activeBranchEntries.map((e) => e.id));
	const pool =
		options.includeAllBranches && options.allSessionEntries ? options.allSessionEntries : options.activeBranchEntries;

	const hits: SessionHistoryHit[] = [];
	const deadlineMs = Date.now() + 250; // Hard 250ms ReDoS / scan guard

	// Search newest-first so most relevant recent history surfaces first
	for (let i = pool.length - 1; i >= 0 && hits.length < limit; i--) {
		if (Date.now() > deadlineMs) {
			throw new AssistantError(
				"TOOL_EXECUTION_ERROR",
				"会话历史正则检索超时（防 ReDoS 保护已中止扫描），请改用字面量查询。",
			);
		}
		const entry = pool[i];
		if (!entry || entry.type !== "message") continue;
		const msg = entry.message;

		// Extract visible text ONLY (strictly excluding `thinking` / `reasoning_content`!)
		const visibleText = extractVisibleNonThinkingText(msg);
		if (!visibleText) continue;

		if (matcher(visibleText)) {
			const onCurrentBranch = activeBranchIds.has(entry.id);
			hits.push({
				entryId: entry.id,
				role: msg.role,
				timestamp: entry.timestamp,
				snippet: buildMatchSnippet(visibleText, rawQuery, options.regex ?? false),
				onCurrentBranch,
			});
		}
	}

	return hits;
}

function extractVisibleNonThinkingText(msg: AgentMessage): string {
	if (msg.role === "user") {
		if (typeof msg.content === "string") return msg.content;
		return msg.content
			.filter((b): b is TextContent => b.type === "text")
			.map((b) => b.text)
			.join("\n");
	}
	if (msg.role === "assistant") {
		// Strictly take `type === "text"` and `toolCall` name/args; NEVER `type === "thinking"` or `reasoning_content`!
		const parts: string[] = [];
		for (const block of msg.content) {
			if (block.type === "text") {
				parts.push(block.text);
			} else if (block.type === "toolCall") {
				parts.push(`[toolCall:${block.name}] ${JSON.stringify(block.arguments)}`);
			}
		}
		return parts.join("\n");
	}
	if (msg.role === "toolResult") {
		if (msg.toolName === "search_session_history") return ""; // Avoid self-echo noise
		return msg.content
			.filter((b): b is TextContent => b.type === "text")
			.map((b) => b.text)
			.join("\n");
	}
	return "";
}

function buildMatchSnippet(text: string, query: string, isRegex: boolean): string {
	const single = text.replace(/\s+/g, " ").trim();
	if (single.length <= 200) return single;
	let pos = -1;
	if (!isRegex) {
		pos = single.toLowerCase().indexOf(query.toLowerCase());
	} else {
		try {
			const m = new RegExp(query, "i").exec(single);
			pos = m ? m.index : -1;
		} catch {
			pos = -1;
		}
	}
	if (pos < 0) return `${single.slice(0, 200)}...`;
	const start = Math.max(0, pos - 70);
	const end = Math.min(single.length, pos + 130);
	return `${start > 0 ? "..." : ""}${single.slice(start, end)}${end < single.length ? "..." : ""}`;
}

/**
 * Assemble the final `[1B]` C2 compaction summary by combining the 5-slot LLM text
 * (`Goal / Constraints / Decisions / Failed Attempts / Next Steps` + optional `Progress In Current Turn`)
 * with deterministic `<pinned_requirements>` and `<external_state_snapshot>` (NEVER rewritten by LLM!).
 */
export function buildC2StructuredCompactionMarkdown(params: {
	llmFiveSlotBody: string;
	turnPrefixProgress?: string;
	pins: readonly PinnedAnchor[];
	activeSkills: readonly Pick<ActiveSkillRecord, "name" | "path">[];
	todos: readonly TodoItem[];
	activeTaskId: string | null;
	sourceIndexStore: SourceIndexStore;
	sourceIndexMaxTokens?: number;
}): { markdown: string; sourceIndexTokens: number } {
	const sections: string[] = [ensureFiveSlotHeadings(params.llmFiveSlotBody.trim())];

	if (params.turnPrefixProgress && params.turnPrefixProgress.trim().length > 0) {
		sections.push(`## Progress In Current Turn\n${params.turnPrefixProgress.trim()}`);
	}

	if (params.pins.length > 0) {
		const pinLines = params.pins.map((p) => `- ${p.entryId ? `[entry:${p.entryId}] ` : ""}${p.content}`);
		sections.push(`<pinned_requirements>\n${pinLines.join("\n")}\n</pinned_requirements>`);
	}

	const srcView = params.sourceIndexStore.renderForCompactionView(params.sourceIndexMaxTokens ?? 800);
	const skillLines =
		params.activeSkills.length > 0
			? params.activeSkills.map((s) => `    - ${s.name} (${s.path.replace(/\\/g, "/")})`).join("\n")
			: "    - (none)";

	const visibleTodos = params.activeTaskId
		? params.todos.filter((t) => t.taskId === params.activeTaskId)
		: params.todos.filter((t) => !(t.status === "cancelled" && t.cancelled_by === "system"));
	const todoLines =
		visibleTodos.length > 0
			? visibleTodos
					.map((t) => `    - [${t.status}${t.verified ? ", verified" : ""}] ${t.id}: ${t.title}`)
					.join("\n")
			: "    - (none)";

	const indentedSources = srcView.text
		.split("\n")
		.map((l) => `    ${l}`)
		.join("\n");

	sections.push(
		[
			'<external_state_snapshot note="todo/activeSkills 为压缩时刻快照，动态状态以最新 agent_status 为准">',
			"  <active_skills>",
			skillLines,
			"  </active_skills>",
			`  <todos taskId="${params.activeTaskId ?? "none"}">`,
			todoLines,
			"  </todos>",
			`  <source_index viewBudgetTokens="${params.sourceIndexMaxTokens ?? 800}">`,
			indentedSources,
			"  </source_index>",
			"</external_state_snapshot>",
		].join("\n"),
	);

	return {
		markdown: sections.join("\n\n"),
		sourceIndexTokens: srcView.tokens,
	};
}

function ensureFiveSlotHeadings(raw: string): string {
	const required = ["## Goal", "## Constraints", "## Decisions", "## Failed Attempts", "## Next Steps"];
	const hasAll = required.every((h) => raw.includes(h));
	if (hasAll) return raw;
	if (!raw) {
		return required.map((h) => `${h}\n- (待补充)`).join("\n\n");
	}
	const missing = required.filter((h) => !raw.includes(h));
	return `${raw}\n\n${missing.map((h) => `${h}\n- (无新增记录)`).join("\n\n")}`;
}

/** Build deterministic degraded fallback summary when C2 circuit breaker opens (`COMPACTION_CIRCUIT_OPEN`). */
export function buildCircuitOpenFallbackSummary(params: {
	pins: readonly PinnedAnchor[];
	activeSkills: readonly Pick<ActiveSkillRecord, "name" | "path">[];
	todos: readonly TodoItem[];
	activeTaskId: string | null;
	sourceIndexStore: SourceIndexStore;
	sourceIndexMaxTokens?: number;
}): string {
	const fallbackBody = [
		"## Goal",
		"- [COMPACTION_CIRCUIT_OPEN: C2 自动摘要连续失败 2 次已触发熔断降级，以下保留外置核心状态与最近对话原文；可用 search_session_history 回查早期细节]",
		"## Constraints",
		"- 严格遵守 <pinned_requirements> 与静态前缀指令规则",
		"## Decisions",
		"- 已启用 90% 硬窗口保留轮次兜底截断",
		"## Failed Attempts",
		"- 云端 C2 摘要调用连续失败 2 次",
		"## Next Steps",
		"- 按 <todos> 当前进度继续推进，或提示用户手动执行 /compact 重置熔断器",
	].join("\n");

	return buildC2StructuredCompactionMarkdown({
		llmFiveSlotBody: fallbackBody,
		pins: params.pins,
		activeSkills: params.activeSkills,
		todos: params.todos,
		activeTaskId: params.activeTaskId,
		sourceIndexStore: params.sourceIndexStore,
		sourceIndexMaxTokens: params.sourceIndexMaxTokens,
	}).markdown;
}

export interface AttachCompactionOptions {
	summarizer?: C2SummarizerFn;
	sourceIndexStore: SourceIndexStore;
	getActiveSkills?: () => readonly ActiveSkillRecord[];
	getContextWindowTokens?: () => number;
	onBeforeC2CompactEnqueueDistill?: (sessionId: string, branchEntries: readonly SessionEntry[]) => void;
}

export interface AttachedCompactionController {
	pinStore: PinStore;
	breaker: CompactionCircuitBreaker;
	sourceIndexStore: SourceIndexStore;
}

/**
 * Attach 1A C1 write-time spill, `search_session_history`, `[1B]` `/pin` + `/unpin`,
 * and `[1B]` C2 synchronous boundary compaction (`turn_end` / `agent_before_settle` + `session_before_compact`)
 * onto pi's ExtensionAPI.
 */
export function attachCompactionModule(
	pi: ExtensionAPI,
	runtime: { config: AssistantConfig; workspace: WorkspacePaths },
	todoStore: TodoStore,
	options: AttachCompactionOptions,
): AttachedCompactionController {
	const pinStore = new PinStore();
	const breaker = new CompactionCircuitBreaker();
	const sourceIndexStore = options.sourceIndexStore;

	const getContextWindow = (): number =>
		options.getContextWindowTokens ? options.getContextWindowTokens() : runtime.config.models.primary.contextWindow;

	const getSoftThreshold = (): number =>
		computeC2SoftThreshold(
			getContextWindow(),
			runtime.config.context.compaction.maxSoftTokens,
			runtime.config.context.compaction.ratioThreshold,
		);

	pi.on("session_start", (_event, ctx) => {
		const branch = ctx.sessionManager.getBranch();
		pinStore.replayFromBranch(branch);
		sourceIndexStore.replayFromBranch(branch);
		breaker.reset();
	});

	pi.on("session_tree", (_event, ctx) => {
		const branch = ctx.sessionManager.getBranch();
		pinStore.replayFromBranch(branch);
		sourceIndexStore.replayFromBranch(branch);
	});

	pi.on("before_agent_start", (event) => {
		if (event.messageType === "user") {
			sourceIndexStore.advanceTurn();
		}
	});

	// 1A C1 Write-Time Spill + SourceIndex capture on `tool_result`
	pi.on("tool_result", (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		let didRecordSource = false;

		// Record file / URL / failed command into SourceIndex
		const rawPath = typeof event.input.path === "string" ? event.input.path.trim() : "";
		if (!event.isError && rawPath) {
			if (event.toolName === "read") {
				sourceIndexStore.record({ kind: "file", key: rawPath, op: "read" }, ctx.cwd);
				didRecordSource = true;
			} else if (event.toolName === "edit") {
				sourceIndexStore.record({ kind: "file", key: rawPath, op: "edit" }, ctx.cwd);
				didRecordSource = true;
			} else if (event.toolName === "write") {
				sourceIndexStore.record({ kind: "file", key: rawPath, op: "write" }, ctx.cwd);
				didRecordSource = true;
			}
		}
		if (!event.isError && event.toolName === "fetch_url" && typeof event.input.url === "string") {
			sourceIndexStore.record({ kind: "url", key: event.input.url, op: "fetch" });
			didRecordSource = true;
		}
		if (event.isError && (event.toolName === "bash" || event.toolName === "powershell")) {
			const cmd = typeof event.input.command === "string" ? event.input.command.slice(0, 120) : event.toolName;
			sourceIndexStore.record({ kind: "failed_command", key: `${event.toolName}: ${cmd}`, op: "exec_fail" });
			didRecordSource = true;
		}

		let modifiedContent: typeof event.content | undefined;
		if (runtime.config.flags.c1Offload && event.toolName !== "read") {
			const textBlocks = event.content.filter((b): b is TextContent => b.type === "text");
			if (textBlocks.length > 0) {
				const fullText = textBlocks.map((b) => b.text).join("\n");
				const spill = processC1ToolOutput({
					toolName: event.toolName,
					toolCallId: event.toolCallId,
					toolInput: event.input,
					fullText,
					workspaceRoot: runtime.workspace.root,
					artifactsDir: runtime.workspace.artifactsDir,
					sessionId,
					cwd: ctx.cwd,
					maxBytes: runtime.config.context.c1SpillThresholdBytes,
					maxLines: runtime.config.context.c1SpillThresholdLines,
				});
				if (spill.spilled || spill.antiMatryoshkaBlocked) {
					const nonText = event.content.filter((b) => b.type !== "text");
					modifiedContent = [{ type: "text", text: spill.previewText }, ...nonText];
					if (spill.artifactRelPath) {
						sourceIndexStore.record(
							{ kind: "artifact", key: spill.artifactRelPath, op: "spill" },
							runtime.workspace.root,
						);
						didRecordSource = true;
					}
				}
			}
		}

		if (didRecordSource) {
			pi.appendEntry(SOURCE_INDEX_CUSTOM_TYPE, {
				entries: sourceIndexStore.getAllEntries(),
			});
		}

		if (modifiedContent) {
			return { content: modifiedContent };
		}
		return undefined;
	});

	// Shared C2 compaction drafter for `turn_end` / `agent_before_settle`
	const maybeBuildBoundaryC2Draft = async (
		contextMessages: readonly AgentMessage[],
		ctx: {
			cwd: string;
			hasUI: boolean;
			ui: { notify(msg: string, level?: "info" | "warning" | "error"): void };
			sessionManager: { getSessionId(): string; getBranch(): SessionEntry[] };
		},
	): Promise<CompactionEntryDraft | undefined> => {
		if (!runtime.config.flags.c2Compaction) return undefined;

		const windowTokens = getContextWindow();
		const softThreshold = getSoftThreshold();
		const hardWindow = Math.floor(windowTokens * HARD_CONTEXT_WINDOW_RATIO);
		const est = estimateConversationTokens(contextMessages);

		if (est.tokens < softThreshold) {
			return undefined;
		}

		// Check `/pin` ratio warnings / >50% pause
		const pinStatus = pinStore.evaluatePinRatioStatus(softThreshold, runtime.config.context.compaction.pinMaxRatio);
		if (pinStatus === "pause_over_50pct" && est.tokens < hardWindow) {
			if (ctx.hasUI) {
				ctx.ui.notify(
					"/pin 钉住内容已超过压缩阈值的 50%，已暂停自动 C2 压缩以保留对话空间，请先执行 /unpin 精简。",
					"warning",
				);
			}
			return undefined;
		}
		if (pinStatus === "warn_over_20pct" && ctx.hasUI) {
			ctx.ui.notify(
				"提示：当前 /pin 钉住内容已超过新压缩阈值的 20%，建议执行 /unpin 清理不再需要的锚点。",
				"warning",
			);
		}

		if (breaker.isCoolingDown(est.tokens, hardWindow)) {
			return undefined;
		}

		const branchEntries = ctx.sessionManager.getBranch();
		if (branchEntries.length < 2) return undefined;

		// Proactively enqueue M1/M2 distill jobs BEFORE compacting away raw turns!
		const sessionId = ctx.sessionManager.getSessionId();
		options.onBeforeC2CompactEnqueueDistill?.(sessionId, branchEntries);

		// Two-level atomic cut point reusing pi's `findCutPoint` (`isSplitTurn` aware!)
		let latestCompactionIdx = -1;
		for (let i = branchEntries.length - 1; i >= 0; i--) {
			if (branchEntries[i]?.type === "compaction") {
				latestCompactionIdx = i;
				break;
			}
		}
		const startIdx = latestCompactionIdx >= 0 ? latestCompactionIdx + 1 : 0;
		const keepRecentTokens = Math.max(4000, Math.floor(softThreshold * 0.25));
		const cut = findCutPoint(branchEntries, startIdx, branchEntries.length, keepRecentTokens);
		const firstKeptEntry = branchEntries[cut.firstKeptEntryIndex];
		const firstKeptEntryId = firstKeptEntry?.id ?? null;

		const historyEnd =
			cut.isSplitTurn && cut.turnStartIndex >= startIdx ? cut.turnStartIndex : cut.firstKeptEntryIndex;
		const toSummarizeMessages: AgentMessage[] = [];
		for (let i = startIdx; i < historyEnd; i++) {
			const e = branchEntries[i];
			if (e) toSummarizeMessages.push(...sessionEntryToContextMessages(e));
		}
		const turnPrefixMessages: AgentMessage[] = [];
		if (cut.isSplitTurn && cut.turnStartIndex >= startIdx) {
			for (let i = cut.turnStartIndex; i < cut.firstKeptEntryIndex; i++) {
				const e = branchEntries[i];
				if (e) turnPrefixMessages.push(...sessionEntryToContextMessages(e));
			}
		}

		// If circuit breaker is already open: apply 90% hard window fallback truncation!
		if (breaker.isOpen()) {
			if (est.tokens < hardWindow) {
				return undefined;
			}
			const keptTokens = estimateKeptEntriesTokens(branchEntries, cut.firstKeptEntryIndex);
			if (keptTokens >= hardWindow) {
				throw new AssistantError(
					"CONTEXT_OVERFLOW",
					`单轮上下文（${keptTokens} Tokens）已超过模型 90% 硬窗口安全上限（${hardWindow} Tokens），且自动压缩已熔断。请执行 /compact 或开启新会话。`,
				);
			}
			const fallbackSummary = buildCircuitOpenFallbackSummary({
				pins: pinStore.getAll(),
				activeSkills: options.getActiveSkills?.() ?? [],
				todos: todoStore.getItems(),
				activeTaskId: todoStore.getActiveTaskId(),
				sourceIndexStore,
				sourceIndexMaxTokens: runtime.config.context.compaction.sourceIndexViewMaxTokens,
			});
			return {
				type: "compaction",
				summary: fallbackSummary,
				firstKeptEntryId,
				details: { phase: "1B", mode: "circuit_open_fallback", isSplitTurn: cut.isSplitTurn },
			};
		}

		if (!options.summarizer) {
			return undefined;
		}

		try {
			const prevSummary =
				latestCompactionIdx >= 0 && branchEntries[latestCompactionIdx]?.type === "compaction"
					? (branchEntries[latestCompactionIdx] as Extract<SessionEntry, { type: "compaction" }>).summary
					: undefined;

			const llmRes = await options.summarizer({
				messages: toSummarizeMessages,
				turnPrefixMessages,
				isSplitTurn: cut.isSplitTurn,
				previousSummary: prevSummary,
				sessionId,
				customInstructions: buildC2SummarizerInstructions(todoStore.getItems(), options.getActiveSkills?.() ?? []),
			});

			const turnPrefixNote =
				cut.isSplitTurn && turnPrefixMessages.length > 0
					? `本轮超长已在完整工具调用边界切分（共折叠本轮前置消息 ${turnPrefixMessages.length} 条）。`
					: undefined;

			const built = buildC2StructuredCompactionMarkdown({
				llmFiveSlotBody: llmRes.text,
				turnPrefixProgress: turnPrefixNote,
				pins: pinStore.getAll(),
				activeSkills: options.getActiveSkills?.() ?? [],
				todos: todoStore.getItems(),
				activeTaskId: todoStore.getActiveTaskId(),
				sourceIndexStore,
				sourceIndexMaxTokens: runtime.config.context.compaction.sourceIndexViewMaxTokens,
			});

			const summaryTokens = estimateTextTokens(built.markdown);
			const keptTokens = estimateKeptEntriesTokens(branchEntries, cut.firstKeptEntryIndex);
			const projectedAfter = summaryTokens + keptTokens;

			const cd = breaker.recordSuccess(est.tokens, projectedAfter, softThreshold, hardWindow);
			if (cd.enteredCooldown && ctx.hasUI) {
				ctx.ui.notify(
					`自动压缩收益较低（仅释放 ${Math.round(cd.freedRatio * 100)}%），已进入冷却防抖。建议检查静态前缀或 /pin 占比。`,
					"info",
				);
			}

			return {
				type: "compaction",
				summary: built.markdown,
				firstKeptEntryId,
				usage: llmRes.usage,
				details: {
					phase: "1B",
					mode: "c2_structured",
					isSplitTurn: cut.isSplitTurn,
					sourceIndexTokens: built.sourceIndexTokens,
					tokensBefore: est.tokens,
					tokensAfterEstimate: projectedAfter,
				},
			};
		} catch (error) {
			const failState = breaker.recordFailure();
			if (failState.circuitOpen && ctx.hasUI) {
				ctx.ui.notify(
					`COMPACTION_CIRCUIT_OPEN：自动 C2 压缩连续失败 ${failState.failures} 次已触发熔断降级（${error instanceof Error ? error.message : String(error)}）。后续将在 90% 硬窗口执行保底截断；手动运行 /compact 成功可重置。`,
					"warning",
				);
			}
			return undefined;
		}
	};

	pi.on("turn_end", async (event, ctx) => {
		if (!event.continue) return undefined;
		const draft = await maybeBuildBoundaryC2Draft(event.context.contextMessages, ctx);
		return draft ? { entries: [draft] } : undefined;
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		// Skip if a compaction draft was already committed in `turn_end`
		if (event.entries.some((e) => e.type === "compaction")) return undefined;
		const draft = await maybeBuildBoundaryC2Draft(event.context.contextMessages, ctx);
		return draft ? { entries: [draft] } : undefined;
	});

	// Route manual `/compact [instructions]` and native overflow fallback through the same C2 structured fidelity mounts
	pi.on("session_before_compact", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		options.onBeforeC2CompactEnqueueDistill?.(sessionId, event.branchEntries);

		if (!options.summarizer) return undefined;

		try {
			const llmRes = await options.summarizer({
				messages: event.preparation.messagesToSummarize,
				turnPrefixMessages: event.preparation.turnPrefixMessages,
				isSplitTurn: event.preparation.isSplitTurn,
				previousSummary: event.preparation.previousSummary,
				customInstructions: [
					buildC2SummarizerInstructions(todoStore.getItems(), options.getActiveSkills?.() ?? []),
					event.customInstructions ?? "",
				]
					.filter(Boolean)
					.join("\n"),
				signal: event.signal,
				sessionId,
			});

			// Manual `/compact` success resets the 2-failure circuit breaker!
			breaker.reset();

			const built = buildC2StructuredCompactionMarkdown({
				llmFiveSlotBody: llmRes.text,
				turnPrefixProgress: event.preparation.isSplitTurn
					? `本轮前半段（${event.preparation.turnPrefixMessages.length} 条消息）已在工具边界归档。`
					: undefined,
				pins: pinStore.getAll(),
				activeSkills: options.getActiveSkills?.() ?? [],
				todos: todoStore.getItems(),
				activeTaskId: todoStore.getActiveTaskId(),
				sourceIndexStore,
				sourceIndexMaxTokens: runtime.config.context.compaction.sourceIndexViewMaxTokens,
			});

			const result: CompactionResult = {
				summary: built.markdown,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: {
					phase: "1B",
					mode: "c2_manual_or_overflow",
					sourceIndexTokens: built.sourceIndexTokens,
				},
			};
			return { compaction: result };
		} catch (error) {
			breaker.recordFailure();
			if (ctx.hasUI) {
				ctx.ui.notify(
					`C2 摘要失败，回退原生压缩：${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
			}
			return undefined;
		}
	});

	// Register `search_session_history` tool
	pi.registerTool({
		name: "search_session_history",
		label: "Search Session History",
		description:
			"在当前会话原始 JSONL 历史中确定性回查早期细节（默认仅沿当前活跃分支字面量匹配并排除思考块；支持 regex 与跨分支检索）。",
		promptSnippet: "回查当前会话早期原文记录（防压缩遗忘细节）",
		parameters: SearchSessionHistoryParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const activeBranch = ctx.sessionManager.getBranch();
			let allEntries: SessionEntry[] | undefined;

			if (params.includeAllBranches) {
				const sessionFile = ctx.sessionManager.getSessionFile();
				if (sessionFile && existsSync(sessionFile)) {
					const parsed = parseSessionEntries(readFileSync(sessionFile, "utf8"));
					allEntries = parsed.filter((x): x is SessionEntry => x.type !== "session");
				}
			}

			const hits = searchSessionHistoryEntries({
				activeBranchEntries: activeBranch,
				allSessionEntries: allEntries,
				query: params.query,
				includeAllBranches: params.includeAllBranches,
				regex: params.regex,
				limit: params.limit,
			});

			if (hits.length === 0) {
				return {
					content: [{ type: "text", text: `未在会话历史中检索到匹配 "${params.query}" 的记录。` }],
					details: { count: 0, hits: [] },
				};
			}

			const lines = hits.map(
				(h, idx) =>
					`${idx + 1}. [${h.entryId}] (${h.role} @ ${h.timestamp.slice(0, 19)})${h.onCurrentBranch ? "" : " [非当前分支]"}: ${h.snippet}`,
			);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: hits.length, hits },
			};
		},
	});

	// Register `[1B]` `/pin` and `/unpin` commands
	pi.registerCommand("pin", {
		description: "[1B] 钉住不可压缩硬约束文本或历史消息节点（上限 <= 压缩阈值的 20%，按分支隔离）",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const softThreshold = getSoftThreshold();
			const maxRatio = runtime.config.context.compaction.pinMaxRatio;

			if (trimmed === "list") {
				const pins = pinStore.getAll();
				if (pins.length === 0) {
					notifyOrLog(ctx, "当前分支未钉住任何 /pin 锚点。", "info");
					return;
				}
				const cap = Math.floor(softThreshold * maxRatio);
				const lines = [
					`当前分支已钉住锚点（共 ${pinStore.getTotalTokens()} / ${cap} Tokens）：`,
					...pins.map(
						(p, i) =>
							`  ${i + 1}. [${p.pinId}]${p.entryId ? ` (entry:${p.entryId})` : ""} (${p.tokenEstimate}T): ${p.content}`,
					),
				];
				notifyOrLog(ctx, lines.join("\n"), "info");
				return;
			}

			// Parameterless `/pin`: pop up active-branch message list in TUI
			if (!trimmed) {
				if (!ctx.hasUI) {
					notifyOrLog(ctx, "用法：/pin <硬约束文本> | /pin list（交互终端无参执行可从历史消息中选择）", "info");
					return;
				}
				const branch = ctx.sessionManager.getBranch();
				const candidates: Array<{ entryId: string; label: string; text: string }> = [];
				for (let i = branch.length - 1; i >= 0 && candidates.length < 25; i--) {
					const e = branch[i];
					if (!e || e.type !== "message") continue;
					if (e.message.role !== "user" && e.message.role !== "assistant") continue;
					const text = extractVisibleNonThinkingText(e.message).trim();
					if (!text) continue;
					const single = text.replace(/\s+/g, " ").slice(0, 70);
					candidates.push({
						entryId: e.id,
						label: `[${e.id}] (${e.message.role}) ${single}`,
						text,
					});
				}
				if (candidates.length === 0) {
					ctx.ui.notify("当前分支暂无可钉住的历史消息。", "info");
					return;
				}
				const labels = candidates.map((c) => c.label);
				const chosen = await ctx.ui.select("选择要钉住进 <pinned_requirements> 的当前分支消息：", [
					...labels,
					"取消",
				]);
				if (!chosen || chosen === "取消") return;
				const picked = candidates[labels.indexOf(chosen)];
				if (!picked) return;

				const res = pinStore.addPin(
					{ kind: "entry", entryId: picked.entryId, content: picked.text },
					{ softThresholdTokens: softThreshold, pinMaxRatio: maxRatio },
				);
				if (!res.ok) {
					ctx.ui.notify(res.reason, "warning");
					return;
				}
				pi.appendEntry(PINNED_ANCHORS_CUSTOM_TYPE, { phase: "1B", pins: pinStore.getAll() });
				ctx.ui.notify(`已钉住历史消息 [${picked.entryId}]（当前共 ${res.totalTokens} Tokens）。`, "info");
				return;
			}

			const res = pinStore.addPin(
				{ kind: "text", content: trimmed },
				{ softThresholdTokens: softThreshold, pinMaxRatio: maxRatio },
			);
			if (!res.ok) {
				notifyOrLog(ctx, res.reason, "warning");
				return;
			}
			pi.appendEntry(PINNED_ANCHORS_CUSTOM_TYPE, { phase: "1B", pins: pinStore.getAll() });
			notifyOrLog(ctx, `已钉住硬约束 [${res.pin.pinId}]（当前共 ${res.totalTokens} Tokens）。`, "info");
		},
	});

	pi.registerCommand("unpin", {
		description: "[1B] 解除钉住的锚点（仅影响下一次 C2 压缩，不改写已有摘要以保缓存）",
		handler: async (args, ctx) => {
			let target = args.trim();
			if (!target && ctx.hasUI) {
				const pins = pinStore.getAll();
				if (pins.length === 0) {
					ctx.ui.notify("当前分支没有已钉住的 /pin 锚点。", "info");
					return;
				}
				const labels = pins.map((p, i) => `${i + 1}. [${p.pinId}] ${p.content.replace(/\s+/g, " ").slice(0, 65)}`);
				const chosen = await ctx.ui.select("选择要解除的 /pin 锚点：", [...labels, "取消"]);
				if (!chosen || chosen === "取消") return;
				target = pins[labels.indexOf(chosen)]?.pinId ?? "";
			}
			if (!target) {
				notifyOrLog(ctx, "用法：/unpin <pinId | 序号>", "warning");
				return;
			}
			const removed = pinStore.removePin(target);
			if (!removed) {
				notifyOrLog(ctx, `未找到锚点 "${target}"。`, "warning");
				return;
			}
			pi.appendEntry(PINNED_ANCHORS_CUSTOM_TYPE, { phase: "1B", pins: pinStore.getAll() });
			notifyOrLog(ctx, `已解除锚点 [${removed.pinId}]（将在下一次 C2 压缩生效，历史缓存保持不变）。`, "info");
		},
	});

	return {
		pinStore,
		breaker,
		sourceIndexStore,
	};
}

function estimateKeptEntriesTokens(entries: readonly SessionEntry[], fromIndex: number): number {
	let sum = 0;
	for (let i = Math.max(0, fromIndex); i < entries.length; i++) {
		const e = entries[i];
		if (!e) continue;
		for (const m of sessionEntryToContextMessages(e)) {
			sum += estimateTextTokens(extractVisibleNonThinkingText(m));
		}
	}
	return sum;
}

function buildC2SummarizerInstructions(
	todos: readonly TodoItem[],
	activeSkills: readonly Pick<ActiveSkillRecord, "name" | "description">[],
): string {
	return [
		"请使用中文对历史对话生成任务感知的结构化摘要，严格且仅包含以下 5 个二级标题区块：",
		"## Goal",
		"## Constraints",
		"## Decisions",
		"## Failed Attempts",
		"## Next Steps",
		"注意：保留所有精确数值、文件路径、错误原因与用户否定过的尝试；无需重复抄写完整的 TODO 或 Skill 原文（系统会在摘要下方确定性挂载外置快照）。",
		todos.length > 0 ? `当前活跃任务参考：${todos.map((t) => `[${t.status}] ${t.title}`).join("; ")}` : "",
		activeSkills.length > 0 ? `当前活跃 Skills：${activeSkills.map((s) => s.name).join(", ")}` : "",
	]
		.filter(Boolean)
		.join("\n");
}

function sanitizeSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
}

function notifyOrLog(
	ctx: { hasUI: boolean; ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
	message: string,
	type: "info" | "warning" | "error",
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, type);
	} else {
		console.log(message);
	}
}
