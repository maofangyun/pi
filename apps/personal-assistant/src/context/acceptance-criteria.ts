// Structured acceptance criteria tool (task_criteria), TUI widget, and externalized persistence (PA-RUN-03).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AssistantRuntime } from "../extension.ts";
import type {
	AcceptanceCriterion,
	AcceptanceCriterionSource,
	AcceptanceCriterionStatus,
	AcceptanceCriterionVerifyKind,
	TaskRunManager,
} from "../runtime/task-run.ts";

export interface AcceptanceCriterionInput {
	id: string;
	description: string;
	source?: AcceptanceCriterionSource;
	verify?: AcceptanceCriterionVerifyKind;
	status?: AcceptanceCriterionStatus;
	verification_evidence?: string;
}

const TaskCriteriaParams = Type.Object({
	action: Type.Union([Type.Literal("set"), Type.Literal("update"), Type.Literal("list")]),
	items: Type.Optional(
		Type.Array(
			Type.Object({
				id: Type.String({ description: "条件唯一编号（如 c1, c2）" }),
				description: Type.String({ description: "验收条件描述（source=user 时必须保留用户原话）" }),
				source: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("inferred")])),
				verify: Type.Optional(Type.Union([Type.Literal("code"), Type.Literal("human"), Type.Literal("judge")])),
				status: Type.Optional(
					Type.Union([Type.Literal("pending"), Type.Literal("satisfied"), Type.Literal("failed")]),
				),
				verification_evidence: Type.Optional(Type.String({ description: "verify=code 时的确定性检查通过证据" })),
			}),
		),
	),
	id: Type.Optional(Type.String({ description: "action=update 时的目标条件 ID" })),
	status: Type.Optional(Type.Union([Type.Literal("pending"), Type.Literal("satisfied"), Type.Literal("failed")])),
	verification_evidence: Type.Optional(Type.String({ description: "确定性校验结果或人工确认说明" })),
});

/** Externalized store for structured task acceptance criteria (preserved verbatim across L3 compaction & checkpoints). */
export class AcceptanceCriteriaStore {
	private readonly artifactsDir: string;
	private sessionId: string;
	private items: AcceptanceCriterion[] = [];

	constructor(artifactsDir: string, sessionId = "default") {
		this.artifactsDir = artifactsDir;
		this.sessionId = sanitizeSegment(sessionId);
		this.loadSession(this.sessionId);
	}

	/** Path of the persisted acceptance-criteria.json state file. */
	getStateFilePath(): string {
		return join(this.artifactsDir, this.sessionId, "acceptance-criteria.json");
	}

	/** Load criteria for a session from disk. */
	loadSession(sessionId: string): void {
		this.sessionId = sanitizeSegment(sessionId);
		const filePath = this.getStateFilePath();
		if (!existsSync(filePath)) {
			this.items = [];
			return;
		}
		try {
			const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { items?: AcceptanceCriterion[] };
			this.items = Array.isArray(parsed.items) ? parsed.items : [];
		} catch {
			this.items = [];
		}
	}

	/** Replace the full acceptance criteria list and persist to disk. */
	setItems(inputs: readonly AcceptanceCriterionInput[], nowIso = new Date().toISOString()): AcceptanceCriterion[] {
		this.items = inputs.map((item) => ({
			id: item.id.trim(),
			description: item.description.trim(),
			source: item.source ?? "user",
			verify: item.verify ?? "code",
			status: item.status ?? "pending",
			verificationEvidence: item.verification_evidence?.trim() || undefined,
			updatedAt: nowIso,
		}));
		this.persist();
		return this.getItems();
	}

	/** Update status and optional deterministic evidence of a single criterion. */
	updateStatus(
		id: string,
		status: AcceptanceCriterionStatus,
		verificationEvidence?: string,
		nowIso = new Date().toISOString(),
	): AcceptanceCriterion | undefined {
		const target = this.items.find((c) => c.id === id);
		if (!target) return undefined;
		target.status = status;
		if (verificationEvidence !== undefined) {
			target.verificationEvidence = verificationEvidence.trim() || undefined;
		}
		target.updatedAt = nowIso;
		this.persist();
		return { ...target };
	}

	/** Return a shallow copy of current criteria. */
	getItems(): AcceptanceCriterion[] {
		return this.items.map((c) => ({ ...c }));
	}

	/** Count criteria that are not satisfied (or verify=code without deterministic evidence). */
	getUnmetCount(): number {
		return this.items.filter(
			(c) => c.status !== "satisfied" || (c.verify === "code" && !c.verificationEvidence?.trim()),
		).length;
	}

	/** Render TUI widget lines explicitly tagging inferred criteria for user correction. */
	formatWidgetLines(): string[] | undefined {
		if (this.items.length === 0) return undefined;
		const satisfied = this.items.length - this.getUnmetCount();
		const lines = [`ACCEPTANCE CRITERIA (${satisfied}/${this.items.length})`];
		for (const item of this.items) {
			const mark = item.status === "satisfied" ? "[x]" : item.status === "failed" ? "[!]" : "[ ]";
			const sourceTag = item.source === "inferred" ? "[inferred-可修正]" : "[user]";
			lines.push(`  ${mark} [${item.id}] ${sourceTag}(${item.verify}) ${item.description}`);
		}
		return lines;
	}

	/** Format criteria for externalized context mounting (L3 compaction / status bar). */
	formatForContext(): string {
		if (this.items.length === 0) return "(无显式验收条件)";
		return this.items
			.map((item) => {
				const ev = item.verificationEvidence ? ` | evidence=${item.verificationEvidence}` : "";
				return `- [${item.id}] (${item.status}, source=${item.source}, verify=${item.verify}) ${item.description}${ev}`;
			})
			.join("\n");
	}

	private persist(): void {
		const filePath = this.getStateFilePath();
		mkdirSync(dirname(filePath), { recursive: true });
		writeFileSync(filePath, JSON.stringify({ schema_version: 1, items: this.items }, null, 2), "utf8");
	}
}

/** Register task_criteria tool and sync its state into TaskRunManager and TUI widget. */
export function attachAcceptanceCriteriaModule(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	taskRunManager?: TaskRunManager,
): AcceptanceCriteriaStore {
	const store = new AcceptanceCriteriaStore(runtime.workspace.artifactsDir);

	const syncUiAndRun = (ctx: Pick<ExtensionContext, "hasUI" | "ui">) => {
		if (ctx.hasUI) {
			ctx.ui.setWidget("assistant-criteria", store.formatWidgetLines());
		}
		const active = taskRunManager?.getActiveRun();
		if (active) {
			taskRunManager?.setAcceptanceCriteria(active.runId, store.getItems());
		}
	};

	pi.on("session_start", (_event, ctx) => {
		store.loadSession(ctx.sessionManager.getSessionId());
		syncUiAndRun(ctx);
	});

	pi.registerTool({
		name: "task_criteria",
		label: "Task Acceptance Criteria",
		description:
			"记录或更新当前任务的结构化交付验收条件（id/description/source/verify/status）。用户原话保留原文，推断条件标注 inferred 在 TUI 展示供用户修正；verify=code 需填确定性校验结果。",
		promptSnippet: "维护结构化交付验收条件清单（完成前由 Harness 逐条核对）",
		parameters: TaskCriteriaParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (params.action === "set") {
				const items = store.setItems(params.items ?? []);
				syncUiAndRun(ctx);
				return {
					content: [
						{
							type: "text",
							text: `已记录 ${items.length} 条结构化验收条件（未满足 ${store.getUnmetCount()} 条）：\n${store.formatForContext()}`,
						},
					],
					details: { items },
				};
			}

			if (params.action === "update") {
				if (!params.id || !params.status) {
					return {
						content: [{ type: "text", text: "错误：action=update 必须提供 id 与 status。" }],
						details: { ok: false },
					};
				}
				const updated = store.updateStatus(params.id, params.status, params.verification_evidence);
				if (!updated) {
					return {
						content: [{ type: "text", text: `未找到验收条件 ID "${params.id}"。` }],
						details: { ok: false },
					};
				}
				syncUiAndRun(ctx);
				return {
					content: [
						{
							type: "text",
							text: `已更新验收条件 [${updated.id}] -> ${updated.status}（剩余未满足 ${store.getUnmetCount()} 条）。`,
						},
					],
					details: { updated },
				};
			}

			return {
				content: [{ type: "text", text: store.formatForContext() }],
				details: { items: store.getItems(), unmetCount: store.getUnmetCount() },
			};
		},
	});

	return store;
}

function sanitizeSegment(value: string): string {
	return value.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
}
