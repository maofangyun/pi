// Project-level AGENTS.md context injection (frozen per session) and workspace prompts/ slash commands (PA-CTX-06).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parse as parseYaml } from "yaml";
import type { AssistantRuntime } from "../extension.ts";

export interface LoadedPromptTemplate {
	name: string;
	description: string;
	body: string;
	filePath: string;
}

/** Discover and read project-level AGENTS.md files from task cwd (and workspace root if distinct). */
export function loadProjectAgentsContext(cwd: string, workspaceRoot?: string): string {
	const candidates: string[] = [];
	const resolvedCwd = resolve(cwd);
	const cwdAgents = join(resolvedCwd, "AGENTS.md");
	if (existsSync(cwdAgents)) {
		candidates.push(cwdAgents);
	}
	if (workspaceRoot) {
		const wsAgents = join(resolve(workspaceRoot), "AGENTS.md");
		if (existsSync(wsAgents) && !candidates.includes(wsAgents)) {
			candidates.push(wsAgents);
		}
	}

	if (candidates.length === 0) return "";

	const blocks = candidates.map((filePath) => {
		const content = readFileSync(filePath, "utf8").trim();
		return `<!-- project_context: ${filePath.replace(/\\/g, "/")} -->\n${content}`;
	});
	return blocks.filter((b) => b.length > 0).join("\n\n");
}

/** Load parameterized custom prompt templates from <workspace>/prompts/*.md. */
export function loadWorkspacePromptTemplates(promptsDir: string): LoadedPromptTemplate[] {
	if (!existsSync(promptsDir)) return [];

	const files = readdirSync(promptsDir)
		.filter((name) => name.endsWith(".md") && !name.startsWith("."))
		.sort((a, b) => a.localeCompare(b));

	const templates: LoadedPromptTemplate[] = [];
	for (const file of files) {
		const fullPath = join(promptsDir, file);
		const raw = readFileSync(fullPath, "utf8");
		const fallbackName = basename(file, extname(file))
			.toLowerCase()
			.replace(/[^a-z0-9-_]+/g, "-");

		let name = fallbackName;
		let description = `自定义工作区提示词模板 (${file})`;
		let body = raw.trim();

		const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
		if (fmMatch) {
			body = raw.slice(fmMatch[0].length).trim();
			try {
				const parsed = parseYaml(fmMatch[1]) as Record<string, unknown> | undefined;
				if (parsed && typeof parsed === "object") {
					if (typeof parsed.name === "string" && parsed.name.trim()) {
						name = parsed.name.trim().toLowerCase();
					}
					if (typeof parsed.description === "string" && parsed.description.trim()) {
						description = parsed.description.trim();
					}
				}
			} catch {
				// Fallback to filename metadata cleanly.
			}
		}

		if (name && body) {
			templates.push({ name, description, body, filePath: fullPath });
		}
	}

	return templates;
}

/** Expand positional arguments ($1, $2, ...) and $ARGUMENTS / $@ in a custom prompt template. */
export function expandPromptTemplate(templateBody: string, rawArgs: string): string {
	const trimmed = rawArgs.trim();
	const tokens = trimmed.length > 0 ? trimmed.split(/\s+/) : [];
	let rendered = templateBody.replace(/\$ARGUMENTS\b/g, trimmed).replace(/\$@/g, trimmed);
	rendered = rendered.replace(/\$(\d+)\b/g, (_m, idxStr: string) => {
		const idx = Number.parseInt(idxStr, 10) - 1;
		return idx >= 0 && idx < tokens.length ? tokens[idx] : "";
	});
	return rendered.trim();
}

/**
 * Attach frozen session-invariant project AGENTS.md injection and workspace prompts/*.md slash commands (PA-CTX-06).
 */
export function attachProjectContextModule(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
): { templates: LoadedPromptTemplate[]; getFrozenContext: () => string } {
	let frozenProjectContext: string | undefined;

	pi.on("session_start", (_event, ctx) => {
		frozenProjectContext = loadProjectAgentsContext(ctx.cwd, runtime.workspace.root);
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (frozenProjectContext === undefined) {
			frozenProjectContext = loadProjectAgentsContext(ctx.cwd, runtime.workspace.root);
		}
		if (frozenProjectContext.length > 0) {
			event.systemPromptOptions.sections.project_context = frozenProjectContext;
		}
	});

	const promptsDir = join(runtime.workspace.root, "prompts");
	const templates = loadWorkspacePromptTemplates(promptsDir);
	for (const tpl of templates) {
		pi.registerCommand(tpl.name, {
			description: tpl.description,
			handler: async (args, ctx) => {
				const expanded = expandPromptTemplate(tpl.body, args);
				if (typeof pi.sendUserMessage === "function") {
					pi.sendUserMessage(expanded, { deliverAs: "followUp" });
				}
				if (ctx.hasUI) {
					ctx.ui.notify(`已触发自定义命令 /${tpl.name}`, "info");
				}
			},
		});
	}

	return {
		templates,
		getFrozenContext: () => frozenProjectContext ?? "",
	};
}
