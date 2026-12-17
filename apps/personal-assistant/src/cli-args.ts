// Pure CLI argument parsing and pi launch argument construction for `@earendil-works/pi-personal-assistant`:
// - Redirects ALL session JSONLs flatly into `<assistant-workspace>/evidence/sessions/` (`--session-dir`)
// - Disables `pi` built-in recursive `AGENTS.md`/`CLAUDE.md` discovery (`--no-context-files`) so `ProjectTrustStore.get(cwd) === true` gates project context
// - Disables `pi` automatic untrusted project skill auto-loading (`--no-skills`) so 3-tier trust-gated Skills resolution in `project-context.ts` governs `<skills>`.

import type { AssistantConfig } from "./config.ts";
import type { TaskRunStatus } from "./runtime/task-run.ts";
import type { WorkspacePaths } from "./workspace.ts";

export type ParsedAssistantCli =
	| { kind: "help" }
	| {
			kind: "subcommand";
			name: "doctor" | "eval" | "run";
			args: string[];
			configPath?: string;
			workspaceDir?: string;
	  }
	| {
			kind: "launch";
			initOnly: boolean;
			configPath?: string;
			workspaceDir?: string;
			piArgs: string[];
	  };

export interface ParsedRunSubcommandOptions {
	prompt: string;
	json: boolean;
	sessionId?: string;
	rpc: boolean;
	extraArgs: string[];
}

/** Parse assistant-specific flags while preserving all pi CLI arguments intact. */
export function parseAssistantCliArgs(argv: string[]): ParsedAssistantCli {
	let configPath: string | undefined;
	let workspaceDir: string | undefined;
	let initOnly = false;
	const piArgs: string[] = [];

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--assistant-help") {
			return { kind: "help" };
		}
		if (arg === "--config" && i + 1 < argv.length) {
			configPath = argv[++i];
			continue;
		}
		if (arg === "--workspace" && i + 1 < argv.length) {
			workspaceDir = argv[++i];
			continue;
		}
		if (arg === "--init") {
			initOnly = true;
			continue;
		}
		if (piArgs.length === 0 && (arg === "doctor" || arg === "eval" || arg === "run")) {
			const subArgs: string[] = [];
			for (let j = i + 1; j < argv.length; j++) {
				const subArg = argv[j]!;
				if (subArg === "--config" && j + 1 < argv.length) {
					configPath = argv[++j];
					continue;
				}
				if (subArg === "--workspace" && j + 1 < argv.length) {
					workspaceDir = argv[++j];
					continue;
				}
				subArgs.push(subArg);
			}
			return {
				kind: "subcommand",
				name: arg,
				args: subArgs,
				configPath,
				workspaceDir,
			};
		}
		piArgs.push(arg);
	}

	return {
		kind: "launch",
		initOnly,
		configPath,
		workspaceDir,
		piArgs,
	};
}

/**
 * Build the final argument vector passed to `pi`'s `main()`:
 * - `--session-dir <workspace>/evidence/sessions` (flat session transcript storage, decoupled from external `cwd`)
 * - `--no-context-files` (prevents recursive untrusted `AGENTS.md`/`CLAUDE.md` loading)
 * - `--provider`, `--model`, `--thinking` from resolved `AssistantConfig` unless overridden by CLI flags.
 */
export function buildPiLaunchArgs(
	config: AssistantConfig,
	workspace: WorkspacePaths,
	userPiArgs: string[],
	skillDirs: string[] = [],
): string[] {
	const args: string[] = [];

	if (!hasAnyFlag(userPiArgs, ["--session-dir", "--no-session"])) {
		args.push("--session-dir", workspace.sessionsDir);
	}

	if (!hasAnyFlag(userPiArgs, ["--no-context-files", "-nc"])) {
		args.push("--no-context-files");
	}

	if (!hasAnyFlag(userPiArgs, ["--provider"])) {
		args.push("--provider", config.models.primary.provider);
	}

	if (!hasAnyFlag(userPiArgs, ["--model"])) {
		args.push("--model", config.models.primary.modelId);
	}

	if (!hasAnyFlag(userPiArgs, ["--thinking"])) {
		args.push("--thinking", config.models.primary.thinking);
	}

	if (!hasAnyFlag(userPiArgs, ["--no-skills", "-ns"])) {
		if (skillDirs.length > 0) {
			// Pass `--no-skills` to block pi's built-in untrusted `<cwd>` auto-scan, then explicitly pass trusted/workspace/builtin skillDirs
			args.push("--no-skills");
			for (const dir of skillDirs) {
				args.push("--skill", dir);
			}
		} else {
			args.push("--no-skills");
		}
	}

	args.push(...userPiArgs);
	return args;
}

/** Parse arguments for `pi-assistant run --prompt <text> [--json] [--session <id>] [--rpc]` (PA-RUN-04). */
export function parseRunSubcommandArgs(
	args: readonly string[],
): { ok: true; options: ParsedRunSubcommandOptions } | { ok: false; error: string } {
	let prompt = "";
	let json = false;
	let sessionId: string | undefined;
	let rpc = false;
	const extraArgs: string[] = [];

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if ((arg === "--prompt" || arg === "-p") && i + 1 < args.length) {
			prompt = args[++i]!;
			continue;
		}
		if (arg === "--json") {
			json = true;
			continue;
		}
		if (arg === "--session" && i + 1 < args.length) {
			sessionId = args[++i];
			continue;
		}
		if (arg === "--rpc") {
			rpc = true;
			continue;
		}
		extraArgs.push(arg);
	}

	if (!prompt.trim() && !rpc) {
		return {
			ok: false,
			error: "缺少必填参数 --prompt <text>。用法：pi-assistant run --prompt <任务描述> [--json] [--session <id>]",
		};
	}

	return {
		ok: true,
		options: {
			prompt: prompt.trim(),
			json,
			sessionId,
			rpc,
			extraArgs,
		},
	};
}

export interface HeadlessRunResult {
	runId: string;
	status: TaskRunStatus;
	result: string;
	terminationReason?: string;
	exitCode: number;
}

/** Map TaskRun terminal status to deterministic CLI exit codes (PA-RUN-04). */
export function mapTaskRunStatusToExitCode(status: TaskRunStatus): number {
	switch (status) {
		case "completed":
			return 0;
		case "partially_completed":
			return 2;
		case "budget_exceeded":
			return 3;
		default:
			return 1;
	}
}

/** Execute a headless single-shot task with an injected executor (non-interactive fail-closed semantics, PA-RUN-04). */
export async function executeHeadlessWithRunner(options: {
	prompt: string;
	sessionId?: string;
	rpc?: boolean;
	executor: (req: {
		prompt: string;
		sessionId?: string;
		rpc: boolean;
		hasUI: false;
	}) => Promise<{ runId: string; status: TaskRunStatus; result: string; terminationReason?: string }>;
}): Promise<HeadlessRunResult> {
	const outcome = await options.executor({
		prompt: options.prompt,
		sessionId: options.sessionId,
		rpc: Boolean(options.rpc),
		hasUI: false,
	});
	return {
		runId: outcome.runId,
		status: outcome.status,
		result: outcome.result,
		terminationReason: outcome.terminationReason,
		exitCode: mapTaskRunStatusToExitCode(outcome.status),
	};
}

function hasAnyFlag(args: string[], names: readonly string[]): boolean {
	for (const arg of args) {
		if (arg === "--") break;
		if (names.includes(arg)) return true;
	}
	return false;
}
