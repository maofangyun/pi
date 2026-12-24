// Trusted AGENTS.md zero-intrusion gate (`ProjectTrustStore.get(cwd) === true`),
// 3-tier Skill priority (`trusted project > knowledge/skills > builtin`), branch-persisted `activeSkills[]` + `/skills`,
// and `knowledge/prompts/` custom command loader with built-in collision protection (PA-CTX-03, PA-CTX-06).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import {
	type ExtensionAPI,
	loadSkillsFromDir,
	ProjectTrustStore,
	parseFrontmatter,
	type SessionEntry,
	type Skill,
	stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { type AssistantConfig, getAssistantPiAgentDir } from "../config.ts";
import { AssistantError } from "../errors.ts";
import { findGitRoot, isSubpathOrEqual, normalizeWindowsPath } from "../runtime/path-utils.ts";
import type { WorkspacePaths } from "../workspace.ts";
import { estimateTextTokens } from "./token-estimator.ts";

export interface LoadedPromptTemplate {
	name: string;
	description: string;
	body: string;
	filePath: string;
}

export interface PromptTemplateDiagnostic {
	name: string;
	filePath: string;
	code: "CONFIG_INVALID";
	reason: string;
}

export interface ActiveSkillRecord {
	name: string;
	description: string;
	path: string;
	activatedBy: "command" | "read";
	lastUsedAt: string;
}

export interface SkillOverrideNotice {
	name: string;
	winnerPath: string;
	winnerSource: "trusted_project" | "workspace_knowledge";
	overriddenPath: string;
	overriddenSource: "workspace_knowledge" | "builtin";
}

export interface SkillResolutionResult {
	skills: Skill[];
	overrides: SkillOverrideNotice[];
	oversizedWarnings: Array<{ name: string; path: string; tokens: number }>;
}

export const ACTIVE_SKILLS_CUSTOM_TYPE = "active_skills";
export const ACTIVE_SKILLS_MAX_LRU = 5;
export const SKILL_SOFT_TOKEN_LIMIT = 2000;

/** Complete protected command names (pi hardcoded/native + Personal Assistant built-in slash commands). */
export const PROTECTED_BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
	// pi interactive & native commands
	"help",
	"new",
	"clear",
	"compact",
	"resume",
	"session",
	"name",
	"export",
	"import",
	"tree",
	"fork",
	"clone",
	"model",
	"thinking",
	"trust",
	"untrust",
	"mcp",
	"reload",
	"quit",
	"exit",
	"settings",
	"theme",
	"login",
	"logout",
	"copy",
	"hotkeys",
	"share",
	// Personal Assistant built-in commands
	"setup",
	"doctor",
	"credentials",
	"migrate",
	"snapshot-prompt",
	"skills",
	"sessions",
	"turns",
	"undo-edit",
	"redo-edit",
	"pin",
	"unpin",
	"intent",
	"memory",
	"reindex",
	"tools",
	"runs",
	"trace",
	"cost",
	"cleanup",
	"feedback",
	"evolve",
	"promote-skill",
	"budget",
	"rollback",
	"assistant-status",
	"cancel",
]);

export interface TrustedAgentsLoadResult {
	trusted: boolean;
	injectedContent: string;
	loadedFiles: string[];
	skippedUntrustedFiles: string[];
}

/**
 * Determine whether `cwd` is explicitly trusted for `AGENTS.md` and project `.pi/skills` / `.agents/skills` injection:
 * - `assistant-workspace` (and its subdirectories) is trusted by default.
 * - All external directories MUST have `ProjectTrustStore.get(cwd) === true` (or `get(gitRoot) === true`) in
 *   isolated `%APPDATA%\pi-assistant\pi-agent\trust.json` (NEVER `~/.pi/agent/trust.json`, and NEVER calling `ctx.isProjectTrusted()`!).
 */
export function isDirectoryExplicitlyTrusted(
	cwd: string,
	workspaceRoot: string,
	trustStore?: Pick<ProjectTrustStore, "get">,
): boolean {
	const normCwd = normalizeWindowsPath(cwd);
	const normWs = normalizeWindowsPath(workspaceRoot);
	if (isSubpathOrEqual(normCwd, normWs)) {
		return true;
	}
	const store = trustStore ?? new ProjectTrustStore(getAssistantPiAgentDir());
	if (store.get(resolve(cwd)) === true) {
		return true;
	}
	const gitRoot = findGitRoot(cwd);
	if (gitRoot && !isSubpathOrEqual(gitRoot, normWs)) {
		// Check raw resolved gitRoot against ProjectTrustStore as well
		let cur = resolve(cwd);
		while (true) {
			if (existsSync(join(cur, ".git"))) {
				if (store.get(cur) === true) return true;
				break;
			}
			const parent = resolve(cur, "..");
			if (parent === cur) break;
			cur = parent;
		}
	}
	return false;
}

/**
 * Zero-intrusion `AGENTS.md` loader (Section 2.2):
 * - Paired with `DefaultResourceLoader({ noContextFiles: true })`.
 * - Scans ONLY `cwd` and its enclosing Git repository root (NEVER recursing above the repo root, NEVER loading `CLAUDE.md`).
 * - Supports optional `AGENTS.override.md`.
 * - If untrusted and `AGENTS.md` exists, skips injection and reports `skippedUntrustedFiles` so TUI prompts `/trust`.
 */
export function loadTrustedProjectAgentsContext(options: {
	cwd: string;
	workspaceRoot: string;
	trustStore?: Pick<ProjectTrustStore, "get">;
}): TrustedAgentsLoadResult {
	const resolvedCwd = resolve(options.cwd);
	const normCwd = normalizeWindowsPath(resolvedCwd);
	const normWs = normalizeWindowsPath(options.workspaceRoot);

	const candidateDirs: string[] = [];
	const gitRootNorm = findGitRoot(resolvedCwd);
	if (gitRootNorm && gitRootNorm !== normCwd && !isSubpathOrEqual(gitRootNorm, normWs)) {
		// Locate actual filesystem casing for git root
		let cur = resolvedCwd;
		while (true) {
			if (existsSync(join(cur, ".git"))) {
				candidateDirs.push(cur);
				break;
			}
			const parent = resolve(cur, "..");
			if (parent === cur) break;
			cur = parent;
		}
	}
	candidateDirs.push(resolvedCwd);

	const candidateFiles: string[] = [];
	for (const dir of candidateDirs) {
		for (const fileName of ["AGENTS.md", "AGENTS.override.md"]) {
			const filePath = join(dir, fileName);
			if (existsSync(filePath) && !candidateFiles.includes(filePath)) {
				candidateFiles.push(filePath);
			}
		}
	}

	const trusted = isDirectoryExplicitlyTrusted(resolvedCwd, options.workspaceRoot, options.trustStore);
	if (!trusted) {
		return {
			trusted: false,
			injectedContent: "",
			loadedFiles: [],
			skippedUntrustedFiles: candidateFiles,
		};
	}

	const blocks: string[] = [];
	const loadedFiles: string[] = [];
	for (const filePath of candidateFiles) {
		const raw = readFileSync(filePath, "utf8").trim();
		if (raw.length > 0) {
			loadedFiles.push(filePath);
			blocks.push(`<project_instructions path="${filePath.replace(/\\/g, "/")}">\n${raw}\n</project_instructions>`);
		}
	}

	return {
		trusted: true,
		injectedContent: blocks.join("\n\n"),
		loadedFiles,
		skippedUntrustedFiles: [],
	};
}

/**
 * Resolve Skills across the 3 tiers with strict name collision precedence:
 * `Trusted Project (.pi/skills, .agents/skills) > Workspace (knowledge/skills/) > Built-in App (skills/)`
 */
export function resolveThreeTierSkills(options: {
	cwd: string;
	isCwdTrusted: boolean;
	workspaceSkillsDir: string;
	builtinSkillsDir: string;
}): SkillResolutionResult {
	const chosen = new Map<string, { skill: Skill; tier: "trusted_project" | "workspace_knowledge" | "builtin" }>();
	const overrides: SkillOverrideNotice[] = [];
	const oversizedWarnings: Array<{ name: string; path: string; tokens: number }> = [];

	const loadTier = (dir: string, tier: "trusted_project" | "workspace_knowledge" | "builtin", sourceName: string) => {
		if (!existsSync(dir)) return;
		const res = loadSkillsFromDir({ dir, source: sourceName });
		for (const skill of res.skills) {
			try {
				const body = stripFrontmatter(readFileSync(skill.filePath, "utf8"));
				const tokens = estimateTextTokens(body);
				if (tokens > SKILL_SOFT_TOKEN_LIMIT) {
					oversizedWarnings.push({ name: skill.name, path: skill.filePath, tokens });
				}
			} catch {
				// Ignore unreadable body during catalog scan
			}

			const prev = chosen.get(skill.name);
			if (!prev) {
				chosen.set(skill.name, { skill, tier });
				continue;
			}
			// Higher priority wins: trusted_project > workspace_knowledge > builtin
			const rank = { trusted_project: 3, workspace_knowledge: 2, builtin: 1 } as const;
			if (rank[tier] > rank[prev.tier]) {
				overrides.push({
					name: skill.name,
					winnerPath: skill.filePath,
					winnerSource: tier as "trusted_project" | "workspace_knowledge",
					overriddenPath: prev.skill.filePath,
					overriddenSource: prev.tier as "workspace_knowledge" | "builtin",
				});
				chosen.set(skill.name, { skill, tier });
			} else if (rank[tier] < rank[prev.tier]) {
				overrides.push({
					name: skill.name,
					winnerPath: prev.skill.filePath,
					winnerSource: prev.tier as "trusted_project" | "workspace_knowledge",
					overriddenPath: skill.filePath,
					overriddenSource: tier as "workspace_knowledge" | "builtin",
				});
			}
		}
	};

	// Load from lowest to highest priority so overrides are recorded cleanly
	loadTier(options.builtinSkillsDir, "builtin", "assistant-builtin");
	loadTier(options.workspaceSkillsDir, "workspace_knowledge", "workspace-knowledge");

	if (options.isCwdTrusted) {
		const resolvedCwd = resolve(options.cwd);
		loadTier(join(resolvedCwd, ".pi", "skills"), "trusted_project", "trusted-project");
		loadTier(join(resolvedCwd, ".agents", "skills"), "trusted_project", "trusted-project");
	}

	const skills = [...chosen.values()].map((x) => x.skill).sort((a, b) => a.name.localeCompare(b.name));
	return { skills, overrides, oversizedWarnings };
}

/**
 * Branch-persisted `activeSkills[]` store (LRU cap = 5):
 * Rebuilt from `ctx.sessionManager.getBranch()` on `session_start` & `session_tree`.
 */
export class ActiveSkillsStore {
	private skills: ActiveSkillRecord[] = [];
	private readonly maxLru: number;

	constructor(maxLru = ACTIVE_SKILLS_MAX_LRU) {
		this.maxLru = maxLru;
	}

	getAll(): ActiveSkillRecord[] {
		return this.skills.map((s) => ({ ...s }));
	}

	activate(record: Omit<ActiveSkillRecord, "lastUsedAt">, now = new Date()): ActiveSkillRecord[] {
		const lastUsedAt = now.toISOString();
		const filtered = this.skills.filter((s) => s.name !== record.name);
		filtered.push({ ...record, lastUsedAt });
		while (filtered.length > this.maxLru) {
			filtered.shift();
		}
		this.skills = filtered;
		return this.getAll();
	}

	remove(name: string): boolean {
		const before = this.skills.length;
		this.skills = this.skills.filter((s) => s.name !== name);
		return this.skills.length < before;
	}

	clear(): void {
		this.skills = [];
	}

	/** Replay `active_skills` custom entries along the current active session branch. */
	replayFromBranch(branchEntries: readonly SessionEntry[]): ActiveSkillRecord[] {
		let latest: ActiveSkillRecord[] = [];
		for (const entry of branchEntries) {
			if (entry.type === "custom" && entry.customType === ACTIVE_SKILLS_CUSTOM_TYPE) {
				const data = entry.data as { skills?: unknown } | undefined;
				if (Array.isArray(data?.skills)) {
					latest = data.skills
						.filter(
							(item): item is ActiveSkillRecord =>
								typeof item === "object" &&
								item !== null &&
								typeof (item as ActiveSkillRecord).name === "string" &&
								typeof (item as ActiveSkillRecord).path === "string",
						)
						.map((s) => ({
							name: s.name,
							description: typeof s.description === "string" ? s.description : "",
							path: s.path,
							activatedBy: s.activatedBy === "command" ? "command" : "read",
							lastUsedAt: typeof s.lastUsedAt === "string" ? s.lastUsedAt : "",
						}));
				}
			}
		}
		this.skills = latest.slice(-this.maxLru);
		return this.getAll();
	}
}

/**
 * Load custom prompt templates from `knowledge/prompts/*.md`, rejecting any name that collides
 * with protected `pi` or Personal Assistant built-in slash commands (`CONFIG_INVALID`)!
 */
export function loadWorkspacePromptTemplates(
	promptsDir: string,
	extraProtectedNames: Iterable<string> = [],
): {
	templates: LoadedPromptTemplate[];
	collisions: PromptTemplateDiagnostic[];
} {
	if (!existsSync(promptsDir)) {
		return { templates: [], collisions: [] };
	}

	const protectedSet = new Set<string>(PROTECTED_BUILTIN_COMMANDS);
	for (const name of extraProtectedNames) {
		protectedSet.add(name.toLowerCase());
	}

	const files = readdirSync(promptsDir)
		.filter((name) => name.endsWith(".md") && !name.startsWith("."))
		.sort((a, b) => a.localeCompare(b));

	const templates: LoadedPromptTemplate[] = [];
	const collisions: PromptTemplateDiagnostic[] = [];
	const seenNames = new Set<string>();

	for (const file of files) {
		const fullPath = join(promptsDir, file);
		const raw = readFileSync(fullPath, "utf8");
		const fallbackName = basename(file, extname(file))
			.toLowerCase()
			.replace(/[^a-z0-9-_]+/g, "-");

		let name = fallbackName;
		let description = `自定义工作区提示词模板 (${file})`;
		const parsedFm = parseFrontmatter<Record<string, unknown>>(raw);
		const body = parsedFm.body.trim();
		if (typeof parsedFm.frontmatter.name === "string" && parsedFm.frontmatter.name.trim()) {
			name = parsedFm.frontmatter.name.trim().toLowerCase();
		}
		if (typeof parsedFm.frontmatter.description === "string" && parsedFm.frontmatter.description.trim()) {
			description = parsedFm.frontmatter.description.trim();
		}

		if (!name || !body) continue;

		if (protectedSet.has(name)) {
			collisions.push({
				name,
				filePath: fullPath,
				code: "CONFIG_INVALID",
				reason: `CONFIG_INVALID：knowledge/prompts/ 自定义模板 "/${name}"（${fullPath}）与内置系统命令重名，已拒绝注册，请修改文件名或 frontmatter name。`,
			});
			continue;
		}
		if (seenNames.has(name)) {
			collisions.push({
				name,
				filePath: fullPath,
				code: "CONFIG_INVALID",
				reason: `CONFIG_INVALID：knowledge/prompts/ 下存在重复的自定义命令名 "/${name}"（${fullPath}），已忽略后续重名模板。`,
			});
			continue;
		}

		seenNames.add(name);
		templates.push({ name, description, body, filePath: fullPath });
	}

	return { templates, collisions };
}

/** Strict variant that throws `AssistantError("CONFIG_INVALID")` when any prompt template collides with a built-in command. */
export function loadWorkspacePromptTemplatesStrict(
	promptsDir: string,
	extraProtectedNames: Iterable<string> = [],
): LoadedPromptTemplate[] {
	const res = loadWorkspacePromptTemplates(promptsDir, extraProtectedNames);
	if (res.collisions.length > 0) {
		throw new AssistantError("CONFIG_INVALID", res.collisions.map((c) => c.reason).join("\n"), {
			details: { collisions: res.collisions },
		});
	}
	return res.templates;
}

/** Expand positional arguments ($1, $2, ...) and $ARGUMENTS / $@ in a custom prompt template. */
export function expandPromptTemplate(templateBody: string, rawArgs: string): string {
	const trimmed = rawArgs.trim();
	const tokens = trimmed.length > 0 ? trimmed.split(/\s+/) : [];
	let rendered = templateBody.replace(/\$ARGUMENTS\b/g, trimmed).replace(/\$@/g, trimmed);
	rendered = rendered.replace(/\$(\d+)\b/g, (_m, idxStr: string) => {
		const idx = Number.parseInt(idxStr, 10) - 1;
		return idx >= 0 && idx < tokens.length ? (tokens[idx] ?? "") : "";
	});
	return rendered.trim();
}

export interface AttachProjectContextOptions {
	builtinSkillsDir: string;
	trustStore?: Pick<ProjectTrustStore, "get">;
	onTemplateCommandInvoked?: (templateName: string, rawUserArgs: string) => void;
}

export interface AttachedProjectContextController {
	templates: LoadedPromptTemplate[];
	collisions: PromptTemplateDiagnostic[];
	activeSkills: ActiveSkillsStore;
	getFrozenContext(): string;
	getResolvedSkills(): Skill[];
	getSkillOverrides(): SkillOverrideNotice[];
	getOversizedSkillWarnings(): Array<{ name: string; path: string; tokens: number }>;
	isCwdTrusted(): boolean;
}

/**
 * Attach trusted `AGENTS.md` context injection, 3-tier Skills resolution, branch-persisted `activeSkills[]`,
 * `/skills [list|off|clear]`, and collision-guarded `knowledge/prompts/` commands onto pi's ExtensionAPI.
 */
export function attachProjectContextModule(
	pi: ExtensionAPI,
	runtime: { config: AssistantConfig; workspace: WorkspacePaths },
	options: AttachProjectContextOptions,
): AttachedProjectContextController {
	const activeSkills = new ActiveSkillsStore();
	let frozenProjectContext = "";
	let currentTrusted = false;
	let currentSkillResolution: SkillResolutionResult = {
		skills: [],
		overrides: [],
		oversizedWarnings: [],
	};

	const refreshForSession = (
		cwd: string,
		branchEntries: readonly SessionEntry[],
		notifyUi?: (msg: string, level: "info" | "warning" | "error") => void,
	) => {
		const agentsRes = loadTrustedProjectAgentsContext({
			cwd,
			workspaceRoot: runtime.workspace.root,
			trustStore: options.trustStore,
		});
		currentTrusted = agentsRes.trusted;
		frozenProjectContext = agentsRes.injectedContent;

		if (!agentsRes.trusted && agentsRes.skippedUntrustedFiles.length > 0) {
			notifyUi?.(
				"检测到未信任项目的 AGENTS.md，如需生效请执行 /trust（写入 trust.json，下个会话生效以保缓存）。",
				"warning",
			);
		}

		currentSkillResolution = resolveThreeTierSkills({
			cwd,
			isCwdTrusted: currentTrusted,
			workspaceSkillsDir: runtime.workspace.skillsDir,
			builtinSkillsDir: options.builtinSkillsDir,
		});

		activeSkills.replayFromBranch(branchEntries);
	};

	pi.on("session_start", (_event, ctx) => {
		refreshForSession(ctx.cwd, ctx.sessionManager.getBranch(), ctx.hasUI ? ctx.ui.notify.bind(ctx.ui) : undefined);
		for (const col of promptResult.collisions) {
			if (ctx.hasUI) {
				ctx.ui.notify(col.reason, "error");
			}
		}
	});

	pi.on("session_tree", (_event, ctx) => {
		activeSkills.replayFromBranch(ctx.sessionManager.getBranch());
	});

	// Detect manual `/skill:<name>` invocation in `input` hook before expansion
	pi.on("input", (event) => {
		const trimmed = event.text.trim();
		const match = /^\/skill:([a-zA-Z0-9._-]+)(?:\s|$)/.exec(trimmed);
		if (match) {
			const skillName = match[1] ?? "";
			const found = currentSkillResolution.skills.find((s) => s.name === skillName);
			if (found) {
				const updated = activeSkills.activate({
					name: found.name,
					description: found.description,
					path: found.filePath,
					activatedBy: "command",
				});
				pi.appendEntry(ACTIVE_SKILLS_CUSTOM_TYPE, { skills: updated });
			}
		}
		return { action: "continue" };
	});

	// Detect model autonomous `read` of any resolved `SKILL.md`
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName !== "read" || event.isError) return;
		const rawPath = typeof event.input.path === "string" ? event.input.path : undefined;
		if (!rawPath) return;
		const normRead = normalizeWindowsPath(rawPath, ctx.cwd);
		const matchedSkill = currentSkillResolution.skills.find((s) => normalizeWindowsPath(s.filePath) === normRead);
		if (matchedSkill) {
			const updated = activeSkills.activate({
				name: matchedSkill.name,
				description: matchedSkill.description,
				path: matchedSkill.filePath,
				activatedBy: "read",
			});
			pi.appendEntry(ACTIVE_SKILLS_CUSTOM_TYPE, { skills: updated });
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (currentSkillResolution.skills.length === 0 && !frozenProjectContext) {
			refreshForSession(ctx.cwd, ctx.sessionManager.getBranch());
		}
		// Inject resolved 3-tier skills catalog (frozen per session)
		event.systemPromptOptions.skills = [...currentSkillResolution.skills];
		// Clear any accidentally preloaded contextFiles and inject our trust-gated AGENTS.md
		event.systemPromptOptions.contextFiles = [];
		if (frozenProjectContext.length > 0) {
			event.systemPromptOptions.sections.project_context = frozenProjectContext;
		} else {
			delete event.systemPromptOptions.sections.project_context;
		}
	});

	// Register `/skills [list|off <name>|clear]`
	pi.registerCommand("skills", {
		description: "查看或卸载当前分支活跃的 Agent Skills：/skills [list | off <name> | clear]（不改历史消息保缓存）",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "list").toLowerCase();

			if (sub === "list") {
				const active = activeSkills.getAll();
				const catalog = currentSkillResolution.skills;
				const lines: string[] = [
					`已加载可用 Skills 目录（共 ${catalog.length} 项，优先级：已信任项目 > knowledge/skills > 内置）：`,
					...catalog.map((s) => `  - ${s.name}: ${s.description} (${s.filePath})`),
					"",
					active.length === 0
						? "当前分支活跃 activeSkills[]：(空)"
						: `当前分支活跃 activeSkills[]（${active.length}/${ACTIVE_SKILLS_MAX_LRU}）：`,
					...active.map((a) => `  * ${a.name} [via ${a.activatedBy}] -> ${a.path}`),
				];
				notifyOrLog(ctx, lines.join("\n"), "info");
				return;
			}

			if (sub === "off") {
				const target = parts[1]?.trim();
				if (!target) {
					notifyOrLog(ctx, "用法：/skills off <skill-name>", "warning");
					return;
				}
				const removed = activeSkills.remove(target);
				if (removed) {
					pi.appendEntry(ACTIVE_SKILLS_CUSTOM_TYPE, { skills: activeSkills.getAll() });
					notifyOrLog(
						ctx,
						`已从活跃列表卸载 Skill "${target}"（已移出后续 <agent_status> 与 C2 压缩挂载，历史消息保持不变以保缓存）。`,
						"info",
					);
				} else {
					notifyOrLog(ctx, `当前活跃列表中不存在 Skill "${target}"。`, "warning");
				}
				return;
			}

			if (sub === "clear") {
				activeSkills.clear();
				pi.appendEntry(ACTIVE_SKILLS_CUSTOM_TYPE, { skills: [] });
				notifyOrLog(ctx, "已清空当前分支全部活跃 activeSkills[]。", "info");
				return;
			}

			notifyOrLog(ctx, "用法：/skills [list | off <name> | clear]", "warning");
		},
	});

	// Load `knowledge/prompts/*.md` with built-in collision protection.
	// Note: `pi.getCommands()` throws during extension loading before `bindCore()`;
	// `PROTECTED_BUILTIN_COMMANDS` already guards all built-in commands in that phase.
	let existingCommands: string[] = [];
	if (typeof pi.getCommands === "function") {
		try {
			existingCommands = pi.getCommands().map((c) => c.name);
		} catch {
			existingCommands = [];
		}
	}
	const promptResult = loadWorkspacePromptTemplates(runtime.workspace.promptsDir, existingCommands);
	for (const tpl of promptResult.templates) {
		pi.registerCommand(tpl.name, {
			description: tpl.description,
			handler: async (args, ctx) => {
				options.onTemplateCommandInvoked?.(tpl.name, args);
				const expanded = expandPromptTemplate(tpl.body, args);
				pi.sendUserMessage(expanded, { deliverAs: "followUp" });
				if (ctx.hasUI) {
					ctx.ui.notify(`已触发自定义模板命令 /${tpl.name}`, "info");
				}
			},
		});
	}

	return {
		templates: promptResult.templates,
		collisions: promptResult.collisions,
		activeSkills,
		getFrozenContext: () => frozenProjectContext,
		getResolvedSkills: () => [...currentSkillResolution.skills],
		getSkillOverrides: () => [...currentSkillResolution.overrides],
		getOversizedSkillWarnings: () => [...currentSkillResolution.oversizedWarnings],
		isCwdTrusted: () => currentTrusted,
	};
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
