// Tool metadata validation, health tracking, and runtime disable/enable governance (PA-TLS-01, TLS-001, TLS-007).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantConfig, ToolExposureProfile } from "../config.ts";
import type { AssistantRuntime } from "../extension.ts";

export type ToolRiskLevel = "readonly" | "reversible_write" | "high_impact";
export type ToolHealthStatus = "healthy" | "degraded" | "unhealthy" | "disabled";

export interface ToolGovernanceMetadata {
	name: string;
	purpose: string;
	parametersSchema: Record<string, unknown>;
	permissionScope: string;
	riskLevel: ToolRiskLevel;
	version: string;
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

export class ToolGovernanceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolGovernanceError";
	}
}

interface PersistedGovernanceState {
	version: 1;
	disabled: Record<string, { reason: string; disabledAt: string }>;
}

const VALID_RISK_LEVELS: readonly ToolRiskLevel[] = ["readonly", "reversible_write", "high_impact"];
const VALID_TOOL_PROFILES: readonly ToolExposureProfile[] = ["minimal", "standard", "full"];

/** Static tool exposure tiers keeping Turn-1 token overhead small and Prompt Cache stable. */
export const TOOL_PROFILE_SETS: Readonly<{ minimal: ReadonlySet<string>; standard: ReadonlySet<string> }> = {
	minimal: new Set(["read", "write", "edit", "grep", "find", "ls", "bash", "search_knowledge"]),
	standard: new Set([
		"read",
		"write",
		"edit",
		"grep",
		"find",
		"ls",
		"bash",
		"search_knowledge",
		"search_memory",
		"browse_knowledge_index",
		"todo",
		"task_criteria",
		"fetch_url",
		"web_search",
		"analyze_visual",
		"request_human_approval",
		"request_human_input",
	]),
};

/**
 * Compute the deterministic exposed tool list for a given profile and runtime config:
 * - Excludes unconfigured optional backends (web_search, analyze_visual, mcp_*);
 * - Excludes manually disabled tools;
 * - Applies minimal / standard / full tier filtering while preserving registration order.
 */
export function computeExposedTools(
	registeredTools: readonly string[],
	profile: ToolExposureProfile,
	config: Pick<AssistantConfig, "search" | "models">,
	gov: ToolGovernanceRegistry,
	options: { hasMcpServers?: boolean; extraEnabled?: ReadonlySet<string> } = {},
): string[] {
	const hasSearch = Boolean(config.search?.baseUrl);
	const hasVision = Boolean(config.models.vision?.baseUrl && config.models.vision?.model);
	const hasMcp = Boolean(options.hasMcpServers);

	return registeredTools.filter((name) => {
		if (!gov.isEnabled(name)) return false;
		if (name === "web_search" && !hasSearch) return false;
		if (name === "analyze_visual" && !hasVision) return false;
		if ((name === "mcp_discover" || name === "mcp_call") && !hasMcp) return false;
		if (options.extraEnabled?.has(name)) return true;
		if (profile === "full") return true;
		if (profile === "standard") return TOOL_PROFILE_SETS.standard.has(name);
		return TOOL_PROFILE_SETS.minimal.has(name);
	});
}

/** Default governance metadata catalog for built-in pi and personal-assistant tools. */
export const BUILTIN_ASSISTANT_TOOL_METADATA: readonly ToolGovernanceMetadata[] = [
	{
		name: "read",
		purpose: "读取受控路径内的文件内容",
		parametersSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		permissionScope: "workspace:read",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "grep",
		purpose: "在受控路径内检索文本模式",
		parametersSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
		permissionScope: "workspace:read",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "find",
		purpose: "按名称或模式查找受控目录文件",
		parametersSchema: { type: "object", properties: { path: { type: "string" } } },
		permissionScope: "workspace:read",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "ls",
		purpose: "列出受控目录内容",
		parametersSchema: { type: "object", properties: { path: { type: "string" } } },
		permissionScope: "workspace:read",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "write",
		purpose: "在受控读写区创建或覆写文件（带写前快照）",
		parametersSchema: {
			type: "object",
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["path", "content"],
		},
		permissionScope: "workspace:write",
		riskLevel: "reversible_write",
		version: "1.0.0",
	},
	{
		name: "edit",
		purpose: "对受控读写区文件执行局部编辑（带写前快照）",
		parametersSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		permissionScope: "workspace:write",
		riskLevel: "reversible_write",
		version: "1.0.0",
	},
	{
		name: "bash",
		purpose: "在 Docker 沙箱或受控环境执行命令",
		parametersSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
		permissionScope: "sandbox:exec",
		riskLevel: "high_impact",
		version: "1.0.0",
	},
	{
		name: "todo",
		purpose: "维护可见任务清单与进度",
		parametersSchema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] },
		permissionScope: "session:state",
		riskLevel: "reversible_write",
		version: "1.0.0",
	},
	{
		name: "search_session_history",
		purpose: "只读检索当前会话原始 JSONL 轨迹",
		parametersSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		permissionScope: "evidence:sessions:read",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "search_knowledge",
		purpose: "混合检索个人 Markdown 笔记与 PDF 知识库",
		parametersSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		permissionScope: "knowledge:read",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "search_memory",
		purpose: "混合检索多会话情景记忆日志",
		parametersSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		permissionScope: "knowledge:memory:read",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "browse_knowledge_index",
		purpose: "读取知识库目录级 _index.md 概览",
		parametersSchema: { type: "object", properties: { dir: { type: "string" } } },
		permissionScope: "knowledge:notes:read",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "web_search",
		purpose: "调用外部搜索 API 获取调研线索",
		parametersSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
		permissionScope: "network:search",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "fetch_url",
		purpose: "抓取外部网页并降格为不可信内容",
		parametersSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
		permissionScope: "network:fetch",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "analyze_visual",
		purpose: "调用云端视觉 API 解析图片或 PDF 页面图表",
		parametersSchema: {
			type: "object",
			properties: { file_path: { type: "string" }, question: { type: "string" } },
			required: ["file_path", "question"],
		},
		permissionScope: "workspace:read+vision:api",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "request_human_approval",
		purpose: "发起两段式人工确认并生成参数绑定审批票据",
		parametersSchema: {
			type: "object",
			properties: { action_summary: { type: "string" } },
			required: ["action_summary"],
		},
		permissionScope: "ui:approval",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "request_human_input",
		purpose: "在需求存在歧义时向用户请求补充输入",
		parametersSchema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
		permissionScope: "ui:input",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "mcp_discover",
		purpose: "按需延迟发现已审查并锁定版本的 MCP 工具",
		parametersSchema: { type: "object", properties: { server: { type: "string" } } },
		permissionScope: "mcp:discover",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "mcp_call",
		purpose: "调用已审查且未撤销授权的 MCP 工具",
		parametersSchema: {
			type: "object",
			properties: { server: { type: "string" }, tool: { type: "string" } },
			required: ["server", "tool"],
		},
		permissionScope: "mcp:invoke",
		riskLevel: "high_impact",
		version: "1.0.0",
	},
	{
		name: "generate_html_report",
		purpose: "生成并校验单文件交互式 HTML 报告",
		parametersSchema: {
			type: "object",
			properties: { output_path: { type: "string" }, title: { type: "string" } },
			required: ["output_path", "title"],
		},
		permissionScope: "workspace:write",
		riskLevel: "reversible_write",
		version: "1.0.0",
	},
	{
		name: "monitor_shell",
		purpose: "异步监控后台 Docker 沙箱长耗时命令",
		parametersSchema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] },
		permissionScope: "sandbox:exec",
		riskLevel: "high_impact",
		version: "1.0.0",
	},
	{
		name: "task_criteria",
		purpose: "登记与更新当前任务的验收标准与程序化校验结果（PA-RUN-03）",
		parametersSchema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] },
		permissionScope: "session:state",
		riskLevel: "reversible_write",
		version: "1.0.0",
	},
	{
		name: "host_git",
		purpose: "在受控目录执行宿主机白名单 Git 操作（PA-SEC-09）",
		parametersSchema: {
			type: "object",
			properties: { repo_path: { type: "string" }, args: { type: "array" } },
			required: ["repo_path", "args"],
		},
		permissionScope: "host:git",
		riskLevel: "reversible_write",
		version: "1.0.0",
	},
	{
		name: "open_with_default_app",
		purpose: "使用系统默认程序打开工作区交付物（PA-SEC-09）",
		parametersSchema: {
			type: "object",
			properties: { file_path: { type: "string" } },
			required: ["file_path"],
		},
		permissionScope: "host:open",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "clipboard_read",
		purpose: "只读读取宿主机剪贴板并自动凭据脱敏（PA-SEC-09）",
		parametersSchema: { type: "object", properties: {} },
		permissionScope: "host:clipboard:read",
		riskLevel: "readonly",
		version: "1.0.0",
	},
	{
		name: "clipboard_write",
		purpose: "向宿主机剪贴板写入文本内容（PA-SEC-09）",
		parametersSchema: {
			type: "object",
			properties: { text: { type: "string" } },
			required: ["text"],
		},
		permissionScope: "host:clipboard:write",
		riskLevel: "reversible_write",
		version: "1.0.0",
	},
];

/** Strictly validate required governance metadata before allowing a tool to be enabled. */
export function validateToolMetadata(raw: Partial<ToolGovernanceMetadata>): ToolGovernanceMetadata {
	const name = requireField(raw.name, "name");
	const purpose = requireField(raw.purpose, "purpose");
	const permissionScope = requireField(raw.permissionScope, "permissionScope");
	const version = requireField(raw.version, "version");

	if (
		typeof raw.parametersSchema !== "object" ||
		raw.parametersSchema === null ||
		Array.isArray(raw.parametersSchema) ||
		Object.keys(raw.parametersSchema).length === 0
	) {
		throw new ToolGovernanceError(`工具 "${name}" 缺少有效的 parametersSchema 元数据，拒绝启用。`);
	}

	if (!raw.riskLevel || !VALID_RISK_LEVELS.includes(raw.riskLevel)) {
		throw new ToolGovernanceError(
			`工具 "${name}" 缺少合法的 riskLevel（必须为 ${VALID_RISK_LEVELS.join(" | ")}），拒绝启用。`,
		);
	}

	return {
		name,
		purpose,
		parametersSchema: raw.parametersSchema,
		permissionScope,
		riskLevel: raw.riskLevel,
		version,
	};
}

/** Tool governance registry tracking metadata, health status, and per-tool disable switches. */
export class ToolGovernanceRegistry {
	private readonly entries = new Map<string, GovernedToolEntry>();
	private readonly statePath: string | undefined;

	constructor(statePath?: string) {
		this.statePath = statePath;
	}

	/** Validate metadata and register a tool into governance tracking. */
	register(raw: Partial<ToolGovernanceMetadata>): GovernedToolEntry {
		const metadata = validateToolMetadata(raw);
		const persisted = this.loadPersistedDisabled();
		const disabledInfo = persisted.disabled[metadata.name];
		const entry: GovernedToolEntry = {
			metadata,
			enabled: !disabledInfo,
			disabledReason: disabledInfo?.reason,
			health: disabledInfo ? "disabled" : "healthy",
			callCount: 0,
			failureCount: 0,
			consecutiveFailures: 0,
			updatedAt: new Date().toISOString(),
		};
		this.entries.set(metadata.name, entry);
		return entry;
	}

	/** Seed all built-in assistant tool metadata records. */
	registerBuiltins(): void {
		for (const meta of BUILTIN_ASSISTANT_TOOL_METADATA) {
			if (!this.entries.has(meta.name)) {
				this.register(meta);
			}
		}
	}

	/** Disable a single tool at runtime so it is no longer exposed or callable. */
	disable(toolName: string, reason = "用户手动停用"): boolean {
		const entry = this.entries.get(toolName);
		if (!entry) return false;
		entry.enabled = false;
		entry.disabledReason = reason;
		entry.health = "disabled";
		entry.updatedAt = new Date().toISOString();

		if (this.statePath) {
			const state = this.loadPersistedDisabled();
			state.disabled[toolName] = { reason, disabledAt: entry.updatedAt };
			this.savePersistedDisabled(state);
		}
		return true;
	}

	/** Re-enable a previously disabled tool. */
	enable(toolName: string): boolean {
		const entry = this.entries.get(toolName);
		if (!entry) return false;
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

	/** Check whether a tool is registered and currently enabled. */
	isEnabled(toolName: string): boolean {
		const entry = this.entries.get(toolName);
		if (!entry) return true;
		return entry.enabled;
	}

	/** Get governance entry for a single tool. */
	get(toolName: string): GovernedToolEntry | undefined {
		return this.entries.get(toolName);
	}

	/** List all governed tools sorted alphabetically. */
	list(): GovernedToolEntry[] {
		return [...this.entries.values()].sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
	}

	/** Record a tool invocation outcome and update runtime health status. */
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

	/** Compute aggregate health summary for /tools health and /doctor. */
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
			if (item.health === "healthy") {
				healthy += 1;
			} else if (item.health === "degraded") {
				degraded.push(item.metadata.name);
			} else if (item.health === "unhealthy") {
				unhealthy.push(item.metadata.name);
			}
		}

		return { total: all.length, enabled, disabled, healthy, degraded, unhealthy };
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

/** Attach tool governance hooks (profile-based exposure, disabled-tool enforcement, health tracking, /tools) onto pi. */
export function attachToolGovernanceModule(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	registry?: ToolGovernanceRegistry,
): ToolGovernanceRegistry {
	const gov = registry ?? new ToolGovernanceRegistry(join(runtime.workspace.root, ".pi", "tools-governance.json"));
	gov.registerBuiltins();

	let currentProfile: ToolExposureProfile = runtime.config.tools?.profile ?? "minimal";
	let knownRegisteredTools: string[] | undefined;
	const extraEnabled = new Set<string>();

	const hasConfiguredMcpServers = (): boolean => {
		const regPath = join(runtime.workspace.root, ".pi", "mcp-registry.json");
		if (!existsSync(regPath)) return false;
		try {
			const parsed = JSON.parse(readFileSync(regPath, "utf8")) as { servers?: unknown[] };
			return Array.isArray(parsed.servers) && parsed.servers.length > 0;
		} catch {
			return false;
		}
	};

	const syncExposedTools = (applyProfileFilter: boolean) => {
		if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
		const current = pi.getActiveTools();
		if (!knownRegisteredTools) {
			knownRegisteredTools = [...current];
		} else {
			for (const t of current) {
				if (!knownRegisteredTools.includes(t)) knownRegisteredTools.push(t);
			}
		}

		if (applyProfileFilter) {
			const exposed = computeExposedTools(knownRegisteredTools, currentProfile, runtime.config, gov, {
				hasMcpServers: hasConfiguredMcpServers(),
				extraEnabled,
			});
			pi.setActiveTools(exposed);
			return;
		}

		const filtered = current.filter((name) => gov.isEnabled(name));
		if (filtered.length !== current.length) {
			pi.setActiveTools(filtered);
		}
	};

	pi.on("session_start", () => {
		syncExposedTools(true);
	});

	pi.on("tool_call", (event) => {
		if (!gov.isEnabled(event.toolName)) {
			const entry = gov.get(event.toolName);
			return {
				block: true,
				reason: `工具治理拦截：工具 "${event.toolName}" 当前已停用（原因：${entry?.disabledReason ?? "已停用"}），禁止调用。可使用 /tools enable ${event.toolName} 重新启用。`,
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
			"工具档位与运行期治理：/tools profile [minimal|standard|full] | list | health | disable <工具名> | enable <工具名>",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "list").toLowerCase();

			if (sub === "profile") {
				const next = parts[1]?.toLowerCase() as ToolExposureProfile | undefined;
				if (!next) {
					const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
					notifyOrLog(
						ctx,
						`当前工具档位：${currentProfile}（已激活 ${active.length} 个工具：${active.join(", ") || "无"}）。\n可用档位：/tools profile minimal | standard | full`,
						"info",
					);
					return;
				}
				if (!VALID_TOOL_PROFILES.includes(next)) {
					notifyOrLog(
						ctx,
						`非法工具档位 "${next}"，可选值：minimal（极简省 token）| standard（平衡）| full（全量）`,
						"warning",
					);
					return;
				}
				currentProfile = next;
				extraEnabled.clear();
				syncExposedTools(true);
				const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
				notifyOrLog(
					ctx,
					`已切换工具档位为 "${currentProfile}"（当前暴露 ${active.length} 个工具：${active.join(", ") || "无"}）。\n提示：切换档位会在下一轮重建一次 Prompt Cache，之后持续命中缓存。`,
					"info",
				);
				return;
			}

			if (sub === "list") {
				const activeSet = new Set(typeof pi.getActiveTools === "function" ? pi.getActiveTools() : []);
				const header = `当前工具档位：${currentProfile}（已暴露 ${activeSet.size} 个；可用 /tools profile minimal|standard|full 切换）`;
				const lines = [
					header,
					...gov.list().map((e) => {
						const state = !e.enabled
							? "DISABLED"
							: activeSet.size === 0 || activeSet.has(e.metadata.name)
								? e.health
								: "DORMANT";
						return `- ${e.metadata.name}@${e.metadata.version} [${state} | risk=${e.metadata.riskLevel}] ${e.metadata.purpose}`;
					}),
				];
				notifyOrLog(ctx, lines.join("\n"), "info");
				return;
			}

			if (sub === "health") {
				const summary = gov.getHealthSummary();
				const lines = [
					`工具健康状态（档位=${currentProfile}）：总计 ${summary.total} | 启用 ${summary.enabled} | 停用 ${summary.disabled} | 健康 ${summary.healthy}`,
					`降级工具：${summary.degraded.length > 0 ? summary.degraded.join(", ") : "无"}`,
					`异常工具：${summary.unhealthy.length > 0 ? summary.unhealthy.join(", ") : "无"}`,
				];
				notifyOrLog(ctx, lines.join("\n"), summary.unhealthy.length > 0 ? "warning" : "info");
				return;
			}

			if (sub === "disable") {
				const toolName = parts[1];
				if (!toolName) {
					notifyOrLog(ctx, "用法：/tools disable <工具名> [原因]", "warning");
					return;
				}
				const reason = parts.slice(2).join(" ").trim() || "用户手动停用";
				if (!gov.disable(toolName, reason)) {
					notifyOrLog(ctx, `未找到受管工具 "${toolName}"。`, "warning");
					return;
				}
				extraEnabled.delete(toolName);
				syncExposedTools(false);
				notifyOrLog(ctx, `已停用工具 "${toolName}"（原因：${reason}），不再向模型暴露且调用将被直接拒绝。`, "info");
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
				if (typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function") {
					const active = pi.getActiveTools();
					if (!active.includes(toolName)) {
						pi.setActiveTools([...active, toolName]);
					}
				}
				notifyOrLog(ctx, `已启用并暴露工具 "${toolName}"。`, "info");
				return;
			}

			notifyOrLog(
				ctx,
				"未知子命令。可用：/tools profile [minimal|standard|full] | list | health | disable <工具名> | enable <工具名>",
				"warning",
			);
		},
	});

	return gov;
}

function requireField(value: string | undefined, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new ToolGovernanceError(`工具元数据缺少必填字段 "${field}"，拒绝启用。`);
	}
	return value.trim();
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
