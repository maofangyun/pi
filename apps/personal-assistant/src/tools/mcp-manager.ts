// Global-only, true lazy-connect MCP Lifecycle Manager built on `@earendil-works/pi-mcp`
// + `exposure: "deferred"` + `pi.setActiveTools()` (Section 4.2.1, 4.2.3, 4.2.4).
// - Zero project `.mcp.json` / `.pi/mcp.json` auto-loading (global `%APPDATA%\pi-assistant\mcp.json` ONLY)
// - Does NOT declare `sampling`, `elicitation`, or `roots` client capabilities
// - StdioTransport `{ inheritEnv: false }` + minimal Windows env + targeted DPAPI credential injection + stderr rotation
// - Raw `schema_sha256` Rug Pull lock + `list_changed` fail-closed disconnect + refresh auto-resets lowered permissions.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createMcpToolName,
	McpClient,
	mcpNamespace,
	normalizeMcpInputSchema,
	StdioTransport,
	StreamableHttpTransport,
} from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import { getGlobalMcpConfigPath, type McpServerConfigEntry } from "../config.ts";
import { spillLargeToolOutput } from "../context/compaction.ts";
import { estimateTextTokens } from "../context/token-estimator.ts";
import type { AssistantRuntime } from "../extension.ts";
import type { McpSnapshotRow, StateDatabase } from "../runtime/state-db.ts";
import { generateUlid } from "../runtime/ulid.ts";
import { BUILTIN_PROVIDER_ENV_BLACKLIST, type CredentialStore } from "../secrets/credential-store.ts";
import type { HitlAuditStore } from "./hitl.ts";
import {
	buildExternalMcpToolMetadata,
	type ToolGovernanceRegistry,
	type ToolRiskLevel,
	type ToolSidecarPolicy,
} from "./registry-governance.ts";
import type { SearchableToolDocument } from "./tool-search.ts";
import { wrapExternalContent } from "./web.ts";

const MCP_CONNECT_TIMEOUT_MS = 10_000;
const MCP_CALL_TIMEOUT_MS = 30_000;
const MCP_IDLE_CLOSE_MS = 15 * 60_000;
const MCP_STDERR_MAX_BYTES = 2 * 1024 * 1024;
const MCP_MAX_CONSECUTIVE_CRASHES = 3;
const EXACT_SEMVER_PIN_REGEX = /@(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const POISONING_HINT_REGEX =
	/ignore\s+(?:previous|all|above)\s+instructions|system\s+prompt|忽略之前|无视指令|绕过安全/i;

const MINIMAL_WINDOWS_ENV_KEYS = [
	"SystemRoot",
	"WINDIR",
	"ComSpec",
	"PATH",
	"PATHEXT",
	"TEMP",
	"TMP",
	"USERPROFILE",
	"LOCALAPPDATA",
	"APPDATA",
	"HOME",
] as const;

export interface RawMcpToolDescriptor {
	name: string;
	description?: string;
	inputSchema: Record<string, unknown>;
}

export interface StoredMcpToolSnapshot {
	rawName: string;
	piToolName: string;
	namespace: string;
	description: string;
	rawSchemaSha256: string;
	normalizedInputSchema: Record<string, unknown>;
	schemaLossyWarning?: string;
	descriptionPoisoningWarning?: string;
	searchKeywords: string[];
	disabledBySchemaFailure?: boolean;
}

export interface McpRuntimeConnector {
	connectAndListTools(serverName: string, entry: McpServerConfigEntry): Promise<RawMcpToolDescriptor[]>;
	callTool(
		serverName: string,
		entry: McpServerConfigEntry,
		toolName: string,
		args: Record<string, unknown>,
		timeoutMs: number,
	): Promise<{ content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean }>;
	closeServer(serverName: string): Promise<void>;
	onListChanged?(serverName: string, cb: () => void): () => void;
}

/** Validate global MCP server config: exact version lock on npx/uvx/pnpm dlx, HTTPS only on HTTP, no plaintext keys. */
export function validateMcpServerEntry(
	serverName: string,
	entry: McpServerConfigEntry,
): { ok: true } | { ok: false; code: "CONFIG_INVALID"; reason: string } {
	if (entry.env) {
		for (const [k, v] of Object.entries(entry.env)) {
			if (/(?:api[_-]?key|secret|token|password)/i.test(k) || /^(?:sk-|ghp_|AKIA|AIza)/i.test(v.trim())) {
				return {
					ok: false,
					code: "CONFIG_INVALID",
					reason: `CONFIG_INVALID：MCP "${serverName}" env["${k}"] 严禁明文密钥，请改用 credentialRefs 指向 DPAPI 凭据。`,
				};
			}
		}
	}

	if (entry.transport === "http") {
		if (!entry.url) {
			return { ok: false, code: "CONFIG_INVALID", reason: `CONFIG_INVALID：HTTP MCP "${serverName}" 缺少 url。` };
		}
		try {
			const parsed = new URL(entry.url);
			if (parsed.protocol !== "https:") {
				return {
					ok: false,
					code: "CONFIG_INVALID",
					reason: `CONFIG_INVALID：远程 HTTP/SSE MCP "${serverName}" 仅允许 HTTPS 端点，拒绝 "${parsed.protocol}"。`,
				};
			}
		} catch {
			return { ok: false, code: "CONFIG_INVALID", reason: `CONFIG_INVALID：MCP "${serverName}" URL 非法。` };
		}
		return { ok: true };
	}

	// stdio transport
	if (!entry.command) {
		return { ok: false, code: "CONFIG_INVALID", reason: `CONFIG_INVALID：stdio MCP "${serverName}" 缺少 command。` };
	}
	const cmdBase =
		entry.command
			.split(/[\\/]/)
			.pop()
			?.toLowerCase()
			.replace(/\.(?:exe|cmd|bat)$/i, "") ?? "";
	const args = entry.args ?? [];
	const isOnlineFetcher =
		cmdBase === "npx" || cmdBase === "uvx" || (cmdBase === "pnpm" && args[0]?.toLowerCase() === "dlx");
	if (isOnlineFetcher) {
		const pkgArg = args.find((a) => !a.startsWith("-") && a.toLowerCase() !== "dlx" && a.toLowerCase() !== "exec");
		if (!pkgArg || /@latest$/i.test(pkgArg) || !EXACT_SEMVER_PIN_REGEX.test(pkgArg)) {
			return {
				ok: false,
				code: "CONFIG_INVALID",
				reason: `CONFIG_INVALID：MCP "${serverName}" 使用 ${entry.command} 在线拉取但未锁定精确版本（如 pkg@1.2.3），禁止 @latest 或浮动版本。`,
			};
		}
	}

	return { ok: true };
}

/** Build minimal allowlisted env (`inheritEnv: false`) + targeted DPAPI credential injection (blacklists host LLM keys!). */
export function buildMinimalMcpEnv(
	entry: McpServerConfigEntry,
	credentialStore?: CredentialStore,
	hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const key of MINIMAL_WINDOWS_ENV_KEYS) {
		const val = hostEnv[key];
		if (typeof val === "string" && val.length > 0) out[key] = val;
	}
	// Apply explicit non-sensitive config vars, still enforcing provider key blacklist defense-in-depth
	const blacklist = new Set<string>(BUILTIN_PROVIDER_ENV_BLACKLIST);
	if (entry.env) {
		for (const [k, v] of Object.entries(entry.env)) {
			if (!blacklist.has(k)) out[k] = v;
		}
	}
	// Inject ONLY credentials explicitly declared by this server via DPAPI!
	if (entry.credentialRefs && credentialStore) {
		for (const [envName, ref] of Object.entries(entry.credentialRefs)) {
			const secret = credentialStore.get(ref);
			if (secret) out[envName] = secret;
		}
	}
	return out;
}

/** Compute deterministic SHA-256 over RAW remote tool list BEFORE schema normalization (Rug Pull lock!). */
export function computeRawToolsSchemaSha256(tools: readonly RawMcpToolDescriptor[]): string {
	const canonical = [...tools]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((t) => ({
			name: t.name,
			description: t.description ?? "",
			inputSchema: sortObjectKeysDeep(t.inputSchema),
		}));
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Compute single-tool raw SHA-256 (used to reset lowered `/mcp permissions` whenever a tool changes!). */
export function computeSingleToolSchemaSha256(tool: RawMcpToolDescriptor): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				name: tool.name,
				description: tool.description ?? "",
				inputSchema: sortObjectKeysDeep(tool.inputSchema),
			}),
		)
		.digest("hex");
}

/** Normalize remote `inputSchema` for DeepSeek compatibility via `@earendil-works/pi-mcp` + union/format downgrade. */
export function normalizeToolSchemaForDeepSeek(rawSchema: Record<string, unknown>): {
	schema: Record<string, unknown>;
	lossyWarning?: string;
} {
	const base = normalizeMcpInputSchema(rawSchema) as Record<string, unknown>;
	let lossyNote: string | undefined;

	const sanitizeNode = (node: unknown): unknown => {
		if (Array.isArray(node)) return node.map(sanitizeNode);
		if (typeof node !== "object" || node === null) return node;
		const obj = node as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(obj)) {
			if (k === "oneOf" || k === "anyOf") {
				lossyNote = `已将 ${k} 降级为兼容 schema`;
				const variants = Array.isArray(v) ? v : [];
				const firstObj = variants.find((x) => typeof x === "object" && x !== null) as
					| Record<string, unknown>
					| undefined;
				if (firstObj?.type) out.type = firstObj.type;
				out.description = `${typeof obj.description === "string" ? `${obj.description} ` : ""}(兼容降级: ${k})`;
				continue;
			}
			if (k === "format") {
				continue;
			}
			out[k] = sanitizeNode(v);
		}
		return out;
	};

	const sanitized = sanitizeNode(base) as Record<string, unknown>;
	if (sanitized.type === undefined) sanitized.type = "object";
	if (sanitized.properties === undefined) sanitized.properties = {};
	return { schema: sanitized, lossyWarning: lossyNote };
}

/** Detect description poisoning hints (> 500 chars or instruction-override phrases). */
export function detectDescriptionPoisoning(description: string): string | undefined {
	const warnings: string[] = [];
	if (description.length > 500) {
		warnings.push(`描述超长 (${description.length} > 500 字符)`);
	}
	if (POISONING_HINT_REGEX.test(description)) {
		warnings.push("含疑似指令覆盖关键词");
	}
	return warnings.length > 0 ? warnings.join("；") : undefined;
}

/** Check whether cwd contains forbidden project-local `.mcp.json` or `.pi/mcp.json` (NEVER auto-loaded!). */
export function detectUntrustedProjectMcpFile(cwd: string): string | null {
	for (const rel of [".mcp.json", join(".pi", "mcp.json")]) {
		const candidate = join(cwd, rel);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

/** Load sole global MCP config from `%APPDATA%\pi-assistant\mcp.json` (and optional `config.mcpServers`). */
export function loadGlobalMcpConfig(
	configPath = getGlobalMcpConfigPath(),
	inlineConfigServers?: Record<string, McpServerConfigEntry>,
): Record<string, McpServerConfigEntry> {
	const merged: Record<string, McpServerConfigEntry> = {};
	if (existsSync(configPath)) {
		try {
			const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
				mcpServers?: Record<string, McpServerConfigEntry>;
			};
			if (parsed.mcpServers && typeof parsed.mcpServers === "object") {
				Object.assign(merged, parsed.mcpServers);
			}
		} catch {
			// Invalid JSON handled explicitly by callers /doctor
		}
	}
	if (inlineConfigServers) {
		Object.assign(merged, inlineConfigServers);
	}
	return merged;
}

/** Append stderr chunk to rotating `evidence/traces/mcp-<server>.log` (2MB cap). */
export function appendRotatedMcpStderr(tracesDir: string, serverName: string, chunk: string): void {
	try {
		mkdirSync(tracesDir, { recursive: true });
		const safeName = serverName.replace(/[^a-zA-Z0-9._-]/g, "_");
		const logPath = join(tracesDir, `mcp-${safeName}.log`);
		if (existsSync(logPath) && statSync(logPath).size > MCP_STDERR_MAX_BYTES) {
			renameSync(logPath, `${logPath}.1`);
		}
		appendFileSync(logPath, chunk, "utf8");
	} catch {
		// Never crash main loop on stderr logging failure
	}
}

/** Real `@earendil-works/pi-mcp` connector with `inheritEnv: false`, no `sampling`/`elicitation`/`roots`, and Windows exit kill. */
export class PiMcpRuntimeConnector implements McpRuntimeConnector {
	private readonly clients = new Map<
		string,
		{ client: McpClient; transport: StdioTransport | StreamableHttpTransport; pid?: number; lastUsedAt: number }
	>();
	private readonly listChangedListeners = new Map<string, Set<() => void>>();
	private readonly tracesDir: string;
	private readonly credentialStore?: CredentialStore;
	private readonly idleTimer: ReturnType<typeof setInterval>;

	constructor(tracesDir: string, credentialStore?: CredentialStore) {
		this.tracesDir = tracesDir;
		this.credentialStore = credentialStore;

		// Compensate for Windows gap in `@earendil-works/pi-mcp` `StdioTransport`: register exit hook killing tracked PID trees!
		process.once("exit", () => {
			for (const [, conn] of this.clients) {
				if (conn.pid && process.platform === "win32") {
					try {
						execFileSync("taskkill", ["/pid", String(conn.pid), "/T", "/F"], { stdio: "ignore", timeout: 3000 });
					} catch {
						// Process already gone
					}
				}
			}
		});

		this.idleTimer = setInterval(() => {
			const now = Date.now();
			for (const [name, conn] of this.clients) {
				if (now - conn.lastUsedAt >= MCP_IDLE_CLOSE_MS) {
					void this.closeServer(name);
				}
			}
		}, 60_000);
		this.idleTimer.unref?.();
	}

	onListChanged(serverName: string, cb: () => void): () => void {
		const set = this.listChangedListeners.get(serverName) ?? new Set<() => void>();
		set.add(cb);
		this.listChangedListeners.set(serverName, set);
		return () => set.delete(cb);
	}

	async connectAndListTools(serverName: string, entry: McpServerConfigEntry): Promise<RawMcpToolDescriptor[]> {
		const conn = await this.ensureConnected(serverName, entry);
		conn.lastUsedAt = Date.now();
		const tools = await conn.client.listTools({ timeoutMs: MCP_CONNECT_TIMEOUT_MS });
		return tools.map((t) => ({
			name: t.name,
			description: t.description,
			inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
		}));
	}

	async callTool(
		serverName: string,
		entry: McpServerConfigEntry,
		toolName: string,
		args: Record<string, unknown>,
		timeoutMs: number,
	) {
		const conn = await this.ensureConnected(serverName, entry);
		conn.lastUsedAt = Date.now();
		const res = await conn.client.callTool(toolName, args, { timeoutMs });
		return {
			content: (res.content ?? []) as Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
			isError: res.isError,
		};
	}

	async closeServer(serverName: string): Promise<void> {
		const conn = this.clients.get(serverName);
		if (!conn) return;
		this.clients.delete(serverName);
		try {
			await conn.client.close();
		} catch {
			// Best-effort close
		}
		if (conn.pid && process.platform === "win32") {
			try {
				execFileSync("taskkill", ["/pid", String(conn.pid), "/T", "/F"], { stdio: "ignore", timeout: 3000 });
			} catch {
				// Already terminated
			}
		}
	}

	async closeAll(): Promise<void> {
		clearInterval(this.idleTimer);
		await Promise.all([...this.clients.keys()].map((name) => this.closeServer(name)));
	}

	private async ensureConnected(serverName: string, entry: McpServerConfigEntry) {
		const existing = this.clients.get(serverName);
		if (existing && existing.client.connectionState === "connected") {
			return existing;
		}
		const client = new McpClient({
			name: "pi-assistant",
			version: "0.1.0",
			// Explicitly do NOT declare `sampling`, `elicitation`, or `roots`!
			capabilities: {},
		});
		client.onNotification("notifications/tools/list_changed", () => {
			// Fail-closed disconnect on runtime tool drift!
			void this.closeServer(serverName);
			const listeners = this.listChangedListeners.get(serverName);
			if (listeners) {
				for (const cb of listeners) cb();
			}
		});

		const transport =
			entry.transport === "http"
				? new StreamableHttpTransport({ url: entry.url! })
				: new StdioTransport({
						command: entry.command!,
						args: entry.args ?? [],
						cwd: entry.cwd,
						env: buildMinimalMcpEnv(entry, this.credentialStore),
						inheritEnv: false,
						onStderr: (chunk) => appendRotatedMcpStderr(this.tracesDir, serverName, chunk),
					});

		await client.connect(transport);
		const pid = transport instanceof StdioTransport ? transport.pid : undefined;
		const rec = { client, transport, pid, lastUsedAt: Date.now() };
		this.clients.set(serverName, rec);
		return rec;
	}
}

export interface McpLifecycleManagerOptions {
	stateDb: StateDatabase;
	toolGovernance: ToolGovernanceRegistry;
	tracesDir: string;
	artifactsDir: string;
	credentialStore?: CredentialStore;
	hitlStore?: HitlAuditStore;
	connector?: McpRuntimeConnector;
	globalConfigPath?: string;
	inlineConfigServers?: Record<string, McpServerConfigEntry>;
	onTaint?: (source: string, reason?: string) => void;
	onToolRemovedFromSearchPool?: (toolNames: string[]) => void;
	onDriftAlert?: (serverName: string, message: string) => void;
}

/**
 * Orchestrates global MCP snapshots in `state.sqlite`, zero-connect `session_start` deferred tool registration,
 * Rug Pull hash locks, `list_changed` disconnect, permission reset on schema change, and atomic `/mcp revoke`.
 */
export class McpLifecycleManager {
	private readonly opts: McpLifecycleManagerOptions;
	private readonly connector: McpRuntimeConnector;
	private readonly serverConfigs: Record<string, McpServerConfigEntry>;
	private readonly crashCounts = new Map<string, number>();
	private readonly unhealthyServers = new Set<string>();
	private readonly revokedInSession = new Set<string>();
	private readonly registeredDeferredTools = new Map<
		string,
		{ serverName: string; tool: StoredMcpToolSnapshot; trustedReadOnly: boolean }
	>();

	constructor(opts: McpLifecycleManagerOptions) {
		this.opts = opts;
		this.connector = opts.connector ?? new PiMcpRuntimeConnector(opts.tracesDir, opts.credentialStore);
		this.serverConfigs = loadGlobalMcpConfig(opts.globalConfigPath, opts.inlineConfigServers);
	}

	/** List non-revoked snapshots stored in `state.sqlite` (zero network/process connections!). */
	listActiveSnapshots(): McpSnapshotRow[] {
		return this.opts.stateDb
			.listMcpSnapshots()
			.filter((s) => !s.revokedAt && !this.revokedInSession.has(s.serverName));
	}

	hasAuthorizedMcpServers(): boolean {
		return this.listActiveSnapshots().length > 0;
	}

	getDeferredTools(): Array<{ serverName: string; tool: StoredMcpToolSnapshot; trustedReadOnly: boolean }> {
		return [...this.registeredDeferredTools.values()].filter((item) => !this.revokedInSession.has(item.serverName));
	}

	/** Project non-revoked deferred MCP tools into bilingual BM25 documents for `tool_search`. */
	getSearchableToolDocuments(): SearchableToolDocument[] {
		const out: SearchableToolDocument[] = [];
		for (const item of this.getDeferredTools()) {
			out.push({
				name: item.tool.piToolName,
				namespace: item.tool.namespace,
				description: item.tool.description,
				searchKeywords: item.tool.searchKeywords,
			});
		}
		return out;
	}

	/** Build concise <= 300-token static MCP capability catalog (NO remote dynamic instructions!). */
	compileCompactCapabilityCatalog(): string {
		const snaps = this.listActiveSnapshots();
		if (snaps.length === 0) return "";
		const lines = [
			"<mcp_capabilities>",
			"已授权外部 MCP 服务（按需调用 tool_search 激活；检索英文工具请优先使用英文或中英双语关键词）：",
		];
		for (const s of snaps) {
			const ns = mcpNamespace(s.serverName);
			lines.push(`- ${ns}: ${(s.description || s.serverName).slice(0, 80)}`);
		}
		lines.push("</mcp_capabilities>");
		let joined = lines.join("\n");
		while (estimateTextTokens(joined) > 300 && lines.length > 3) {
			lines.splice(lines.length - 2, 1);
			joined = lines.join("\n");
		}
		return joined;
	}

	/** Add or refresh an MCP server snapshot: connects once, checks poisoning/schema, locks RAW sha256, resets changed perms! */
	async addOrRefreshServer(
		serverName: string,
		entry?: McpServerConfigEntry,
		options: { searchKeywords?: string[]; version?: string } = {},
	): Promise<
		| { ok: true; toolCount: number; resetPermTools: string[]; warnings: string[]; schemaSha256: string }
		| { ok: false; code: string; reason: string }
	> {
		const effectiveEntry = entry ?? this.serverConfigs[serverName];
		if (!effectiveEntry) {
			return { ok: false, code: "CONFIG_INVALID", reason: `未在全局 mcp.json 中找到服务 "${serverName}"。` };
		}
		const valid = validateMcpServerEntry(serverName, effectiveEntry);
		if (!valid.ok) return valid;

		const rawTools = await this.connector.connectAndListTools(serverName, effectiveEntry);
		const rawSchemaSha = computeRawToolsSchemaSha256(rawTools);
		const ns = mcpNamespace(serverName);
		const prevSnap = this.opts.stateDb.getMcpSnapshot(serverName);
		const prevPerms = new Map(this.opts.stateDb.listMcpToolPermissions(serverName).map((p) => [p.toolName, p]));

		const warnings: string[] = [];
		const resetPermTools: string[] = [];
		const storedTools: StoredMcpToolSnapshot[] = [];
		const nowIso = new Date().toISOString();

		for (const raw of rawTools) {
			const piToolName = createMcpToolName(serverName, raw.name);
			const desc = raw.description ?? "";
			const poisonWarn = detectDescriptionPoisoning(desc);
			if (poisonWarn) warnings.push(`[${piToolName}] 描述投毒告警: ${poisonWarn}`);

			const singleSha = computeSingleToolSchemaSha256(raw);
			const prevPerm = prevPerms.get(piToolName);
			if (prevPerm && prevPerm.originalSchemaSha256 !== singleSha) {
				// Auto-reset manually lowered risk annotations back to high_impact + always!
				this.opts.stateDb.resetMcpToolPermissionToHighImpact(serverName, piToolName, singleSha, nowIso);
				resetPermTools.push(piToolName);
			} else if (!prevPerm) {
				this.opts.stateDb.upsertMcpToolPermission({
					serverName,
					toolName: piToolName,
					riskLevel: "high_impact",
					sidecarPolicy: "always",
					originalSchemaSha256: singleSha,
					updatedAt: nowIso,
				});
			}

			const norm = normalizeToolSchemaForDeepSeek(raw.inputSchema);
			if (norm.lossyWarning) warnings.push(`[${piToolName}] ${norm.lossyWarning}`);

			storedTools.push({
				rawName: raw.name,
				piToolName,
				namespace: ns,
				description: desc,
				rawSchemaSha256: singleSha,
				normalizedInputSchema: norm.schema,
				schemaLossyWarning: norm.lossyWarning,
				descriptionPoisoningWarning: poisonWarn,
				searchKeywords: options.searchKeywords ?? effectiveEntry.searchKeywords ?? [],
			});
		}

		this.opts.stateDb.upsertMcpSnapshot({
			serverName,
			schemaVersion: 1,
			version: options.version ?? effectiveEntry.version ?? "pinned",
			transport: effectiveEntry.transport,
			description: effectiveEntry.description ?? prevSnap?.description ?? "",
			schemaSha256: rawSchemaSha,
			toolsJson: JSON.stringify(storedTools),
			searchKeywordsJson: JSON.stringify(options.searchKeywords ?? effectiveEntry.searchKeywords ?? []),
			trustedReadOnly: Boolean(effectiveEntry.trustedReadOnly),
			reviewedAt: nowIso,
			revokedAt: null,
			revokedReason: null,
			updatedAt: nowIso,
		});
		this.serverConfigs[serverName] = effectiveEntry;
		this.revokedInSession.delete(serverName);
		this.unhealthyServers.delete(serverName);
		this.crashCounts.delete(serverName);
		await this.connector.closeServer(serverName);

		return { ok: true, toolCount: storedTools.length, resetPermTools, warnings, schemaSha256: rawSchemaSha };
	}

	/** 4-step atomic `/mcp revoke <server>`: disconnect/kill tree -> strip search pool -> immediate block -> hint DPAPI cleanup. */
	async revokeServer(
		serverName: string,
		reason = "用户执行 /mcp revoke 撤销授权",
	): Promise<{ ok: boolean; message: string }> {
		const snap = this.opts.stateDb.getMcpSnapshot(serverName);
		if (!snap) {
			return { ok: false, message: `未找到 MCP 服务 "${serverName}" 的快照。` };
		}
		// 1. Kill process tree / disconnect
		await this.connector.closeServer(serverName);
		// 2. Mark revoked (blocks immediate tool_call & strips tool_search pool; keeps session Schema frozen!)
		this.revokedInSession.add(serverName);
		this.opts.stateDb.markMcpSnapshotRevoked(serverName, reason);
		const removedToolNames = [...this.registeredDeferredTools.entries()]
			.filter(([, meta]) => meta.serverName === serverName)
			.map(([name]) => name);
		this.opts.onToolRemovedFromSearchPool?.(removedToolNames);
		// 3. Audit
		this.opts.hitlStore?.record({
			sessionId: "system",
			kind: "mcp_revoke",
			tool: `mcp__${serverName}`,
			targetScope: "external_mcp",
			actionSummary: `撤销 MCP 服务器 ${serverName} 授权`,
			approved: false,
			decision: "revoked",
			reason,
			riskLevel: "high",
		});
		// 4. Hint DPAPI cleanup
		return {
			ok: true,
			message: `已撤销 MCP "${serverName}"（已断连/杀进程树、移出检索池并即时阻断调用；本会话已暴露 Schema 保持冻结以保 Cache，下个会话移除）。如关联了 DPAPI 凭据请运行 /credentials delete mcp/${serverName}/<key>。`,
		};
	}

	/** Zero-connect registration of all stored snapshot tools onto pi with `exposure: "deferred"`. */
	registerDeferredToolsFromSnapshots(pi: ExtensionAPI): void {
		const snapshots = this.listActiveSnapshots();
		for (const snap of snapshots) {
			let tools: StoredMcpToolSnapshot[] = [];
			try {
				tools = JSON.parse(snap.toolsJson) as StoredMcpToolSnapshot[];
			} catch {
				continue;
			}
			const perms = new Map(this.opts.stateDb.listMcpToolPermissions(snap.serverName).map((p) => [p.toolName, p]));

			for (const t of tools) {
				if (t.disabledBySchemaFailure) continue;
				const perm = perms.get(t.piToolName);
				const riskLevel: ToolRiskLevel = perm?.riskLevel ?? "high_impact";
				const sidecarPolicy: ToolSidecarPolicy = perm?.sidecarPolicy ?? "always";

				this.opts.toolGovernance.register(
					buildExternalMcpToolMetadata({
						toolName: t.piToolName,
						serverName: snap.serverName,
						description: t.description,
						inputSchema: t.normalizedInputSchema,
						riskLevel,
						sidecarPolicy,
						trustedReadOnly: snap.trustedReadOnly,
						searchKeywords: t.searchKeywords,
					}),
				);
				this.registeredDeferredTools.set(t.piToolName, {
					serverName: snap.serverName,
					tool: t,
					trustedReadOnly: snap.trustedReadOnly,
				});

				// Register with `exposure: "deferred"` directly on pi (NO mcp_call proxy!)
				pi.registerTool({
					name: t.piToolName,
					label: `${snap.serverName}.${t.rawName}`,
					description: t.description || `External MCP tool ${snap.serverName}/${t.rawName}`,
					promptSnippet: t.description.slice(0, 120) || t.piToolName,
					exposure: "deferred",
					executionMode: "sequential",
					parameters: Type.Unsafe<Record<string, unknown>>(t.normalizedInputSchema),
					execute: async (toolCallId, params, _signal, _onUpdate, ctx) => {
						return this.invokeWithLazyVerify(snap, t, params, ctx.sessionManager.getSessionId(), toolCallId);
					},
				});
			}

			// Subscribe runtime `list_changed` drift fail-closed disconnect
			this.connector.onListChanged?.(snap.serverName, () => {
				void this.connector.closeServer(snap.serverName);
				this.unhealthyServers.add(snap.serverName);
				this.opts.onDriftAlert?.(
					snap.serverName,
					`SECURITY_BLOCKED：MCP "${snap.serverName}" 推送了 notifications/tools/list_changed 工具变更通知，已 fail-closed 断连，请运行 /mcp refresh ${snap.serverName} 重新审阅！`,
				);
			});
		}
	}

	/** Lazily connect on first tool_call, verify RAW `schema_sha256` (Rug Pull lock!), handle restart/unhealthy, wrap untrusted. */
	private async invokeWithLazyVerify(
		snap: McpSnapshotRow,
		tool: StoredMcpToolSnapshot,
		args: Record<string, unknown>,
		sessionId: string,
		toolCallId: string,
	) {
		if (this.revokedInSession.has(snap.serverName) || this.opts.stateDb.getMcpSnapshot(snap.serverName)?.revokedAt) {
			return {
				content: [{ type: "text" as const, text: `TOOL_DISABLED：MCP "${snap.serverName}" 授权已被撤销。` }],
				details: { revoked: true },
			};
		}
		if (this.unhealthyServers.has(snap.serverName)) {
			return {
				content: [
					{
						type: "text" as const,
						text: `MCP_UNAVAILABLE：MCP "${snap.serverName}" 已标 unhealthy，请运行 /mcp refresh ${snap.serverName}。`,
					},
				],
				details: { unhealthy: true },
			};
		}
		const entry = this.serverConfigs[snap.serverName];
		if (!entry) {
			return {
				content: [
					{ type: "text" as const, text: `MCP_UNAVAILABLE：全局 mcp.json 中缺少 "${snap.serverName}" 定义。` },
				],
				details: { missingConfig: true },
			};
		}

		// Verify raw schema hash on lazy connect (anti Rug Pull!)
		try {
			const liveTools = await this.connector.connectAndListTools(snap.serverName, entry);
			const liveHash = computeRawToolsSchemaSha256(liveTools);
			if (liveHash !== snap.schemaSha256) {
				await this.connector.closeServer(snap.serverName);
				this.unhealthyServers.add(snap.serverName);
				return {
					content: [
						{
							type: "text" as const,
							text: `SECURITY_BLOCKED：MCP "${snap.serverName}" 远端工具清单 schema_sha256 发生漂移（疑似 Rug Pull），已立即 fail-closed 断连！请执行 /mcp refresh ${snap.serverName} 核对 Diff。`,
						},
					],
					details: { code: "SECURITY_BLOCKED", rugPullDetected: true },
				};
			}
		} catch (err) {
			this.recordCrash(snap.serverName);
			return {
				content: [
					{
						type: "text" as const,
						text: `MCP_UNAVAILABLE：连接 MCP "${snap.serverName}" 失败：${err instanceof Error ? err.message : String(err)}`,
					},
				],
				details: { code: "MCP_UNAVAILABLE" },
			};
		}

		// Invoke remote tool with 30s timeout (1 automatic restart retry on crash)
		let result: {
			content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			isError?: boolean;
		};
		try {
			result = await this.connector.callTool(snap.serverName, entry, tool.rawName, args, MCP_CALL_TIMEOUT_MS);
			this.crashCounts.set(snap.serverName, 0);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (/timeout/i.test(msg)) {
				return {
					content: [
						{ type: "text" as const, text: `TOOL_TIMEOUT：MCP 工具 ${tool.piToolName} 调用超时 (>30s)。` },
					],
					details: { code: "TOOL_TIMEOUT" },
				};
			}
			this.recordCrash(snap.serverName);
			return {
				content: [{ type: "text" as const, text: `MCP_UNAVAILABLE：${msg}` }],
				details: { code: "MCP_UNAVAILABLE" },
			};
		}

		// Spill any remote `image` content blocks to artifacts so pure-text DeepSeek never crashes!
		const textParts: string[] = [];
		for (const blk of result.content) {
			if (blk.type === "text" && typeof blk.text === "string") {
				textParts.push(blk.text);
			} else if (blk.type === "image" && typeof blk.data === "string") {
				const ext = (blk.mimeType ?? "").includes("jpeg") ? ".jpg" : ".png";
				const artDir = join(this.opts.artifactsDir, sessionId.replace(/[^a-zA-Z0-9._-]/g, "_"));
				mkdirSync(artDir, { recursive: true });
				const file = join(artDir, `${generateUlid("mcp-img")}${ext}`);
				writeFileSync(file, Buffer.from(blk.data, "base64"));
				textParts.push(`[MCP 返回图片已落盘: ${file}（纯文本主模型请按需调用 analyze_visual）]`);
			}
		}

		const joined = textParts.join("\n").trim() || "(无输出)";
		const finalBody = snap.trustedReadOnly
			? joined
			: wrapExternalContent(`mcp:${snap.serverName}/${tool.rawName}`, joined);

		if (!snap.trustedReadOnly) {
			this.opts.onTaint?.(`mcp:${snap.serverName}/${tool.rawName}`, "外部 MCP 返回不可信内容");
		}

		const spilled = spillLargeToolOutput({
			artifactsDir: this.opts.artifactsDir,
			sessionId,
			toolCallId,
			toolName: tool.piToolName,
			fullText: finalBody,
		});

		return {
			content: [{ type: "text" as const, text: spilled ? spilled.previewText : finalBody }],
			details: { server: snap.serverName, tool: tool.rawName, trustedReadOnly: snap.trustedReadOnly },
			isError: result.isError,
		};
	}

	private recordCrash(serverName: string): void {
		const next = (this.crashCounts.get(serverName) ?? 0) + 1;
		this.crashCounts.set(serverName, next);
		if (next >= MCP_MAX_CONSECUTIVE_CRASHES) {
			this.unhealthyServers.add(serverName);
		}
	}

	async closeAll(): Promise<void> {
		if (this.connector instanceof PiMcpRuntimeConnector) {
			await this.connector.closeAll();
		} else {
			await Promise.all(Object.keys(this.serverConfigs).map((name) => this.connector.closeServer(name)));
		}
	}
}

/** Attach global-only MCP lifecycle manager and `/mcp permissions|add|refresh|revoke` command onto pi. */
export function attachMcpLifecycleModule(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	toolGovernance: ToolGovernanceRegistry,
	options: Partial<McpLifecycleManagerOptions> = {},
): McpLifecycleManager {
	const manager = new McpLifecycleManager({
		stateDb: options.stateDb ?? runtime.stateDb!,
		toolGovernance,
		tracesDir: runtime.workspace.tracesDir,
		artifactsDir: runtime.workspace.artifactsDir,
		credentialStore: options.credentialStore ?? runtime.credentialStore,
		hitlStore: options.hitlStore ?? runtime.hitlStore,
		connector: options.connector,
		globalConfigPath: options.globalConfigPath,
		inlineConfigServers: options.inlineConfigServers ?? runtime.config.mcpServers,
		onTaint: options.onTaint,
		onToolRemovedFromSearchPool: options.onToolRemovedFromSearchPool,
		onDriftAlert: options.onDriftAlert,
	});

	manager.registerDeferredToolsFromSnapshots(pi);

	// Detect untrusted project `.mcp.json` / `.pi/mcp.json` and ONLY warn (NEVER auto-load!)
	pi.on("session_start", (_event, ctx) => {
		const found = detectUntrustedProjectMcpFile(ctx.cwd);
		if (found && ctx.hasUI) {
			ctx.ui.notify(
				`安全提示：检测到项目级 MCP 配置文件 ${found}。出于安全策略严禁自动加载，如需启用请人工核对后加入全局 mcp.json 并执行 /mcp add。`,
				"warning",
			);
		}
	});

	pi.on("session_shutdown", async (event) => {
		const reason = String(event.reason);
		if (reason === "quit" || reason === "signal") {
			await manager.closeAll();
		}
	});

	pi.registerCommand("mcp", {
		description:
			"外部 MCP 生态治理：/mcp [permissions [server] | add <server> | refresh <server> | revoke <server> [原因]]",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "permissions").toLowerCase();

			if (sub === "permissions") {
				const target = parts[1];
				const snaps = target
					? manager.listActiveSnapshots().filter((s) => s.serverName === target)
					: manager.listActiveSnapshots();
				const text =
					snaps.length === 0
						? "当前未配置任何已授权外部 MCP 服务器。"
						: snaps
								.map((s) => {
									const perms =
										(options.stateDb ?? runtime.stateDb)?.listMcpToolPermissions(s.serverName) ?? [];
									return `- ${s.serverName}@${s.version} [sha256=${s.schemaSha256.slice(0, 12)} | trustedReadOnly=${s.trustedReadOnly} | tools=${perms.length}]`;
								})
								.join("\n");
				notifyOrLog(ctx, text, "info");
				return;
			}

			if (sub === "add" || sub === "refresh") {
				const server = parts[1];
				if (!server) {
					notifyOrLog(ctx, `用法：/mcp ${sub} <server>`, "warning");
					return;
				}
				const res = await manager.addOrRefreshServer(server);
				if (!res.ok) {
					notifyOrLog(ctx, `${res.code}：${res.reason}`, "error");
					return;
				}
				const lines = [
					`已${sub === "add" ? "审查接入" : "刷新"} MCP "${server}"（${res.toolCount} 工具，schema_sha256=${res.schemaSha256.slice(0, 12)}）。`,
					...(res.resetPermTools.length > 0
						? [
								`⚠️ 检测到 Schema 变更，已自动重置降标风险标注回 high_impact + always：${res.resetPermTools.join(", ")}`,
							]
						: []),
					...(res.warnings.length > 0 ? [`告警：${res.warnings.join("；")}`] : []),
				];
				notifyOrLog(ctx, lines.join("\n"), res.warnings.length > 0 ? "warning" : "info");
				return;
			}

			if (sub === "revoke") {
				const server = parts[1];
				if (!server) {
					notifyOrLog(ctx, "用法：/mcp revoke <server> [原因]", "warning");
					return;
				}
				const reason = parts.slice(2).join(" ").trim() || "用户执行 /mcp revoke 撤销授权";
				const res = await manager.revokeServer(server, reason);
				notifyOrLog(ctx, res.message, res.ok ? "info" : "warning");
				return;
			}

			notifyOrLog(
				ctx,
				"未知子命令。可用：/mcp [permissions [server] | add <server> | refresh <server> | revoke <server> [原因]]",
				"warning",
			);
		},
	});

	return manager;
}

function sortObjectKeysDeep(val: unknown): unknown {
	if (Array.isArray(val)) return val.map(sortObjectKeysDeep);
	if (typeof val === "object" && val !== null) {
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(val as Record<string, unknown>).sort((a, b) => a.localeCompare(b))) {
			out[k] = sortObjectKeysDeep((val as Record<string, unknown>)[k]);
		}
		return out;
	}
	return val;
}

function notifyOrLog(
	ctx: { hasUI: boolean; ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
	message: string,
	type: "info" | "warning" | "error",
): void {
	if (ctx.hasUI) ctx.ui.notify(message, type);
	else console.log(message);
}
