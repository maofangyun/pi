// Lazy-start, on-demand discovery MCP proxy (mcp_discover, mcp_call) with supply-chain pinning
// and human review gates so static prefixes stay small and KV Cache stays warm.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AssistantRuntime } from "../extension.ts";
import type { HitlAuditStore } from "./hitl.ts";

export interface McpToolSchemaSummary {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface McpServerManifestEntry {
	name: string;
	version: string;
	reviewed: boolean;
	reviewedAt?: string;
	description?: string;
	scopes?: string[];
	command?: string;
	args?: string[];
	url?: string;
	tools?: McpToolSchemaSummary[];
}

export interface McpRegistryManifest {
	version: 1;
	servers: McpServerManifestEntry[];
}

export interface McpPermissionView {
	name: string;
	version: string;
	reviewed: boolean;
	revoked: boolean;
	revokedAt?: string;
	revokedReason?: string;
	scopes: string[];
}

export interface McpServerConnector {
	listTools(server: McpServerManifestEntry): Promise<McpToolSchemaSummary[]>;
	callTool(server: McpServerManifestEntry, toolName: string, args: Record<string, unknown>): Promise<string>;
}

export interface AttachMcpProxyOptions {
	manifestPath?: string;
	revocationsPath?: string;
	connector?: McpServerConnector;
	hitlStore?: HitlAuditStore;
	getActiveRunId?: () => string | undefined;
}

interface PersistedMcpRevocations {
	version: 1;
	revoked: Record<string, { revokedAt: string; reason: string }>;
}

const EXACT_PINNED_VERSION_REGEX = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

const McpDiscoverParams = Type.Object({
	server: Type.Optional(Type.String({ description: "目标 MCP 服务器名；省略时仅列出已审查锁定的轻量索引" })),
	query: Type.Optional(Type.String({ description: "按关键词过滤工具名称与描述" })),
});

const McpCallParams = Type.Object({
	server: Type.String({ description: "已审查并锁版本的 MCP 服务器名称" }),
	tool: Type.String({ description: "目标工具名称（先通过 mcp_discover 获取参数 schema）" }),
	arguments: Type.Optional(
		Type.Record(Type.String(), Type.Unknown(), { description: "透传给目标 MCP 工具的 JSON 参数" }),
	),
});

/** Validate supply-chain gate: third-party MCP servers must be human-reviewed and exact-version pinned. */
export function validateMcpSupplyChainGate(
	entry: McpServerManifestEntry,
): { ok: true } | { ok: false; reason: string } {
	if (!entry.reviewed) {
		return {
			ok: false,
			reason: `MCP 服务器 "${entry.name}" 尚未通过人工安全审查（reviewed !== true），禁止启动或调用。`,
		};
	}
	if (!EXACT_PINNED_VERSION_REGEX.test(entry.version.trim())) {
		return {
			ok: false,
			reason: `MCP 服务器 "${entry.name}" 版本 "${entry.version}" 未精确锁定（禁止使用 latest/*/^/~ 等浮动版本）。`,
		};
	}
	return { ok: true };
}

/** Lazy-loading MCP proxy keeping tool schemas out of static prefix, with permission viewing and instant revocation. */
export class LazyMcpProxy {
	private readonly manifestPath: string;
	private readonly revocationsPath: string;
	private readonly connector: McpServerConnector | undefined;
	private readonly startedServers = new Set<string>();
	private readonly cachedTools = new Map<string, McpToolSchemaSummary[]>();

	constructor(manifestPath: string, connector?: McpServerConnector, revocationsPath?: string) {
		this.manifestPath = manifestPath;
		this.revocationsPath = revocationsPath ?? join(dirname(manifestPath), "mcp-revocations.json");
		this.connector = connector;
	}

	/** Load the local MCP registry manifest (returns empty manifest when not configured). */
	loadManifest(): McpRegistryManifest {
		if (!existsSync(this.manifestPath)) {
			return { version: 1, servers: [] };
		}
		const parsed = JSON.parse(readFileSync(this.manifestPath, "utf8")) as Partial<McpRegistryManifest>;
		return {
			version: 1,
			servers: Array.isArray(parsed.servers) ? parsed.servers : [],
		};
	}

	/** Check whether an MCP server's authorization has been revoked (SEC-012). */
	isRevoked(serverName: string): boolean {
		const state = this.loadRevocations();
		return Boolean(state.revoked[serverName]);
	}

	/** List granted permissions and revocation status for all configured MCP servers. */
	listPermissions(): McpPermissionView[] {
		const manifest = this.loadManifest();
		const revocations = this.loadRevocations();
		return manifest.servers.map((srv) => {
			const rev = revocations.revoked[srv.name];
			return {
				name: srv.name,
				version: srv.version,
				reviewed: srv.reviewed,
				revoked: Boolean(rev),
				revokedAt: rev?.revokedAt,
				revokedReason: rev?.reason,
				scopes: srv.scopes && srv.scopes.length > 0 ? srv.scopes : ["default:mcp"],
			};
		});
	}

	/** Immediately revoke authorization for an MCP server and clear its cached session state. */
	revokeServer(serverName: string, reason = "用户撤销授权"): { ok: boolean; message: string } {
		const manifest = this.loadManifest();
		const entry = manifest.servers.find((s) => s.name === serverName);
		if (!entry) {
			return { ok: false, message: `未找到名为 "${serverName}" 的 MCP 服务器。` };
		}

		const revocations = this.loadRevocations();
		revocations.revoked[serverName] = {
			revokedAt: new Date().toISOString(),
			reason,
		};
		this.saveRevocations(revocations);
		this.startedServers.delete(serverName);
		this.cachedTools.delete(serverName);

		return {
			ok: true,
			message: `已立即撤销 MCP 服务器 "${serverName}" 的授权（原因：${reason}），后续发现与调用将被直接拒绝。`,
		};
	}

	/** Discover lightweight server index or lazily load target tool schemas on demand. */
	async discover(serverName?: string, query?: string): Promise<string> {
		const manifest = this.loadManifest();
		if (manifest.servers.length === 0) {
			return `当前未配置任何延迟 MCP 服务器（清单路径：${this.manifestPath}）。优先使用本地脚本 + Skills。`;
		}

		if (!serverName) {
			const lines = ["已登记的 MCP 服务器轻量索引（按需传入 server 名称才延迟加载 schema）："];
			for (const srv of manifest.servers) {
				if (this.isRevoked(srv.name)) {
					lines.push(`- ${srv.name} [已撤销授权]: ${srv.description ?? "(无描述)"}`);
					continue;
				}
				const gate = validateMcpSupplyChainGate(srv);
				const status = gate.ok ? `已审查@${srv.version}` : `已阻止(${gate.reason})`;
				lines.push(`- ${srv.name} [${status}]: ${srv.description ?? "(无描述)"}`);
			}
			return lines.join("\n");
		}

		const entry = manifest.servers.find((s) => s.name === serverName);
		if (!entry) {
			return `未找到名为 "${serverName}" 的 MCP 服务器。`;
		}

		if (this.isRevoked(entry.name)) {
			return `权限撤销拦截（SEC-012）：MCP 服务器 "${entry.name}" 授权已被撤销，拒绝发现或启动。`;
		}

		const gate = validateMcpSupplyChainGate(entry);
		if (!gate.ok) {
			return `供应链守门拦截：${gate.reason}`;
		}

		let tools = this.cachedTools.get(entry.name);
		if (!tools) {
			this.startedServers.add(entry.name);
			if (this.connector) {
				tools = await this.connector.listTools(entry);
			} else {
				tools = entry.tools ?? [];
			}
			this.cachedTools.set(entry.name, tools);
		}

		const q = query?.trim().toLowerCase();
		const filtered = q
			? tools.filter((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
			: tools;

		if (filtered.length === 0) {
			return `MCP 服务器 "${entry.name}" 中未匹配到工具${q ? `（query="${query}"）` : ""}。`;
		}

		const rendered = filtered.map(
			(t) => `### ${entry.name}.${t.name}\n${t.description}\nSchema: ${JSON.stringify(t.inputSchema)}`,
		);
		return `已按需拉取 MCP "${entry.name}@${entry.version}" 的 ${filtered.length} 个工具定义：\n\n${rendered.join("\n\n")}`;
	}

	/** Lazily invoke a tool on a reviewed, version-pinned, non-revoked MCP server. */
	async call(serverName: string, toolName: string, args: Record<string, unknown>): Promise<string> {
		const manifest = this.loadManifest();
		const entry = manifest.servers.find((s) => s.name === serverName);
		if (!entry) {
			return `错误：未找到 MCP 服务器 "${serverName}"。`;
		}

		if (this.isRevoked(entry.name)) {
			return `权限撤销拦截（SEC-012）：MCP 服务器 "${entry.name}" 授权已被撤销，拒绝调用 ${toolName}。`;
		}

		const gate = validateMcpSupplyChainGate(entry);
		if (!gate.ok) {
			return `供应链守门拦截：${gate.reason}`;
		}

		if (!this.connector) {
			return `MCP 服务器 "${entry.name}@${entry.version}" 已通过审查，但当前会话未挂载运行时连接器。`;
		}

		this.startedServers.add(entry.name);
		return this.connector.callTool(entry, toolName, args);
	}

	/** Check whether a server has been lazily started during this session. */
	isServerStarted(serverName: string): boolean {
		return this.startedServers.has(serverName);
	}

	private loadRevocations(): PersistedMcpRevocations {
		if (!existsSync(this.revocationsPath)) {
			return { version: 1, revoked: {} };
		}
		try {
			const parsed = JSON.parse(readFileSync(this.revocationsPath, "utf8")) as Partial<PersistedMcpRevocations>;
			return {
				version: 1,
				revoked: parsed.revoked && typeof parsed.revoked === "object" ? parsed.revoked : {},
			};
		} catch {
			return { version: 1, revoked: {} };
		}
	}

	private saveRevocations(state: PersistedMcpRevocations): void {
		mkdirSync(dirname(this.revocationsPath), { recursive: true });
		writeFileSync(this.revocationsPath, JSON.stringify(state, null, 2), "utf8");
	}
}

/** Register mcp_discover, mcp_call proxy tools, and /mcp permissions|revoke command onto pi's ExtensionAPI. */
export function attachMcpProxyTools(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	options: AttachMcpProxyOptions = {},
): LazyMcpProxy {
	const manifestPath = options.manifestPath ?? join(runtime.workspace.root, ".pi", "mcp-registry.json");
	const proxy = new LazyMcpProxy(manifestPath, options.connector, options.revocationsPath);

	pi.registerTool({
		name: "mcp_discover",
		label: "MCP Discover",
		description: "延迟发现已审查并锁定版本的 MCP 服务器与工具 schema（按需追加至轨迹末尾，避免会话启动时前缀膨胀）。",
		promptSnippet: "按需延迟发现已审查 MCP 服务器的工具 schema",
		parameters: McpDiscoverParams,
		async execute(_toolCallId, params) {
			const text = await proxy.discover(params.server, params.query);
			return { content: [{ type: "text", text }], details: { server: params.server } };
		},
	});

	pi.registerTool({
		name: "mcp_call",
		label: "MCP Call",
		description: "按需调用已通过人工审查、版本锁定且未撤销授权的 MCP 工具。",
		promptSnippet: "调用经 mcp_discover 发现的已审查 MCP 工具",
		parameters: McpCallParams,
		async execute(_toolCallId, params) {
			const text = await proxy.call(params.server, params.tool, params.arguments ?? {});
			const revoked = text.startsWith("权限撤销拦截");
			return {
				content: [{ type: "text", text }],
				details: { server: params.server, tool: params.tool, revoked },
			};
		},
	});

	pi.registerCommand("mcp", {
		description: "查看已授予的 MCP 权限或一键撤销授权：/mcp permissions | /mcp revoke <server> [原因]",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "permissions").toLowerCase();

			if (sub === "permissions") {
				const list = proxy.listPermissions();
				const text =
					list.length === 0
						? "当前未配置任何 MCP 服务器权限。"
						: list
								.map(
									(p) =>
										`- ${p.name}@${p.version} [${p.revoked ? "REVOKED" : p.reviewed ? "ACTIVE" : "UNREVIEWED"}] scopes=${p.scopes.join(",")}${p.revokedReason ? ` (${p.revokedReason})` : ""}`,
								)
								.join("\n");
				notifyOrLog(ctx, text, "info");
				return;
			}

			if (sub === "revoke") {
				const server = parts[1];
				if (!server) {
					notifyOrLog(ctx, "用法：/mcp revoke <server> [原因]", "warning");
					return;
				}
				const reason = parts.slice(2).join(" ").trim() || "用户执行 /mcp revoke 撤销授权";
				const result = proxy.revokeServer(server, reason);
				if (result.ok) {
					options.hitlStore?.record({
						sessionId: ctx.sessionManager.getSessionId(),
						runId: options.getActiveRunId?.(),
						kind: "mcp_revoke",
						tool: "mcp_call",
						targetScope: server,
						actionSummary: `撤销 MCP 服务器 ${server} 授权`,
						approved: false,
						reason,
						riskLevel: "high",
					});
				}
				notifyOrLog(ctx, result.message, result.ok ? "info" : "warning");
				return;
			}

			notifyOrLog(ctx, "未知子命令。可用：/mcp permissions | /mcp revoke <server> [原因]", "warning");
		},
	});

	return proxy;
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
