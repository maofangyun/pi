// Frozen `<agent_status>` protocol (`before_agent_start` `display: false` custom_message + `context` hook user-tail folding),
// hard <= 500 Token budget with P3 -> P2 -> P1 -> P0 trimming, and mid-turn tool_result jump tail notes (PA-CTX-01).

import { execFileSync } from "node:child_process";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantConfig } from "../config.ts";
import type { TaskRunRecord, TaskRunStatus } from "../runtime/task-run.ts";
import { stripCredentialsFromEnv } from "../secrets/credential-store.ts";
import type { WorkspacePaths } from "../workspace.ts";
import type { ActiveSkillRecord } from "./project-context.ts";
import type { TodoItem, TodoStore } from "./todo.ts";
import { estimateTextTokens } from "./token-estimator.ts";

export interface ToolStatsEntry {
	calls: number;
	failures: number;
	consecutiveFailures: number;
	lastError?: string;
}

export interface KnowledgeGitSummary {
	branch: string;
	dirtyCount: number;
}

export type StatusPriorityTier = "P1" | "P2" | "P3";

export interface AgentStatusInput {
	now: Date;
	lastUserInteractionAt?: Date;
	maxTokens?: number;
	// P0 (never trimmed!)
	taskRun?: {
		runId: string;
		status: TaskRunStatus;
		tainted?: boolean;
		taintedSources?: string[];
	};
	dockerSandboxEnabled: boolean;
	sidecarEnabled?: boolean;
	tainted?: boolean;
	taintedSources?: string[];
	intentStatus?: "ok" | "warming" | "degraded";
	memoryReadOnlyBanner?: string;
	extraHardAlerts?: string[];
	syncFragments?: string[];
	// P1
	todos?: readonly TodoItem[];
	driftedFiles?: readonly string[];
	// P2
	activeSkills?: readonly Pick<ActiveSkillRecord, "name">[];
	cwd: string;
	cwdGitBranch?: string | null;
	knowledgeGit?: KnowledgeGitSummary;
	// P3
	toolStats: ReadonlyMap<string, ToolStatsEntry>;
}

export interface BuiltAgentStatusResult {
	xml: string;
	tokenEstimate: number;
	droppedPriorities: StatusPriorityTier[];
}

export const ASSISTANT_STATUS_CUSTOM_TYPE = "assistant_status";
const AGENT_STATUS_OPEN_TAG = "<agent_status>";
const AGENT_STATUS_CLOSE_TAG = "</agent_status>";
const FAILURE_ALERT_THRESHOLD = 2;

/** Deterministic session-scoped counter for tool invocations and consecutive failure alerts. */
export class ToolStatsTracker {
	private readonly stats = new Map<string, ToolStatsEntry>();

	record(
		toolName: string,
		isError: boolean,
		errorSummary?: string,
	): { consecutiveFailures: number; triggeredAlert: boolean } {
		const existing = this.stats.get(toolName) ?? {
			calls: 0,
			failures: 0,
			consecutiveFailures: 0,
		};
		existing.calls += 1;
		let triggeredAlert = false;
		if (isError) {
			existing.failures += 1;
			existing.consecutiveFailures += 1;
			existing.lastError = errorSummary ? truncateSingleLine(errorSummary, 100) : "unknown error";
			if (existing.consecutiveFailures >= FAILURE_ALERT_THRESHOLD) {
				triggeredAlert = true;
			}
		} else {
			existing.consecutiveFailures = 0;
			existing.lastError = undefined;
		}
		this.stats.set(toolName, existing);
		return { consecutiveFailures: existing.consecutiveFailures, triggeredAlert };
	}

	reset(): void {
		this.stats.clear();
	}

	getAll(): ReadonlyMap<string, ToolStatsEntry> {
		return this.stats;
	}
}

/**
 * Build `<agent_status>` XML strictly within `maxTokens` (default `500` CJK tokens),
 * trimming `P3 -> P2 -> P1` in order while NEVER trimming `P0` (minute time, runId/state, and all hard security/health alerts).
 */
export function buildAgentStatusWithBudget(input: AgentStatusInput): BuiltAgentStatusResult {
	const maxTokens = input.maxTokens ?? 500;
	const minuteTime = formatLocalMinuteDateTime(input.now);

	// Collect P0 mandatory alerts (never trimmed!)
	const p0Alerts: string[] = [];
	if (!input.dockerSandboxEnabled) {
		p0Alerts.push("Sandbox: off (host-fallback)");
	}
	if (input.sidecarEnabled === false) {
		p0Alerts.push("Sidecar: off (manual-approval)");
	}
	const isTainted = input.tainted ?? input.taskRun?.tainted ?? false;
	if (isTainted) {
		const rawSources = input.taintedSources ?? input.taskRun?.taintedSources ?? [];
		const src = rawSources.slice(0, 2).join(",") || "external";
		p0Alerts.push(`tainted(${src})`);
	}
	if (input.intentStatus === "degraded") {
		p0Alerts.push("Intent: degraded");
	} else if (input.intentStatus === "warming") {
		p0Alerts.push("Intent: warming");
	}
	if (input.memoryReadOnlyBanner) {
		p0Alerts.push(input.memoryReadOnlyBanner);
	}
	for (const [name, st] of input.toolStats.entries()) {
		if (st.consecutiveFailures >= FAILURE_ALERT_THRESHOLD) {
			p0Alerts.push(`tool_fail:${name}(x${st.consecutiveFailures})`);
		}
	}
	if (input.extraHardAlerts) {
		for (const a of input.extraHardAlerts) {
			if (a.trim()) p0Alerts.push(a.trim());
		}
	}
	if (input.syncFragments) {
		for (const f of input.syncFragments) {
			if (f.trim()) p0Alerts.push(f.trim());
		}
	}

	const idleStr =
		input.lastUserInteractionAt !== undefined
			? formatDurationMinutes(Math.max(0, input.now.getTime() - input.lastUserInteractionAt.getTime()))
			: undefined;

	// Mutable trim knobs
	let includeP3 = true;
	let includeP2 = true;
	let p1TodoCap = 8;
	let p1DriftCap = 5;
	const dropped: StatusPriorityTier[] = [];

	const renderCandidate = (): string => {
		const lines: string[] = [AGENT_STATUS_OPEN_TAG];

		// P0 Time (+ optional P3 idle suffix)
		const timeBody = includeP3 && idleStr ? `${minuteTime} | idle: ${idleStr}` : minuteTime;
		lines.push(`<time>${escapeXmlText(timeBody)}</time>`);

		// P0 Run state
		const runId = input.taskRun?.runId ?? "none";
		const runState = input.taskRun?.status ?? "idle";
		lines.push(`<run id="${escapeXmlAttr(runId)}" state="${escapeXmlAttr(runState)}"/>`);

		// P0 Hard alerts
		if (p0Alerts.length > 0) {
			lines.push(`<alerts>${escapeXmlText(p0Alerts.join(" | "))}</alerts>`);
		}

		// P2 Dynamic environment & active skills
		if (includeP2) {
			const cwdNorm = input.cwd.replace(/\\/g, "/");
			const gitStr = input.knowledgeGit
				? input.knowledgeGit.dirtyCount > 0
					? `${input.knowledgeGit.branch}(dirty:${input.knowledgeGit.dirtyCount})`
					: "clean"
				: "uninitialized";
			const branchAttr = input.cwdGitBranch ? ` cwd_git="${escapeXmlAttr(input.cwdGitBranch)}"` : "";
			lines.push(`<env cwd="${escapeXmlAttr(cwdNorm)}"${branchAttr} knowledge_git="${escapeXmlAttr(gitStr)}"/>`);
			if (input.activeSkills && input.activeSkills.length > 0) {
				lines.push(`<skills>${escapeXmlText(input.activeSkills.map((s) => s.name).join(", "))}</skills>`);
			}
		}

		// P3 Compact tool stats (total calls + top-5 or failed tools only)
		if (includeP3 && input.toolStats.size > 0) {
			let totalCalls = 0;
			const entries = [...input.toolStats.entries()];
			for (const [, s] of entries) totalCalls += s.calls;
			const top5 = entries
				.sort((a, b) => b[1].failures - a[1].failures || b[1].calls - a[1].calls || a[0].localeCompare(b[0]))
				.slice(0, 5)
				.map(([n, s]) => (s.failures > 0 ? `${n}:${s.calls}(err:${s.failures})` : `${n}:${s.calls}`));
			lines.push(`<tools total="${totalCalls}">${escapeXmlText(top5.join(", "))}</tools>`);
		}

		// P1 FileStateTracker newly drifted files
		const drifts = input.driftedFiles ?? [];
		if (drifts.length > 0 && p1DriftCap > 0) {
			const shown = drifts.slice(0, p1DriftCap);
			const omitted = drifts.length - shown.length;
			const suffix = omitted > 0 ? ` (+${omitted})` : "";
			lines.push(`<file_drift>${escapeXmlText(`${shown.join(", ")}${suffix}`)}</file_drift>`);
		} else if (drifts.length > 0 && p1DriftCap === 0) {
			lines.push(`<file_drift>(+${drifts.length} changed files; re-read before edit)</file_drift>`);
		}

		// P1 Compact TODOs (in_progress prioritized, completed folded as done="N")
		const allTodos = input.todos ?? [];
		if (allTodos.length > 0) {
			const doneCount = allTodos.filter((t) => t.status === "completed").length;
			const activeTodos = [
				...allTodos.filter((t) => t.status === "in_progress"),
				...allTodos.filter((t) => t.status === "pending"),
			];
			if (activeTodos.length === 0) {
				lines.push(`<todos done="${doneCount}"/>`);
			} else if (p1TodoCap === 0) {
				lines.push(`<todos done="${doneCount}" active="${activeTodos.length}"/>`);
			} else {
				const shown = activeTodos.slice(0, p1TodoCap);
				const omitted = activeTodos.length - shown.length;
				lines.push(`<todos done="${doneCount}">`);
				for (const t of shown) {
					lines.push(
						`  - [${t.status}] ${escapeXmlText(t.id)}: ${escapeXmlText(truncateSingleLine(t.title, 72))}`,
					);
				}
				if (omitted > 0) {
					lines.push(`  (+${omitted})`);
				}
				lines.push("</todos>");
			}
		}

		lines.push(AGENT_STATUS_CLOSE_TAG);
		return lines.join("\n");
	};

	let xml = renderCandidate();
	let tokens = estimateTextTokens(xml);

	// Step 1: Drop P3 if over budget
	if (tokens > maxTokens && includeP3) {
		includeP3 = false;
		dropped.push("P3");
		xml = renderCandidate();
		tokens = estimateTextTokens(xml);
	}

	// Step 2: Drop P2 if still over budget
	if (tokens > maxTokens && includeP2) {
		includeP2 = false;
		dropped.push("P2");
		xml = renderCandidate();
		tokens = estimateTextTokens(xml);
	}

	// Step 3: Progressively shrink P1 (drifts & todos, preserving `in_progress` first)
	if (tokens > maxTokens) {
		dropped.push("P1");
		const shrinkSteps: Array<[number, number]> = [
			[4, 2],
			[2, 1],
			[1, 0],
			[0, 0],
		];
		for (const [nextTodoCap, nextDriftCap] of shrinkSteps) {
			p1TodoCap = nextTodoCap;
			p1DriftCap = nextDriftCap;
			xml = renderCandidate();
			tokens = estimateTextTokens(xml);
			if (tokens <= maxTokens) break;
		}
	}

	return {
		xml,
		tokenEstimate: tokens,
		droppedPriorities: dropped,
	};
}

/** Legacy string wrapper kept compatible with older tests. */
export function buildAgentStatusBlock(input: AgentStatusInput): string {
	return buildAgentStatusWithBudget(input).xml;
}

/**
 * Fold every `custom` message (`customType === "assistant_status"`) onto the tail of its immediately preceding
 * `user` message and strip the standalone `custom` node so DeepSeek receives strict `user`/`assistant` alternation
 * with 100% byte-identical historical turns!
 */
export function foldFrozenStatusIntoUserMessages(messages: readonly AgentMessage[]): AgentMessage[] {
	const result: AgentMessage[] = [];

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (!msg) continue;

		if (msg.role === "custom" && msg.customType === ASSISTANT_STATUS_CUSTOM_TYPE) {
			const statusText = extractCustomContentText(msg.content);
			const prev = result[result.length - 1];
			if (statusText && prev && prev.role === "user") {
				result[result.length - 1] = appendStatusToUserMessage(prev, statusText);
				continue;
			}
			// Orphan status entry without preceding user message: drop from LLM view rather than breaking role alternation
			continue;
		}

		result.push(msg);
	}

	return result;
}

function appendStatusToUserMessage(userMsg: Extract<AgentMessage, { role: "user" }>, statusXml: string): AgentMessage {
	const suffix = `\n\n${statusXml}`;
	if (typeof userMsg.content === "string") {
		if (userMsg.content.endsWith(statusXml)) return userMsg;
		return {
			...userMsg,
			content: `${userMsg.content}${suffix}`,
		};
	}
	const clonedBlocks: (TextContent | ImageContent)[] = userMsg.content.map((b) => ({ ...b }));
	for (let idx = clonedBlocks.length - 1; idx >= 0; idx--) {
		const blk = clonedBlocks[idx];
		if (blk && blk.type === "text") {
			if (!blk.text.endsWith(statusXml)) {
				clonedBlocks[idx] = { type: "text", text: `${blk.text}${suffix}` };
			}
			return { ...userMsg, content: clonedBlocks };
		}
	}
	clonedBlocks.push({ type: "text", text: statusXml });
	return { ...userMsg, content: clonedBlocks };
}

function extractCustomContentText(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content.trim();
	return content
		.filter((b): b is TextContent => b.type === "text")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

/** Read branch and uncommitted count for `knowledge/` Git repository without throwing. */
export function readKnowledgeGitSummary(knowledgeDir: string): KnowledgeGitSummary | undefined {
	try {
		const cleanEnv = stripCredentialsFromEnv(process.env);
		const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
			cwd: knowledgeDir,
			encoding: "utf8",
			env: cleanEnv,
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
		const statusOut = execFileSync("git", ["status", "--porcelain"], {
			cwd: knowledgeDir,
			encoding: "utf8",
			env: cleanEnv,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const dirtyCount = statusOut
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.length > 0).length;
		return { branch: branch || "main", dirtyCount };
	} catch {
		return undefined;
	}
}

export interface AttachStatusBarOptions {
	nowFn?: () => Date;
	getActiveTaskRun?: () => TaskRunRecord | undefined;
	getTaintState?: () => { tainted: boolean; sources: string[] };
	getActiveSkills?: () => readonly ActiveSkillRecord[];
	getNewlyDriftedFiles?: () => readonly string[];
	getIntentStatus?: () => "ok" | "warming" | "degraded" | undefined;
	getMemoryReadOnlyBanner?: () => string | undefined;
	collectSyncBarrierFragments?: () => Promise<string[]> | string[];
}

/**
 * Attach frozen `<agent_status>` (`before_agent_start` `display: false` custom message + `context` user-tail folding)
 * and mid-turn single-line jump tail notes (`tool_result`) onto pi's ExtensionAPI.
 */
export function attachStatusBarModule(
	pi: ExtensionAPI,
	runtime: { config: AssistantConfig; workspace: WorkspacePaths },
	todoStore: TodoStore,
	options: AttachStatusBarOptions = {},
): ToolStatsTracker {
	const tracker = new ToolStatsTracker();
	const nowFn = options.nowFn ?? (() => new Date());
	let prevUserInteractionAt: Date | undefined;

	pi.on("session_start", () => {
		tracker.reset();
		prevUserInteractionAt = undefined;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return undefined;
		if (!runtime.config.flags.statusBar) {
			prevUserInteractionAt = nowFn();
			return undefined;
		}

		const now = nowFn();
		const syncFragments = options.collectSyncBarrierFragments ? await options.collectSyncBarrierFragments() : [];

		const activeRun = options.getActiveTaskRun?.();
		const taint = options.getTaintState?.();
		const built = buildAgentStatusWithBudget({
			now,
			lastUserInteractionAt: prevUserInteractionAt,
			maxTokens: runtime.config.context.agentStatusMaxTokens,
			taskRun: activeRun
				? {
						runId: activeRun.runId,
						status: activeRun.status,
						tainted: taint ? taint.tainted : activeRun.tainted,
						taintedSources: taint ? taint.sources : activeRun.taintedSources,
					}
				: undefined,
			tainted: taint?.tainted,
			taintedSources: taint?.sources,
			dockerSandboxEnabled: runtime.config.flags.dockerSandbox,
			sidecarEnabled: runtime.config.flags.sidecar,
			intentStatus: options.getIntentStatus?.(),
			memoryReadOnlyBanner: options.getMemoryReadOnlyBanner?.(),
			syncFragments,
			todos: todoStore.getItems(),
			driftedFiles: options.getNewlyDriftedFiles?.(),
			activeSkills: options.getActiveSkills?.(),
			cwd: ctx.cwd,
			knowledgeGit: readKnowledgeGitSummary(runtime.workspace.knowledgeDir),
			toolStats: tracker.getAll(),
		});

		prevUserInteractionAt = now;

		// Persist immediately after user message with `display: false` so TUI bubble stays clean and prefix freezes!
		return {
			message: {
				customType: ASSISTANT_STATUS_CUSTOM_TYPE,
				content: built.xml,
				display: false,
				details: {
					tokenEstimate: built.tokenEstimate,
					droppedPriorities: built.droppedPriorities,
				},
			},
		};
	});

	pi.on("context", (event) => {
		if (!runtime.config.flags.statusBar) return undefined;
		return {
			messages: foldFrozenStatusIntoUserMessages(event.messages),
		};
	});

	// Mid-turn multi-step tool loop: NEVER insert user/system messages; append single-line jump tail note on tool_result!
	pi.on("tool_result", (event) => {
		const errText = event.isError ? extractFirstText(event.content) : undefined;
		const rec = tracker.record(event.toolName, event.isError, errText);

		const tailNotes: string[] = [];
		if (rec.triggeredAlert) {
			tailNotes.push(
				`[status: alert tool=${event.toolName} consecutive_failures=${rec.consecutiveFailures}; 请勿原样盲目重试，先排查原因]`,
			);
		}
		if (event.toolName === "todo" && !event.isError) {
			const items = todoStore.getItems();
			const done = items.filter((t) => t.status === "completed").length;
			tailNotes.push(`[status: todos updated (${done}/${items.length} completed)]`);
		}

		if (tailNotes.length === 0) return undefined;

		const appended = [...event.content];
		const noteLine = `\n${tailNotes.join(" ")}`;
		let attached = false;
		for (let i = appended.length - 1; i >= 0; i--) {
			const blk = appended[i];
			if (blk && blk.type === "text") {
				appended[i] = { type: "text", text: `${blk.text}${noteLine}` };
				attached = true;
				break;
			}
		}
		if (!attached) {
			appended.push({ type: "text", text: tailNotes.join(" ") });
		}
		return { content: appended };
	});

	return tracker;
}

function extractFirstText(content: ReadonlyArray<{ type: string; text?: string }>): string | undefined {
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string") {
			return block.text;
		}
	}
	return undefined;
}

function truncateSingleLine(text: string, maxChars: number): string {
	const single = text.replace(/\s+/g, " ").trim();
	return single.length <= maxChars ? single : `${single.slice(0, maxChars)}...`;
}

function formatLocalMinuteDateTime(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatDurationMinutes(ms: number): string {
	const mins = Math.floor(ms / 60_000);
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60);
	return `${hrs}h${mins % 60}m`;
}

function escapeXmlAttr(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeXmlText(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
