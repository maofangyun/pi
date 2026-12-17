#!/usr/bin/env node
// CLI launcher for `@earendil-works/pi-personal-assistant`:
// - Supports `--workspace <dir>`, `--config <path>`, `--init`, `doctor [--live] [--repair]`, `eval`, and `[1C]` `run`
// - Safe diagnostic fallback (`CONFIG_INVALID`): `pi-assistant doctor` and interactive TUI `/doctor` & `/setup` remain accessible
//   while normal conversation turns are blocked until configuration errors are fixed (Section 1.6).

import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main as runPiMain } from "@earendil-works/pi-coding-agent";
import { runRagEvalCli } from "../evals/rag/run-rag-eval.ts";
import {
	buildPiLaunchArgs,
	executeHeadlessWithRunner,
	type HeadlessRunResult,
	mapTaskRunStatusToExitCode,
	parseAssistantCliArgs,
	parseRunSubcommandArgs,
} from "./cli-args.ts";
import { formatDoctorReport, runDoctorChecks } from "./commands/doctor.ts";
import {
	type AssistantConfig,
	AssistantConfigError,
	loadAssistantConfig,
	loadAssistantConfigSafe,
} from "./config.ts";
import { type AssistantRuntime, createPersonalAssistantExtension } from "./extension.ts";
import type { TaskRunStatus } from "./runtime/task-run.ts";
import { initWorkspace, resolveWorkspacePaths, type WorkspacePaths } from "./workspace.ts";

export {
	buildPiLaunchArgs,
	executeHeadlessWithRunner,
	type HeadlessRunResult,
	mapTaskRunStatusToExitCode,
	type ParsedAssistantCli,
	type ParsedRunSubcommandOptions,
	parseAssistantCliArgs,
	parseRunSubcommandArgs,
} from "./cli-args.ts";

export interface RunHeadlessTaskOptions {
	config: AssistantConfig;
	workspace: WorkspacePaths;
	prompt: string;
	json?: boolean;
	sessionId?: string;
	rpc?: boolean;
	extraArgs?: string[];
	/** Injectable executor for deterministic offline testing of headless run semantics. */
	executor?: (req: {
		prompt: string;
		sessionId?: string;
		rpc: boolean;
		hasUI: false;
	}) => Promise<{ runId: string; status: TaskRunStatus; result: string; terminationReason?: string }>;
}

function resolvePackageRootDir(): string {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 4; i++) {
		if (existsSync(join(dir, "package.json"))) {
			return dir;
		}
		dir = dirname(dir);
	}
	return fileURLToPath(new URL("..", import.meta.url));
}

const APP_SKILLS_DIR = join(resolvePackageRootDir(), "skills");

/** Execute a headless single-shot task with non-interactive fail-closed guarantees and structured output (PA-RUN-04). */
export async function runHeadlessTask(options: RunHeadlessTaskOptions): Promise<HeadlessRunResult> {
	if (options.executor) {
		return executeHeadlessWithRunner({
			prompt: options.prompt,
			sessionId: options.sessionId,
			rpc: options.rpc,
			executor: options.executor,
		});
	}

	const skillDirs = [APP_SKILLS_DIR, options.workspace.skillsDir].filter((dir) => existsSync(dir));
	const userArgs: string[] = [];
	if (options.rpc) {
		userArgs.push("--mode", "rpc");
	} else {
		userArgs.push("--print");
	}
	if (options.sessionId) {
		userArgs.push("--session", options.sessionId);
	}
	if (options.extraArgs && options.extraArgs.length > 0) {
		userArgs.push(...options.extraArgs);
	}
	if (options.prompt) {
		userArgs.push(options.prompt);
	}

	const launchArgs = buildPiLaunchArgs(options.config, options.workspace, userArgs, skillDirs);
	const runtimeObj: AssistantRuntime = {
		config: options.config,
		workspace: options.workspace,
	};
	const extension = createPersonalAssistantExtension(runtimeObj, { builtinSkillsDir: APP_SKILLS_DIR });

	try {
		await runPiMain(launchArgs, { extensionFactories: [extension] });
		const active = runtimeObj.taskRunManager?.getActiveRun();
		const status: TaskRunStatus = active?.status ?? "completed";
		return {
			runId: active?.runId ?? `run-headless-${Date.now()}`,
			status,
			result: "",
			terminationReason: active?.terminationReason ?? active?.endReason ?? undefined,
			exitCode: mapTaskRunStatusToExitCode(status),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			runId: `run-headless-${Date.now()}`,
			status: "failed",
			result: "",
			terminationReason: message,
			exitCode: mapTaskRunStatusToExitCode("failed"),
		};
	}
}

/** Run the personal assistant CLI. */
export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
	const parsed = parseAssistantCliArgs(argv);

	if (parsed.kind === "help") {
		printHelp();
		return;
	}

	if (parsed.kind === "subcommand") {
		if (parsed.name === "doctor") {
			// Safe diagnostic mode: `pi-assistant doctor` ALWAYS runs even when `assistant.config.json` is invalid!
			const safeLoad = loadAssistantConfigSafe({
				configPath: parsed.configPath,
				workspaceDir: parsed.workspaceDir,
			});
			const effectiveConfig = safeLoad.kind === "ok" ? safeLoad.config : safeLoad.fallbackConfig;
			const workspace = resolveWorkspacePaths(effectiveConfig.workspacePath);
			const report = await runDoctorChecks(
				{
					config: effectiveConfig,
					workspace,
					...(safeLoad.kind === "diagnostic_fallback" ? { configDiagnosticError: safeLoad.error } : {}),
				},
				{
					checkDeepSeekLive: parsed.args.includes("--live"),
					autoRepair: parsed.args.includes("--repair"),
				},
			);
			console.log(formatDoctorReport(report));
			if (!report.overallOk) {
				process.exitCode = 1;
			}
			return;
		}

		if (parsed.name === "eval") {
			const evalArgs = [...parsed.args];
			if (parsed.workspaceDir && !evalArgs.includes("--workspace")) {
				evalArgs.push("--workspace", parsed.workspaceDir);
			}
			await runRagEvalCli(evalArgs);
			return;
		}

		if (parsed.name === "run") {
			const parsedRun = parseRunSubcommandArgs(parsed.args);
			if (!parsedRun.ok) {
				console.error(parsedRun.error);
				process.exitCode = 1;
				return;
			}
			let config: AssistantConfig;
			try {
				config = loadAssistantConfig({
					configPath: parsed.configPath,
					workspaceDir: parsed.workspaceDir,
				});
			} catch (error) {
				if (error instanceof AssistantConfigError) {
					console.error(`[CONFIG_INVALID] ${error.message}`);
					process.exitCode = 1;
					return;
				}
				throw error;
			}
			const initialized = initWorkspace(config.workspacePath);
			const res = await runHeadlessTask({
				config,
				workspace: initialized.paths,
				prompt: parsedRun.options.prompt,
				json: parsedRun.options.json,
				sessionId: parsedRun.options.sessionId,
				rpc: parsedRun.options.rpc,
				extraArgs: parsedRun.options.extraArgs,
			});
			if (parsedRun.options.json) {
				console.log(
					JSON.stringify({
						runId: res.runId,
						status: res.status,
						result: res.result,
						terminationReason: res.terminationReason,
					}),
				);
			} else if (res.result) {
				console.log(res.result);
			}
			process.exitCode = res.exitCode;
			return;
		}
		return;
	}

	// Interactive TUI / `--init` mode
	if (parsed.initOnly) {
		let config: AssistantConfig;
		try {
			config = loadAssistantConfig({
				configPath: parsed.configPath,
				workspaceDir: parsed.workspaceDir,
			});
		} catch (error) {
			if (error instanceof AssistantConfigError) {
				console.error(`[CONFIG_INVALID] ${error.message}`);
				process.exitCode = 1;
				return;
			}
			throw error;
		}
		const initialized = initWorkspace(config.workspacePath);
		console.log(`Initialized four-zone personal assistant workspace at: ${initialized.paths.root}`);
		console.log(`  evidence/sessions: ${initialized.paths.sessionsDir}`);
		console.log(`  knowledge (Git ${initialized.gitBranch ?? "main"}): ${initialized.paths.knowledgeDir}`);
		console.log(`  state:             ${initialized.paths.stateDir}`);
		console.log(`  index:             ${initialized.paths.indexDir}`);
		return;
	}

	// Load config safely: if `assistant.config.json` fails schema check, boot TUI in Safe Diagnostic Mode
	// (blocking normal conversation turns while allowing `/doctor` and `/setup` to diagnose and fix!).
	const safeLoad = loadAssistantConfigSafe({
		configPath: parsed.configPath,
		workspaceDir: parsed.workspaceDir,
	});
	const config = safeLoad.kind === "ok" ? safeLoad.config : safeLoad.fallbackConfig;
	const initialized = initWorkspace(config.workspacePath);

	const skillDirs = [APP_SKILLS_DIR, initialized.paths.skillsDir].filter((dir) => existsSync(dir));
	const launchArgs = buildPiLaunchArgs(config, initialized.paths, parsed.piArgs, skillDirs);
	const extension = createPersonalAssistantExtension(
		{
			config,
			workspace: initialized.paths,
			configManager: safeLoad.manager,
			...(safeLoad.kind === "diagnostic_fallback" ? { configDiagnosticError: safeLoad.error } : {}),
		},
		{
			builtinSkillsDir: APP_SKILLS_DIR,
		},
	);

	await runPiMain(launchArgs, { extensionFactories: [extension] });
}

function printHelp(): void {
	console.log(
		[
			"Usage: pi-assistant [assistant-options] [pi-options]",
			"",
			"Assistant options:",
			"  --config <path>      Path to assistant.config.json (or set PI_ASSISTANT_CONFIG)",
			"  --workspace <dir>    Path to four-zone workspace directory (or set PI_ASSISTANT_WORKSPACE)",
			"  --init               Initialize four-zone workspace and knowledge/ Git repo, then exit",
			"  --assistant-help     Show this help message",
			"",
			"Subcommands:",
			"  doctor [--live] [--repair]  Full environment diagnostics & state.sqlite self-healing",
			"  eval                        Run RAG / Agent evaluation suites",
			"  run --prompt <text>         Headless single-shot run ([--json] [--session <id>] [--rpc])",
			"",
			"All other flags (e.g. --model, --thinking, --continue, --resume, --print) are forwarded to pi.",
		].join("\n"),
	);
}

function isRunningAsDirectEntry(): boolean {
	if (!process.argv[1]) return false;
	try {
		const invoked = realpathSync(resolve(process.argv[1]));
		const current = realpathSync(resolve(fileURLToPath(import.meta.url)));
		return process.platform === "win32" ? invoked.toLowerCase() === current.toLowerCase() : invoked === current;
	} catch {
		const invoked = resolve(process.argv[1]);
		const current = resolve(fileURLToPath(import.meta.url));
		return process.platform === "win32" ? invoked.toLowerCase() === current.toLowerCase() : invoked === current;
	}
}

if (isRunningAsDirectEntry()) {
	await runCli();
}
