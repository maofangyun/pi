// Zero-intrusion sidecar ToolGovernanceRegistry, TypeBox metadata schema, Default-Deny enforcement,
// monotonic risk escalation, 1A/1B local-always-resident exposure, and `/tools` command (Section 4.1.3).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import type { AssistantConfig, ToolExposureProfile } from "../config.ts";
import { estimateTextTokens } from "../context/token-estimator.ts";
import { AssistantError } from "../errors.ts";
import type { AssistantRuntime } from "../extension.ts";
import type { ToolIdempotencyMode } from "../runtime/idempotency-ledger.ts";
import { isAutoExecConfigPath, normalizeWindowsPath } from "../runtime/path-utils.ts";

export type ToolRiskLevel = "readonly" | "reversible_write" | "high_impact";
export type ToolSidecarPolicy = "skip" | "conditional" | "always";
export type ToolExecutionMode = "parallel" | "sequential";
export type ToolHealthStatus = "healthy" | "degraded" | "unhealthy" | "disabled";
export type ToolPhase = "1A" | "1B" | "downstream";

export interface RiskResolutionContext {
	cwd: string;
	workspaceRoot: string;
	tainted: boolean;
	untrustedExternalInput: boolean;
	dockerSandboxEnabled: boolean;
	turnNewNotesCount?: number;
	fileSizeBytes?: number;
	isExistingNote?: boolean;
	isSessionGeneratedArtifact?: boolean;
	isOutOfBoundsPath?: boolean;
	isSensitiveProjectFile?: boolean;
	commandTriggersHighRisk?: boolean;
	isHostGitNetworkSubcommand?: boolean;
	isHostGitWriteSubcommand?: boolean;
}

export interface ToolGovernanceMetadata {
	name: string;
	version: string;
	scope: string;
	purpose: string;
	phase?: ToolPhase;
	parametersSchema: Record<string, unknown>;
	baseRiskLevel: ToolRiskLevel;
	/** Legacy alias kept in sync with `baseRiskLevel` for downstream display. */
	riskLevel?: ToolRiskLevel;
	/** Legacy alias kept in sync with `scope`. */
	permissionScope?: string;
	idempotencyMode: ToolIdempotencyMode;
	allowDisable: boolean;
	dependsOn?: string[];
	sidecarPolicy: ToolSidecarPolicy;
	executionMode: ToolExecutionMode;
	headlessPolicy: string;
	taintSource: string;
	searchKeywords?: string[];
	/** Optional deterministic dynamic risk elevator ("only escalate, never downgrade"). */
	resolveRisk?: (args: Record<string, unknown>, runtimeCtx: RiskResolutionContext) => ToolRiskLevel;
}

export interface GovernedToolEntry {
	metadata: ToolGovernanceMetadata;
	enabled: boolean;
	disabledReason?: string;
	health: ToolHealthStatus;
	callCount: number;
	failureCount: number;
	consecutiveFailures: number;
	lastError?: string;
	updatedAt: string;
}

export interface ToolHealthSummary {
	total: number;
	enabled: number;
	disabled: number;
	healthy: number;
	degraded: string[];
	unhealthy: string[];
}

export class ToolGovernanceError extends AssistantError {
	constructor(message: string) {
		super("CONFIG_INVALID", message);
		this.name = "ToolGovernanceError";
	}
}

const ToolGovernanceMetaSchema = Type.Object({
	name: Type.String({ minLength: 1 }),
	version: Type.String({ minLength: 1 }),
	scope: Type.String({ minLength: 1 }),
	purpose: Type.String({ minLength: 1 }),
	parametersSchema: Type.Record(Type.String(), Type.Unknown()),
	baseRiskLevel: Type.Union([Type.Literal("readonly"), Type.Literal("reversible_write"), Type.Literal("high_impact")]),
	idempotencyMode: Type.Union([
		Type.Literal("none"),
		Type.Literal("state_check"),
		Type.Literal("ledger_only"),
		Type.Literal("external_key"),
	]),
	allowDisable: Type.Boolean(),
	dependsOn: Type.Optional(Type.Array(Type.String())),
	sidecarPolicy: Type.Union([Type.Literal("skip"), Type.Literal("conditional"), Type.Literal("always")]),
	executionMode: Type.Union([Type.Literal("parallel"), Type.Literal("sequential")]),
	headlessPolicy: Type.String({ minLength: 1 }),
	taintSource: Type.String({ minLength: 1 }),
	searchKeywords: Type.Optional(Type.Array(Type.String())),
});
const validateMetaSchema = Compile(ToolGovernanceMetaSchema);

const RISK_RANK: Readonly<Record<ToolRiskLevel, number>> = {
	readonly: 0,
	reversible_write: 1,
	high_impact: 2,
};

const VALID_TOOL_PROFILES: readonly ToolExposureProfile[] = ["minimal", "standard", "full"];

interface PersistedGovernanceState {
	version: 1;
	disabled: Record<string, { reason: string; disabledAt: string }>;
}

/** 1A core always-resident local tools (19 total, L0 < 20). */
export const PHASE_1A_LOCAL_TOOLS: readonly string[] = [
	"read",
	"grep",
	"find",
	"ls",
	"write",
	"edit",
	"bash",
	"todo",
	"request_human_input",
	"search_session_history",
	"search_knowledge",
	"memory_search",
	"memory_get",
	"browse_knowledge_index",
	"profile_revoke",
	"apply_note_changeset",
	"fs_manage",
	"host_git",
	"open_with_default_app",
];

/** 1B additional always-resident local tools (+4 => 23 local total; `tool_search` exposed ONLY when MCP configured). */
export const PHASE_1B_LOCAL_TOOLS: readonly string[] = ["clipboard", "web_search", "fetch_url", "analyze_visual"];

/** Legacy profile sets kept exported for callers querying minimal/standard/full concepts. */
export const TOOL_PROFILE_SETS: Readonly<{ minimal: ReadonlySet<string>; standard: ReadonlySet<string> }> = {
	minimal: new Set(["read", "write", "edit", "grep", "find", "ls", "bash", "search_knowledge"]),
	standard: new Set([...PHASE_1A_LOCAL_TOOLS]),
};

function maxRisk(a: ToolRiskLevel, b: ToolRiskLevel): ToolRiskLevel {
	return RISK_RANK[b] > RISK_RANK[a] ? b : a;
}

function resolveWriteEditRisk(args: Record<string, unknown>, ctx: RiskResolutionContext): ToolRiskLevel {
	if (ctx.isOutOfBoundsPath || ctx.isExistingNote || (ctx.fileSizeBytes ?? 0) > 20 * 1024 * 1024) {
		return "high_impact";
	}
	if ((ctx.turnNewNotesCount ?? 0) >= 3) {
		return "high_impact";
	}
	const rawPath = typeof args.path === "string" ? args.path : "";
	if (rawPath) {
		const norm = normalizeWindowsPath(rawPath, ctx.cwd);
		const normWs = normalizeWindowsPath(ctx.workspaceRoot);
		if (norm.startsWith(`${normWs}/knowledge/experience/`)) return "high_impact";
		if (isAutoExecConfigPath(norm)) return "high_impact";
	}
	return "reversible_write";
}

/**
 * Single source of truth for Chapter 4 Tool Governance Table (Section 4.1.3):
 * 19 1A local tools + 4 1B local tools + `tool_search` (24 entries; external MCP tools registered dynamically).
 */
export const BUILTIN_ASSISTANT_TOOL_METADATA: readonly ToolGovernanceMetadata[] = [
	{
		name: "read",
		version: "1.0.0",
		scope: "workspace:read",
		purpose: "读取受控路径内的纯文本文件内容（对 PDF/Office 等非文本格式短路指引）",
		phase: "1A",
		parametersSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: false,
		sidecarPolicy: "skip",
		executionMode: "parallel",
		headlessPolicy: "允许（越界拒）",
		taintSource: "读非受信任 raw_docs/artifacts/越界读",
		resolveRisk: (_args, ctx) => (ctx.isOutOfBoundsPath || ctx.isSensitiveProjectFile ? "high_impact" : "readonly"),
	},
	{
		name: "grep",
		version: "1.0.0",
		scope: "workspace:read",
		purpose: "在受控路径内安全检索文本模式（过滤 .git 与永久红线，禁 --follow）",
		phase: "1A",
		parametersSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "parallel",
		headlessPolicy: "允许（越界拒）",
		taintSource: "命中非受信任 raw_docs/artifacts/越界",
		resolveRisk: (_args, ctx) => (ctx.isOutOfBoundsPath ? "high_impact" : "readonly"),
	},
	{
		name: "find",
		version: "1.0.0",
		scope: "workspace:read",
		purpose: "按名称或模式安全查找受控目录文件（过滤 .git、红线与越界软链）",
		phase: "1A",
		parametersSchema: { type: "object", properties: { path: { type: "string" } } },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "parallel",
		headlessPolicy: "允许（越界拒）",
		taintSource: "否",
		resolveRisk: (_args, ctx) => (ctx.isOutOfBoundsPath ? "high_impact" : "readonly"),
	},
	{
		name: "ls",
		version: "1.0.0",
		scope: "workspace:read",
		purpose: "安全列出受控目录内容（过滤 .git、红线与越界软链）",
		phase: "1A",
		parametersSchema: { type: "object", properties: { path: { type: "string" } } },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "parallel",
		headlessPolicy: "允许（越界拒）",
		taintSource: "否",
		resolveRisk: (_args, ctx) => (ctx.isOutOfBoundsPath ? "high_impact" : "readonly"),
	},
	{
		name: "write",
		version: "1.0.0",
		scope: "workspace:write",
		purpose: "在受控读写区创建或覆写文件（带 state/backups/ 写前快照与层 2 校验）",
		phase: "1A",
		parametersSchema: {
			type: "object",
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["path", "content"],
		},
		baseRiskLevel: "reversible_write",
		idempotencyMode: "state_check",
		allowDisable: true,
		dependsOn: ["read"],
		sidecarPolicy: "skip",
		executionMode: "sequential",
		headlessPolicy: "仅免审区允许，需审批则拒",
		taintSource: "否",
		resolveRisk: resolveWriteEditRisk,
	},
	{
		name: "edit",
		version: "1.0.0",
		scope: "workspace:write",
		purpose: "对受控读写区文件执行局部编辑（带写前快照、预期哈希 CAS 与过期读拦截）",
		phase: "1A",
		parametersSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		baseRiskLevel: "reversible_write",
		idempotencyMode: "state_check",
		allowDisable: true,
		dependsOn: ["read"],
		sidecarPolicy: "skip",
		executionMode: "sequential",
		headlessPolicy: "仅免审区允许，需审批则拒",
		taintSource: "否",
		resolveRisk: resolveWriteEditRisk,
	},
	{
		name: "bash",
		version: "1.0.0",
		scope: "sandbox:exec",
		purpose: "经统一 runControlledCommand 管线在 Docker 沙箱或受控 Git Bash 降级态执行命令",
		phase: "1A",
		parametersSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
		baseRiskLevel: "reversible_write",
		idempotencyMode: "ledger_only",
		allowDisable: true,
		sidecarPolicy: "always",
		executionMode: "sequential",
		headlessPolicy: "Docker 断网允许；宿主降级与需审批均拒",
		taintSource: "沙箱开网/外联拉入数据时置 true",
		resolveRisk: (args, ctx) => {
			if (args.allow_network === true || ctx.commandTriggersHighRisk || !ctx.dockerSandboxEnabled) {
				return "high_impact";
			}
			return "reversible_write";
		},
	},
	{
		name: "todo",
		version: "1.0.0",
		scope: "session:state",
		purpose: "维护可见任务清单与 verify_cmd 确定性验收条件（串行执行）",
		phase: "1A",
		parametersSchema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] },
		baseRiskLevel: "reversible_write",
		idempotencyMode: "state_check",
		allowDisable: false,
		sidecarPolicy: "skip",
		executionMode: "sequential",
		headlessPolicy: "允许（verify_cmd 按 bash 口径）",
		taintSource: "否",
		resolveRisk: (_args, ctx) => (ctx.commandTriggersHighRisk ? "high_impact" : "reversible_write"),
	},
	{
		name: "request_human_input",
		version: "1.0.0",
		scope: "ui:input",
		purpose: "非阻塞向用户发起提问并通过 terminate: true 确定性收口本轮",
		phase: "1A",
		parametersSchema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: false,
		sidecarPolicy: "skip",
		executionMode: "sequential",
		headlessPolicy: "拒（headless_approval_denied）",
		taintSource: "否",
	},
	{
		name: "search_session_history",
		version: "1.0.0",
		scope: "evidence:sessions:read",
		purpose: "只读检索历史会话 JSONL 轨迹",
		phase: "1A",
		parametersSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "parallel",
		headlessPolicy: "允许",
		taintSource: "否",
	},
	{
		name: "search_knowledge",
		version: "1.0.0",
		scope: "knowledge:read",
		purpose: "混合检索个人 Markdown 笔记、经验与 PDF 知识库",
		phase: "1A",
		parametersSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "parallel",
		headlessPolicy: "允许",
		taintSource: "Top-K 实际含非受信任 raw_doc 切片时",
	},
	{
		name: "memory_search",
		version: "1.0.0",
		scope: "knowledge:memory:read",
		purpose: "混合检索 M2 情景记忆卡片",
		phase: "1A",
		parametersSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "parallel",
		headlessPolicy: "允许",
		taintSource: "否",
	},
	{
		name: "memory_get",
		version: "1.0.0",
		scope: "knowledge:memory:read",
		purpose: "按指针读取 M2 情景记忆原文上下文",
		phase: "1A",
		parametersSchema: { type: "object", properties: { card_id: { type: "string" } }, required: ["card_id"] },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "parallel",
		headlessPolicy: "允许",
		taintSource: "否",
	},
	{
		name: "browse_knowledge_index",
		version: "1.0.0",
		scope: "knowledge:notes:read",
		purpose: "读取知识库目录级 _index.md 概览",
		phase: "1A",
		parametersSchema: { type: "object", properties: { dir: { type: "string" } } },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "parallel",
		headlessPolicy: "允许",
		taintSource: "否",
	},
	{
		name: "profile_revoke",
		version: "1.0.0",
		scope: "knowledge:memory:revoke",
		purpose: "只删不写的画像即时撤回工具（tainted 时升层 3 确认）",
		phase: "1A",
		parametersSchema: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
		baseRiskLevel: "reversible_write",
		idempotencyMode: "state_check",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "sequential",
		headlessPolicy: "仅干净态允许，tainted 拒",
		taintSource: "否",
		resolveRisk: (_args, ctx) => (ctx.tainted || ctx.untrustedExternalInput ? "high_impact" : "reversible_write"),
	},
	{
		name: "apply_note_changeset",
		version: "1.0.0",
		scope: "knowledge:notes:write",
		purpose: "批量原子变更 knowledge/notes/ 与 experience/ 并提交 Git",
		phase: "1A",
		parametersSchema: {
			type: "object",
			properties: { operations: { type: "array" }, commitMessage: { type: "string" } },
			required: ["operations", "commitMessage"],
		},
		baseRiskLevel: "high_impact",
		idempotencyMode: "state_check",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "sequential",
		headlessPolicy: "拒（需人工确认）",
		taintSource: "否",
	},
	{
		name: "fs_manage",
		version: "1.0.0",
		scope: "cwd:fs_manage",
		purpose: "在非高危 cwd 内受控移动/重命名/删除文件（写前快照可经 /undo-edit 撤销）",
		phase: "1A",
		parametersSchema: {
			type: "object",
			properties: {
				action: { type: "string", enum: ["move", "delete"] },
				path: { type: "string" },
				newPath: { type: "string" },
			},
			required: ["action", "path"],
		},
		baseRiskLevel: "reversible_write",
		idempotencyMode: "state_check",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "sequential",
		headlessPolicy: "需审批则拒",
		taintSource: "否",
		resolveRisk: (args, ctx) => {
			if (args.action === "delete" || ctx.isOutOfBoundsPath || (ctx.fileSizeBytes ?? 0) > 20 * 1024 * 1024) {
				return "high_impact";
			}
			const rawPath = typeof args.path === "string" ? args.path : "";
			const newPath = typeof args.newPath === "string" ? args.newPath : "";
			if (
				(rawPath && isAutoExecConfigPath(normalizeWindowsPath(rawPath, ctx.cwd))) ||
				(newPath && isAutoExecConfigPath(normalizeWindowsPath(newPath, ctx.cwd)))
			) {
				return "high_impact";
			}
			return "reversible_write";
		},
	},
	{
		name: "host_git",
		version: "1.0.0",
		scope: "host:git",
		purpose: "在受控目录执行显式子命令白名单 Git 操作（无条件中和仓内执行配置）",
		phase: "1A",
		parametersSchema: {
			type: "object",
			properties: { repo_path: { type: "string" }, args: { type: "array" } },
			required: ["repo_path", "args"],
		},
		baseRiskLevel: "readonly",
		idempotencyMode: "ledger_only",
		allowDisable: true,
		sidecarPolicy: "conditional",
		executionMode: "sequential",
		headlessPolicy: "仅本地只读允许，写/联网拒",
		taintSource: "fetch/pull 拉入远端内容时",
		resolveRisk: (_args, ctx) =>
			ctx.isHostGitWriteSubcommand || ctx.isHostGitNetworkSubcommand ? "high_impact" : "readonly",
	},
	{
		name: "open_with_default_app",
		version: "1.0.0",
		scope: "host:open",
		purpose: "零 Shell 安全调用系统默认程序打开白名单扩展名本地交付物",
		phase: "1A",
		parametersSchema: {
			type: "object",
			properties: { file_path: { type: "string" } },
			required: ["file_path"],
		},
		baseRiskLevel: "reversible_write",
		idempotencyMode: "ledger_only",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "sequential",
		headlessPolicy: "拒（无 GUI）",
		taintSource: "否",
		resolveRisk: (args, ctx) => {
			if (ctx.tainted || ctx.isOutOfBoundsPath) return "high_impact";
			const fp = typeof args.file_path === "string" ? args.file_path.toLowerCase() : "";
			if (!ctx.isSessionGeneratedArtifact && /\.(?:html|htm|svg|md)$/.test(fp)) {
				return "high_impact";
			}
			return "reversible_write";
		},
	},
	// 1B local tools (always resident alongside 1A)
	{
		name: "clipboard",
		version: "1.0.0",
		scope: "host:clipboard",
		purpose: "合并读写宿主机剪贴板（read 必审并置 tainted；tainted 态 write 防 Pastejacking 提级）",
		phase: "1B",
		parametersSchema: {
			type: "object",
			properties: { action: { type: "string", enum: ["read", "write"] }, text: { type: "string" } },
			required: ["action"],
		},
		baseRiskLevel: "reversible_write",
		idempotencyMode: "ledger_only",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "sequential",
		headlessPolicy: "拒",
		taintSource: "action === 'read' 时",
		searchKeywords: ["剪贴板", "粘贴", "复制", "clipboard", "paste", "copy"],
		resolveRisk: (args, ctx) => (args.action === "read" || ctx.tainted ? "high_impact" : "reversible_write"),
	},
	{
		name: "web_search",
		version: "1.0.0",
		scope: "network:search",
		purpose: "调用国内可用联网搜索适配器检索网页（受出站参数检查与 taint 约束）",
		phase: "1B",
		parametersSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "conditional",
		executionMode: "parallel",
		headlessPolicy: "干净态允许，命中拦截拒",
		taintSource: "是（始终置 true）",
		searchKeywords: ["搜索", "联网", "网页检索", "web", "search"],
		resolveRisk: (_args, ctx) => (ctx.tainted ? "high_impact" : "readonly"),
	},
	{
		name: "fetch_url",
		version: "1.0.0",
		scope: "network:fetch",
		purpose: "抓取网页转 Markdown 或受控下载资料至 evidence/raw_docs/inbox/（含 DNS/IP SSRF 封堵）",
		phase: "1B",
		parametersSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "conditional",
		executionMode: "parallel",
		headlessPolicy: "干净态只读允许，需审批/写拒",
		taintSource: "是（始终置 true）",
		searchKeywords: ["抓取", "下载", "网页", "fetch", "url", "download"],
		resolveRisk: (args, ctx) =>
			ctx.tainted || (typeof args.saveTo === "string" && args.saveTo.trim().length > 0) ? "high_impact" : "readonly",
	},
	{
		name: "analyze_visual",
		version: "1.0.0",
		scope: "workspace:read+vision:api",
		purpose: "调用云端视觉 API 解读本地图片或 PDF 页面（<=10MB 图 / <=50MB PDF / <=3 页）",
		phase: "1B",
		parametersSchema: {
			type: "object",
			properties: { file_path: { type: "string" }, question: { type: "string" } },
			required: ["file_path", "question"],
		},
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "parallel",
		headlessPolicy: "允许（受限区）",
		taintSource: "分析非 knowledge/notes/ 与非受信任 raw_docs 来源时",
		searchKeywords: ["视觉", "识图", "截图", "ocr", "vision", "image", "pdf"],
	},
	{
		name: "tool_search",
		version: "1.0.0",
		scope: "mcp:discover",
		purpose: "按需检索并延迟激活已授权外部 MCP 工具（仅配置外部 MCP 时暴露）",
		phase: "1B",
		parametersSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		baseRiskLevel: "readonly",
		idempotencyMode: "none",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "parallel",
		headlessPolicy: "允许",
		taintSource: "否",
	},
];

/** Default governance metadata for downstream Ch5/Ch6 tools when registered explicitly. */
export function buildExternalMcpToolMetadata(params: {
	toolName: string;
	serverName: string;
	description: string;
	inputSchema: Record<string, unknown>;
	riskLevel?: ToolRiskLevel;
	sidecarPolicy?: ToolSidecarPolicy;
	trustedReadOnly?: boolean;
	searchKeywords?: string[];
}): ToolGovernanceMetadata {
	const baseRiskLevel = params.riskLevel ?? "high_impact";
	const sidecarPolicy = params.sidecarPolicy ?? "always";
	return {
		name: params.toolName,
		version: "1.0.0",
		scope: "external_mcp",
		purpose: params.description || `外部 MCP 工具 (${params.serverName})`,
		phase: "1B",
		parametersSchema:
			Object.keys(params.inputSchema).length > 0 ? params.inputSchema : { type: "object", properties: {} },
		baseRiskLevel,
		riskLevel: baseRiskLevel,
		permissionScope: "external_mcp",
		idempotencyMode: "ledger_only",
		allowDisable: true,
		sidecarPolicy,
		executionMode: "sequential",
		headlessPolicy: baseRiskLevel === "readonly" ? "降标只读且干净态允许" : "默认拒",
		taintSource: params.trustedReadOnly ? "否（全局 trustedReadOnly: true）" : "是（默认置 tainted = true）",
		searchKeywords: params.searchKeywords,
	};
}

/** Estimate total Schema Token size for a list of registered tool metadata entries (calibrated by `/doctor`). */
export function estimateToolSchemaTokens(entries: readonly GovernedToolEntry[]): {
	totalTokens: number;
	byTool: Array<{ name: string; tokens: number }>;
} {
	const byTool = entries.map((e) => {
		const serialized = JSON.stringify({
			name: e.metadata.name,
			description: e.metadata.purpose,
			parameters: e.metadata.parametersSchema,
		});
		return { name: e.metadata.name, tokens: estimateTextTokens(serialized) };
	});
	const totalTokens = byTool.reduce((sum, item) => sum + item.tokens, 0);
	return { totalTokens, byTool };
}

/** Strictly validate required governance metadata using TypeBox (throws `CONFIG_INVALID` on violation). */
export function validateToolMetadata(raw: Partial<ToolGovernanceMetadata>): ToolGovernanceMetadata {
	const normalized: ToolGovernanceMetadata = {
		name: typeof raw.name === "string" ? raw.name.trim() : "",
		version: typeof raw.version === "string" ? raw.version.trim() : "",
		scope: typeof raw.scope === "string" ? raw.scope.trim() : (raw.permissionScope?.trim() ?? ""),
		purpose: typeof raw.purpose === "string" ? raw.purpose.trim() : "",
		phase: raw.phase,
		parametersSchema:
			typeof raw.parametersSchema === "object" &&
			raw.parametersSchema !== null &&
			!Array.isArray(raw.parametersSchema)
				? raw.parametersSchema
				: {},
		baseRiskLevel: raw.baseRiskLevel ?? raw.riskLevel ?? ("high_impact" as ToolRiskLevel),
		idempotencyMode: raw.idempotencyMode ?? "none",
		allowDisable: raw.allowDisable ?? true,
		dependsOn: raw.dependsOn ? [...raw.dependsOn] : undefined,
		sidecarPolicy: raw.sidecarPolicy ?? "skip",
		executionMode: raw.executionMode ?? "sequential",
		headlessPolicy: raw.headlessPolicy?.trim() || "需人工确认则拒",
		taintSource: raw.taintSource?.trim() || "否",
		searchKeywords: raw.searchKeywords ? [...raw.searchKeywords] : undefined,
		resolveRisk: raw.resolveRisk,
	};

	if (Object.keys(normalized.parametersSchema).length === 0) {
		throw new ToolGovernanceError(
			`工具 "${normalized.name || "(unknown)"}" 缺少有效的 parametersSchema 元数据，拒绝启用。`,
		);
	}
	if (!raw.baseRiskLevel && !raw.riskLevel) {
		throw new ToolGovernanceError(`工具 "${normalized.name || "(unknown)"}" 缺少必填字段 baseRiskLevel，拒绝启用。`);
	}
	if (!validateMetaSchema.Check(normalized)) {
		const err = validateMetaSchema.Errors(normalized)[0];
		const label = raw.name?.trim() || "(unknown)";
		throw new ToolGovernanceError(
			`工具 "${label}" 治理元数据 Schema 校验失败：${err?.instancePath ?? "root"} ${err?.message ?? "invalid"}`,
		);
	}

	normalized.riskLevel = normalized.baseRiskLevel;
	normalized.permissionScope = normalized.scope;
	return normalized;
}

/**
 * Compute deterministic exposed tools:
 * - Local tools stay ALWAYS resident (`immediate`) to protect DeepSeek Prompt Cache!
 * - `web_search` is excluded when no search API credential/baseUrl is configured.
 * - `tool_search` is exposed ONLY when >= 1 authorized external MCP server is configured.
 * - `disabled` uses the Session-Locked snapshot (removed on next session start, blocked immediately in `tool_call`).
 */
export function computeExposedTools(
	registeredTools: readonly string[],
	profile: ToolExposureProfile,
	config: Pick<AssistantConfig, "search" | "models">,
	gov: ToolGovernanceRegistry,
	options: {
		hasMcpServers?: boolean;
		extraEnabled?: ReadonlySet<string>;
		frozenDisabledSet?: ReadonlySet<string>;
	} = {},
): string[] {
	const hasSearch = Boolean(config.search?.baseUrl || config.models.search?.baseUrl);
	const hasVision = Boolean(
		config.models.vision?.baseUrl && (config.models.vision?.modelId || config.models.vision?.model),
	);
	const hasMcp = Boolean(options.hasMcpServers);

	return registeredTools.filter((name) => {
		// Default-Deny: unregistered tools are NEVER activated!
		if (!gov.has(name)) return false;
		if (options.frozenDisabledSet ? options.frozenDisabledSet.has(name) : !gov.isEnabled(name)) return false;
		if (name === "web_search" && !hasSearch) return false;
		if (name === "analyze_visual" && !hasVision) return false;
		if (name === "tool_search" && !hasMcp) return false;
		if (options.extraEnabled?.has(name)) return true;
		if (profile === "full") return true;
		if (profile === "standard") return TOOL_PROFILE_SETS.standard.has(name);
		return TOOL_PROFILE_SETS.minimal.has(name);
	});
}

/**
 * Zero-intrusion sidecar ToolGovernanceRegistry enforcing Default-Deny, monotonic risk escalation,
 * `allowDisable` / `dependsOn` guards, and global ∪ workspace `tools.disabled` union semantics.
 */
export class ToolGovernanceRegistry {
	private readonly entries = new Map<string, GovernedToolEntry>();
	private readonly configDisabled = new Set<string>();
	private readonly statePath: string | undefined;

	constructor(statePath?: string, initialConfigDisabled: readonly string[] = []) {
		this.statePath = statePath;
		for (const name of initialConfigDisabled) {
			if (name.trim()) this.configDisabled.add(name.trim());
		}
	}

	/** Validate metadata and register a tool into governance tracking (throws `CONFIG_INVALID` if incomplete). */
	register(raw: Partial<ToolGovernanceMetadata>): GovernedToolEntry {
		const metadata = validateToolMetadata(raw);
		const persisted = this.loadPersistedDisabled();
		const isConfigDisabled = this.configDisabled.has(metadata.name) && metadata.allowDisable;
		const disabledInfo = persisted.disabled[metadata.name];
		const effectivelyDisabled = metadata.allowDisable && (Boolean(disabledInfo) || isConfigDisabled);

		const entry: GovernedToolEntry = {
			metadata,
			enabled: !effectivelyDisabled,
			disabledReason: effectivelyDisabled ? (disabledInfo?.reason ?? "配置项 tools.disabled 停用") : undefined,
			health: effectivelyDisabled ? "disabled" : "healthy",
			callCount: 0,
			failureCount: 0,
			consecutiveFailures: 0,
			updatedAt: new Date().toISOString(),
		};
		this.entries.set(metadata.name, entry);
		return entry;
	}

	/** Seed all built-in Ch4 governance metadata entries. */
	registerBuiltins(): void {
		for (const meta of BUILTIN_ASSISTANT_TOOL_METADATA) {
			if (!this.entries.has(meta.name)) {
				this.register(meta);
			}
		}
	}

	/** Check whether a tool has been explicitly registered (Default-Deny guard). */
	has(toolName: string): boolean {
		return this.entries.has(toolName);
	}

	/** Return names of registered tools whose `dependsOn` references `toolName`. */
	findDependents(toolName: string): string[] {
		const out: string[] = [];
		for (const entry of this.entries.values()) {
			if (entry.metadata.dependsOn?.includes(toolName)) {
				out.push(entry.metadata.name);
			}
		}
		return out;
	}

	/** Compute monotonic effective risk: `max(baseRiskLevel, resolveRisk(args, runtimeCtx))` (never downgrades). */
	computeEffectiveRisk(
		toolName: string,
		args: Record<string, unknown>,
		runtimeCtx: RiskResolutionContext,
	): ToolRiskLevel {
		const entry = this.entries.get(toolName);
		if (!entry) return "high_impact";
		const base = entry.metadata.baseRiskLevel;
		if (!entry.metadata.resolveRisk) return base;
		return maxRisk(base, entry.metadata.resolveRisk(args, runtimeCtx));
	}

	/** Disable a tool immediately (blocks `tool_call` & `tool_search`; refuses `allowDisable: false`). */
	disable(toolName: string, reason = "用户手动停用"): { ok: boolean; reason?: string; dependents?: string[] } {
		const entry = this.entries.get(toolName);
		if (!entry) {
			return { ok: false, reason: `未找到受管工具 "${toolName}"。` };
		}
		if (!entry.metadata.allowDisable) {
			return {
				ok: false,
				reason: `安全保护：核心工具 "${toolName}" 设为 allowDisable=false，禁止停用（防止破坏 FileStateTracker 或状态机）。`,
			};
		}
		entry.enabled = false;
		entry.disabledReason = reason;
		entry.health = "disabled";
		entry.updatedAt = new Date().toISOString();

		if (this.statePath) {
			const state = this.loadPersistedDisabled();
			state.disabled[toolName] = { reason, disabledAt: entry.updatedAt };
			this.savePersistedDisabled(state);
		}
		return { ok: true, dependents: this.findDependents(toolName) };
	}

	/** Re-enable a previously disabled tool (cannot bypass global config lock unless caller updates config). */
	enable(toolName: string): boolean {
		const entry = this.entries.get(toolName);
		if (!entry) return false;
		this.configDisabled.delete(toolName);
		entry.enabled = true;
		entry.disabledReason = undefined;
		entry.health =
			entry.consecutiveFailures >= 3 ? "unhealthy" : entry.consecutiveFailures > 0 ? "degraded" : "healthy";
		entry.updatedAt = new Date().toISOString();

		if (this.statePath) {
			const state = this.loadPersistedDisabled();
			delete state.disabled[toolName];
			this.savePersistedDisabled(state);
		}
		return true;
	}

	/** Strict Default-Deny: unregistered tools ALWAYS return false. */
	isEnabled(toolName: string): boolean {
		const entry = this.entries.get(toolName);
		if (!entry) return false;
		return entry.enabled;
	}

	get(toolName: string): GovernedToolEntry | undefined {
		return this.entries.get(toolName);
	}

	list(): GovernedToolEntry[] {
		return [...this.entries.values()].sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
	}

	getDisabledNames(): string[] {
		return this.list()
			.filter((e) => !e.enabled)
			.map((e) => e.metadata.name);
	}

	recordExecution(toolName: string, ok: boolean, errorSummary?: string): void {
		const entry = this.entries.get(toolName);
		if (!entry) return;
		entry.callCount += 1;
		entry.updatedAt = new Date().toISOString();
		if (ok) {
			entry.consecutiveFailures = 0;
			entry.lastError = undefined;
			if (entry.enabled) entry.health = "healthy";
		} else {
			entry.failureCount += 1;
			entry.consecutiveFailures += 1;
			entry.lastError = errorSummary?.slice(0, 160) ?? "execution error";
			if (entry.enabled) {
				entry.health = entry.consecutiveFailures >= 3 ? "unhealthy" : "degraded";
			}
		}
	}

	getHealthSummary(): ToolHealthSummary {
		const all = this.list();
		const degraded: string[] = [];
		const unhealthy: string[] = [];
		let enabled = 0;
		let disabled = 0;
		let healthy = 0;

		for (const item of all) {
			if (!item.enabled) {
				disabled += 1;
				continue;
			}
			enabled += 1;
			if (item.health === "healthy") healthy += 1;
			else if (item.health === "degraded") degraded.push(item.metadata.name);
			else if (item.health === "unhealthy") unhealthy.push(item.metadata.name);
		}
		return { total: all.length, enabled, disabled, healthy, degraded, unhealthy };
	}

	/** Estimate total Schema tokens for currently registered enabled tools (used by `/doctor`). */
	estimateSchemaTokens(activeToolNames?: ReadonlySet<string>): {
		totalTokens: number;
		byTool: Array<{ name: string; tokens: number }>;
	} {
		const list = this.list().filter((e) => (activeToolNames ? activeToolNames.has(e.metadata.name) : e.enabled));
		return estimateToolSchemaTokens(list);
	}

	private loadPersistedDisabled(): PersistedGovernanceState {
		if (!this.statePath || !existsSync(this.statePath)) {
			return { version: 1, disabled: {} };
		}
		try {
			const parsed = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<PersistedGovernanceState>;
			return {
				version: 1,
				disabled: parsed.disabled && typeof parsed.disabled === "object" ? parsed.disabled : {},
			};
		} catch {
			return { version: 1, disabled: {} };
		}
	}

	private savePersistedDisabled(state: PersistedGovernanceState): void {
		if (!this.statePath) return;
		mkdirSync(dirname(this.statePath), { recursive: true });
		writeFileSync(this.statePath, JSON.stringify(state, null, 2), "utf8");
	}
}

export interface AttachToolGovernanceOptions {
	registry?: ToolGovernanceRegistry;
	hasMcpServers?: () => boolean;
	onToolDisabled?: (toolName: string) => void;
	getDependencyReadiness?: () => Record<string, string>;
}

/**
 * Attach tool governance hooks onto pi's ExtensionAPI:
 * - Default-Deny guard on `tool_call` (hard blocks `powershell` and any unregistered/disabled tool with `TOOL_DISABLED`)
 * - Immediate block on `/tools disable` while keeping current session exposed Schemas FROZEN (Cache-safe!)
 * - `/tools [status | info <name> | list | health | disable <name> | enable <name> | profile]`
 */
export function attachToolGovernanceModule(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	registryOrOptions?: ToolGovernanceRegistry | AttachToolGovernanceOptions,
): ToolGovernanceRegistry {
	const opts: AttachToolGovernanceOptions =
		registryOrOptions instanceof ToolGovernanceRegistry ? { registry: registryOrOptions } : (registryOrOptions ?? {});
	const initialDisabled = [
		...new Set([...(runtime.config.runtime.disabledTools ?? []), ...(runtime.config.tools?.disabled ?? [])]),
	];
	const gov =
		opts.registry ??
		new ToolGovernanceRegistry(join(runtime.workspace.stateDir, "tools-governance.json"), initialDisabled);
	gov.registerBuiltins();

	let currentProfile: ToolExposureProfile = runtime.config.tools?.profile ?? "full";
	let knownRegisteredTools: string[] | undefined;
	let frozenDisabledAtSessionStart = new Set<string>(gov.getDisabledNames());
	const extraEnabled = new Set<string>();

	const syncExposedToolsOnSessionStart = () => {
		if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
		const current = pi.getActiveTools();
		if (!knownRegisteredTools) {
			knownRegisteredTools = [...current];
		} else {
			for (const t of current) {
				if (!knownRegisteredTools.includes(t)) knownRegisteredTools.push(t);
			}
		}
		frozenDisabledAtSessionStart = new Set<string>(gov.getDisabledNames());
		const exposed = computeExposedTools(knownRegisteredTools, currentProfile, runtime.config, gov, {
			hasMcpServers: opts.hasMcpServers ? opts.hasMcpServers() : false,
			extraEnabled,
			frozenDisabledSet: frozenDisabledAtSessionStart,
		});
		pi.setActiveTools(exposed);
	};

	pi.on("session_start", () => {
		syncExposedToolsOnSessionStart();
	});

	pi.on("tool_call", (event) => {
		// Explicit defense-in-depth block for built-in Windows powershell tool
		if (event.toolName === "powershell") {
			return {
				block: true,
				reason: "TOOL_DISABLED：已硬性禁用内置 powershell 工具，请使用受控 bash 工具（Docker / Git Bash）。",
			};
		}
		// Default-Deny for any unknown/unregistered tool
		if (!gov.has(event.toolName)) {
			return {
				block: true,
				reason: `TOOL_DISABLED：未知工具 "${event.toolName}" 未在 ToolGovernanceRegistry 显式登记（Default-Deny）。`,
			};
		}
		if (!gov.isEnabled(event.toolName)) {
			const entry = gov.get(event.toolName);
			return {
				block: true,
				reason: `TOOL_DISABLED：工具 "${event.toolName}" 当前已停用（原因：${entry?.disabledReason ?? "已停用"}），禁止调用。可使用 /tools enable ${event.toolName} 重新启用。`,
			};
		}
		return undefined;
	});

	pi.on("tool_result", (event) => {
		const errText = event.isError
			? event.content
					.filter((b): b is { type: "text"; text: string } => b.type === "text")
					.map((b) => b.text)
					.join(" ")
			: undefined;
		gov.recordExecution(event.toolName, !event.isError, errText);
	});

	pi.registerCommand("tools", {
		description:
			"工具治理与健康视图：/tools [status | info <工具名> | list | health | disable <工具名> | enable <工具名> | profile]",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "status").toLowerCase();

			if (sub === "status" || sub === "health") {
				const summary = gov.getHealthSummary();
				const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
				const schemaStats = gov.estimateSchemaTokens(active.length > 0 ? new Set(active) : undefined);
				const deps = opts.getDependencyReadiness?.() ?? {};
				const depLines = Object.entries(deps).map(([k, v]) => `  - ${k}: ${v}`);
				const lines = [
					`工具治理状态（总计 ${summary.total} | 启用 ${summary.enabled} | 停用 ${summary.disabled} | 健康 ${summary.healthy} | 当前暴露 ${active.length} | Schema ≈ ${schemaStats.totalTokens} Tokens）`,
					`降级工具：${summary.degraded.length > 0 ? summary.degraded.join(", ") : "无"}`,
					`异常工具：${summary.unhealthy.length > 0 ? summary.unhealthy.join(", ") : "无"}`,
					...(depLines.length > 0 ? ["底层依赖就绪态：", ...depLines] : []),
				];
				notifyOrLog(ctx, lines.join("\n"), summary.unhealthy.length > 0 ? "warning" : "info");
				return;
			}

			if (sub === "info") {
				const name = parts[1];
				if (!name) {
					notifyOrLog(ctx, "用法：/tools info <工具名>", "warning");
					return;
				}
				const entry = gov.get(name);
				if (!entry) {
					notifyOrLog(ctx, `未找到受管工具 "${name}"。`, "warning");
					return;
				}
				const schemaEst = estimateToolSchemaTokens([entry]).totalTokens;
				const m = entry.metadata;
				const lines = [
					`[${m.name}@${m.version}] (${entry.enabled ? entry.health : `DISABLED: ${entry.disabledReason}`})`,
					`  说明: ${m.purpose}`,
					`  作用域: ${m.scope} | 基准风险: ${m.baseRiskLevel} | 幂等: ${m.idempotencyMode} | Sidecar: ${m.sidecarPolicy}`,
					`  执行模式: ${m.executionMode} | 可停用: ${m.allowDisable} | Schema ≈ ${schemaEst} Tokens`,
					`  Headless: ${m.headlessPolicy} | 污染源: ${m.taintSource}`,
					`  本会话统计: calls=${entry.callCount}, failures=${entry.failureCount}${entry.lastError ? `, lastError=${entry.lastError}` : ""}`,
				];
				notifyOrLog(ctx, lines.join("\n"), "info");
				return;
			}

			if (sub === "profile") {
				const next = parts[1]?.toLowerCase() as ToolExposureProfile | undefined;
				if (!next) {
					const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
					notifyOrLog(
						ctx,
						`当前工具档位：${currentProfile}（已激活 ${active.length} 个工具）。\n可用档位：/tools profile minimal | standard | full`,
						"info",
					);
					return;
				}
				if (!VALID_TOOL_PROFILES.includes(next)) {
					notifyOrLog(ctx, `非法工具档位 "${next}"，可选值：minimal | standard | full`, "warning");
					return;
				}
				currentProfile = next;
				extraEnabled.clear();
				notifyOrLog(
					ctx,
					`已记录工具档位 "${currentProfile}"（为保护 Prompt Cache，Schema 变更将在下个会话生效）。`,
					"info",
				);
				return;
			}

			if (sub === "list") {
				const activeSet = new Set(typeof pi.getActiveTools === "function" ? pi.getActiveTools() : []);
				const lines = [
					`受管工具清单（已暴露 ${activeSet.size} 个；本地工具常驻保缓存）：`,
					...gov.list().map((e) => {
						const state = !e.enabled
							? "DISABLED"
							: activeSet.size === 0 || activeSet.has(e.metadata.name)
								? e.health
								: "DORMANT";
						return `- ${e.metadata.name} [${state} | ${e.metadata.baseRiskLevel} | ${e.metadata.executionMode}] ${e.metadata.purpose}`;
					}),
				];
				notifyOrLog(ctx, lines.join("\n"), "info");
				return;
			}

			if (sub === "disable") {
				const toolName = parts[1];
				if (!toolName) {
					notifyOrLog(ctx, "用法：/tools disable <工具名> [原因]", "warning");
					return;
				}
				const dependents = gov.findDependents(toolName);
				if (dependents.length > 0 && ctx.hasUI) {
					const confirm = await ctx.ui.select(
						`工具 "${toolName}" 被以下能力依赖：${dependents.join(", ")}。确认继续停用吗？`,
						["取消", `确认停用 ${toolName}`],
					);
					if (confirm !== `确认停用 ${toolName}`) return;
				}
				const reason = parts.slice(2).join(" ").trim() || "用户手动停用";
				const res = gov.disable(toolName, reason);
				if (!res.ok) {
					notifyOrLog(ctx, res.reason ?? "停用失败", "warning");
					return;
				}
				extraEnabled.delete(toolName);
				opts.onToolDisabled?.(toolName);
				// Note: DO NOT mutate active tool schemas mid-session to preserve DeepSeek Prompt Cache!
				notifyOrLog(
					ctx,
					`已即时阻断工具 "${toolName}"（tool_call 与 tool_search 立即生效）；为保护 Prompt Cache，Schema 将在下个会话移除。`,
					"info",
				);
				return;
			}

			if (sub === "enable") {
				const toolName = parts[1];
				if (!toolName) {
					notifyOrLog(ctx, "用法：/tools enable <工具名>", "warning");
					return;
				}
				if (!gov.enable(toolName)) {
					notifyOrLog(ctx, `未找到受管工具 "${toolName}"。`, "warning");
					return;
				}
				extraEnabled.add(toolName);
				notifyOrLog(
					ctx,
					`已重新启用工具 "${toolName}"（若当前会话未暴露其 Schema，下个会话生效以保 Prompt Cache）。`,
					"info",
				);
				return;
			}

			notifyOrLog(
				ctx,
				"未知子命令。可用：/tools [status | info <工具名> | list | health | disable <工具名> | enable <工具名> | profile]",
				"warning",
			);
		},
	});

	return gov;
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
