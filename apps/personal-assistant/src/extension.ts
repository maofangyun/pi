// Personal Assistant Extension Bundle aggregating M1-M3 (`1A + [1B]`), Chapter 4 tool/security/MCP governance,
// and downstream M4-M9 modules onto `pi`'s ExtensionAPI.

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type ExtensionAPI,
	type ExtensionFactory,
	type InlineExtension,
	type ProviderModelConfig,
	parseSessionEntries,
} from "@earendil-works/pi-coding-agent";
import { attachSessionAsyncModule, type SessionAsyncController } from "./async/session-async.ts";
import { attachTaskRecoveryModule, type TaskCheckpointStore } from "./async/task-recovery.ts";
import { attachCostCommand, type CostBudgetLedger } from "./commands/cost.ts";
import { attachCredentialsCommand } from "./commands/credentials.ts";
import { attachDoctorCommand, type RunDoctorOptions } from "./commands/doctor.ts";
import { attachEvolveModule } from "./commands/evolve.ts";
import { attachFeedbackCommand, type FeedbackStore } from "./commands/feedback.ts";
import { attachMemoryCommand, type MemoryControlStore } from "./commands/memory.ts";
import { attachMigrateCommand } from "./commands/migrate.ts";
import { attachPromoteSkillCommand } from "./commands/promote-skill.ts";
import { attachSessionCommand } from "./commands/session.ts";
import { attachSetupCommand } from "./commands/setup.ts";
import { attachUndoEditModule, type ExternalEditUndoStore } from "./commands/undo-edit.ts";
import { type AssistantConfig, LayeredConfigManager, loadAssistantConfigSafe, type MainModelConfig } from "./config.ts";
import {
	type AttachCompactionOptions,
	attachCompactionModule,
	type C2SummarizerFn,
	type CompactionCircuitBreaker,
	type PinStore,
} from "./context/compaction.ts";
import { attachFileStateTrackerModule, type FileStateTracker } from "./context/file-state-tracker.ts";
import { type AttachedInputPipelineController, attachInputPipelineModule } from "./context/input-pipeline.ts";
import { type AttachedProjectContextController, attachProjectContextModule } from "./context/project-context.ts";
import { SourceIndexStore } from "./context/source-index.ts";
import { attachStatusBarModule, type ToolStatsTracker } from "./context/status-bar.ts";
import { type AttachedSystemPromptController, attachSystemPromptModule } from "./context/system-prompt.ts";
import { attachTodoModule, type TodoStore, type VerifyCmdExecutor } from "./context/todo.ts";
import type { AssistantError } from "./errors.ts";
import type { EvolveStateStore } from "./evolve/signal-detector.ts";
import { attachUserHooksModule, type UserHookRunner, type UserHookScriptExecutor } from "./extensibility/user-hooks.ts";
import {
	type AttachedIntentRouterController,
	attachIntentRouterModule,
	getLatestBranchUserEntryId,
	type IntentEnvelope,
} from "./intent/index.ts";
import { ProfileCandidatePool } from "./memory/candidate-pool.ts";
import { EventStore } from "./memory/event-store.ts";
import { createCloudM2EpisodeDistiller, type M2DistillLlmFn, MemoryDistillCoordinator } from "./memory/m2-distill.ts";
import { MemoryIndexDatabase } from "./memory/memory-index-db.ts";
import { createCloudM1ProfileExtractor, type ProfileExtractorLlmFn } from "./memory/profile-extractor.ts";
import { ProfileMerger } from "./memory/profile-merger.ts";
import { attachProfileRevokeTool } from "./memory/profile-revoke.ts";
import { DEFAULT_M1_PROFILE_BUDGET_TOKENS, ProfileStore } from "./memory/profile-store.ts";
import { attachRetentionCommand } from "./observability/retention.ts";
import { type AttachTraceOptions, attachTraceModule, type TraceStore } from "./observability/trace-store.ts";
import { attachCitationVerifierModule } from "./rag/citation-verifier.ts";
import { classifyWhitelistedKnowledgePath, type KnowledgeDatabase } from "./rag/knowledge-db.ts";
import type { CloudOcrPageInvoker, OcrCacheStore } from "./rag/ocr-cache.ts";
import type { CloudRerankInvoker } from "./rag/retriever.ts";
import { type AttachedRagModule, attachRagModule } from "./rag/tools.ts";
import { ToolIdempotencyCoordinator } from "./runtime/idempotency-ledger.ts";
import { attachModelRouterModule, type ModelRouter } from "./runtime/model-router.ts";
import { type OllamaHttpTransport, SharedOllamaClient } from "./runtime/ollama-client.ts";
import { computeProjectIdentity, normalizeWindowsPath, type ProjectIdentity } from "./runtime/path-utils.ts";
import { type AttachedResilience, attachResilienceModule, type ResilienceOptions } from "./runtime/resilience.ts";
import { StateDatabase } from "./runtime/state-db.ts";
import { BranchTaintTracker } from "./runtime/taint-state.ts";
import { attachTaskRunModule, isTerminalTaskRunStatus, type TaskRunManager } from "./runtime/task-run.ts";
import { generateUlid } from "./runtime/ulid.ts";
import { getCurrentProcessStartedAt, WorkspaceWriterLock } from "./runtime/writer-lock.ts";
import {
	type AttachDockerSandboxOptions,
	attachDockerSandboxTool,
	type DockerSandboxExecutor,
} from "./sandbox/docker-executor.ts";
import { CredentialStore } from "./secrets/credential-store.ts";
import { type HostBashRunner, runControlledCommand } from "./security/controlled-command.ts";
import { type AttachEgressGuardOptions, attachEgressGuard, type EgressGuard } from "./security/egress-guard.ts";
import { RunScriptExemptionStore } from "./security/host-exec-policy.ts";
import { attachPathGuard, type PathBoundaryPolicy, registerSafeDiscoveryTools } from "./security/path-guard.ts";
import {
	attachRollbackGuard,
	type RollbackBackupStore,
	type RollbackGuardOptions,
	SideEffectIdempotencyLedger,
} from "./security/rollback-guard.ts";
import {
	type AttachSidecarOptions,
	attachSidecarSecurityGuard,
	createSharedClientSidecarReviewer,
	SidecarCircuitBreaker,
	SidecarVerdictCache,
} from "./security/sidecar.ts";
import { attachHitlTools, type HitlAuditStore } from "./tools/hitl.ts";
import { attachHostOpsTools, type HostOpsOptions } from "./tools/host-ops.ts";
import { attachHtmlReportTool } from "./tools/html-report.ts";
import {
	attachMcpLifecycleModule,
	type McpLifecycleManager,
	type McpLifecycleManagerOptions,
} from "./tools/mcp-manager.ts";
import {
	type AttachMonitorShellOptions,
	attachMonitorShellTool,
	type BackgroundShellMonitor,
} from "./tools/monitor-shell.ts";
import {
	attachNoteChangesetModule,
	type ChangesetApproverFn,
	type NoteChangesetController,
} from "./tools/note-changeset.ts";
import { attachToolGovernanceModule, type ToolGovernanceRegistry } from "./tools/registry-governance.ts";
import { attachToolSearchTool } from "./tools/tool-search.ts";
import { attachVisualTool, type VisualToolOptions } from "./tools/visual.ts";
import { attachWebTools, type WebToolsOptions } from "./tools/web.ts";
import { initWorkspace, type WorkspacePaths } from "./workspace.ts";

export interface AssistantRuntime {
	config: AssistantConfig;
	workspace: WorkspacePaths;
	configManager?: LayeredConfigManager;
	/** Set when `assistant.config.json` failed validation so TUI blocks normal chat while allowing `/doctor` & `/setup`. */
	configDiagnosticError?: AssistantError;
	credentialStore?: CredentialStore;
	ollamaClient?: SharedOllamaClient;
	writerLock?: WorkspaceWriterLock;
	stateDb?: StateDatabase;
	taskRunManager?: TaskRunManager;
	hitlStore?: HitlAuditStore;
}

export interface AssistantExtensionOptions {
	builtinSkillsDir?: string;
	credentialStore?: CredentialStore;
	ollamaTransport?: OllamaHttpTransport;
	ollamaClient?: SharedOllamaClient;
	writerLock?: WorkspaceWriterLock;
	stateDb?: StateDatabase;
	knowledgeDb?: KnowledgeDatabase;
	memoryIndexDb?: MemoryIndexDatabase;
	ocrCache?: OcrCacheStore;
	rerankInvoker?: CloudRerankInvoker;
	ocrInvoker?: CloudOcrPageInvoker;
	m1ExtractorLlm?: ProfileExtractorLlmFn;
	m2DistillerLlm?: M2DistillLlmFn;
	c2Summarizer?: C2SummarizerFn;
	verifyCmdExecutor?: VerifyCmdExecutor;
	noteChangesetApprover?: ChangesetApproverFn;
	/** Disable automatic non-blocking startup background tasks in deterministic unit tests. */
	disableBackgroundStartupTasks?: boolean;
	compaction?: Partial<AttachCompactionOptions>;
	web?: WebToolsOptions;
	visual?: VisualToolOptions;
	mcp?: Partial<McpLifecycleManagerOptions>;
	egress?: AttachEgressGuardOptions;
	hostOps?: HostOpsOptions;
	hostProcessRunner?: HostBashRunner;
	userHookExecutor?: UserHookScriptExecutor;
	authorizedTaskDirs?: string[];
	rollback?: Omit<RollbackGuardOptions, "policy">;
	sidecar?: AttachSidecarOptions;
	dockerSandbox?: AttachDockerSandboxOptions;
	resilience?: ResilienceOptions;
	doctor?: RunDoctorOptions;
	monitorShell?: AttachMonitorShellOptions;
	trace?: AttachTraceOptions;
}

export interface AttachedAssistantModules {
	configManager: LayeredConfigManager;
	credentialStore: CredentialStore;
	ollamaClient: SharedOllamaClient;
	writerLock: WorkspaceWriterLock;
	stateDb: StateDatabase;
	modelRouter: ModelRouter;
	taskRunManager: TaskRunManager;
	todoStore: TodoStore;
	sourceIndexStore: SourceIndexStore;
	fileStateTracker: FileStateTracker;
	undoEditStore: ExternalEditUndoStore;
	inputPipeline: AttachedInputPipelineController;
	intentRouter: AttachedIntentRouterController;
	projectContext: AttachedProjectContextController;
	systemPrompt: AttachedSystemPromptController;
	toolStats: ToolStatsTracker;
	pinStore: PinStore;
	compactionBreaker: CompactionCircuitBreaker;
	profileStore: ProfileStore;
	candidatePool: ProfileCandidatePool;
	profileMerger: ProfileMerger;
	eventStore: EventStore;
	memoryIndexDb: MemoryIndexDatabase;
	distillCoordinator: MemoryDistillCoordinator;
	memoryControl: MemoryControlStore;
	rag: AttachedRagModule;
	noteChangeset: NoteChangesetController;
	toolGovernance: ToolGovernanceRegistry;
	idempotencyLedger: SideEffectIdempotencyLedger;
	toolIdempotency: ToolIdempotencyCoordinator;
	taintTracker: BranchTaintTracker;
	scriptExemptions: RunScriptExemptionStore;
	hitlStore: HitlAuditStore;
	mcpManager: McpLifecycleManager;
	egressGuard: EgressGuard;
	pathPolicy: PathBoundaryPolicy;
	backupStore: RollbackBackupStore;
	sidecarBreaker: SidecarCircuitBreaker;
	userHookRunner: UserHookRunner;
	dockerExecutor: DockerSandboxExecutor;
	resilience: AttachedResilience;
	sessionAsync: SessionAsyncController;
	shellMonitor: BackgroundShellMonitor;
	taskRecovery: TaskCheckpointStore;
	costLedger: CostBudgetLedger;
	traceStore: TraceStore;
	feedbackStore: FeedbackStore;
	evolveStateStore: EvolveStateStore;
}

type ChatProviderModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

const BUILTIN_DEEPSEEK_MODEL_IDS = new Set(["deepseek-v4-pro", "deepseek-flash"]);

const SCRIPT_EXTENSIONS = new Set([".py", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".sh", ".ps1", ".bat", ".cmd"]);

const DEEPSEEK_COMPAT = {
	supportsStore: false,
	supportsDeveloperRole: false,
	maxTokensField: "max_tokens" as const,
	requiresReasoningContentOnAssistantMessages: true,
	thinkingFormat: "deepseek" as const,
	supportsStrictMode: true,
};

const DEEPSEEK_BASE_MODELS: readonly ChatProviderModelConfig[] = [
	{
		id: "deepseek-v4-pro",
		name: "DeepSeek V4 Pro",
		api: "openai-completions",
		reasoning: true,
		input: ["text"],
		cost: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 384000,
		compat: { ...DEEPSEEK_COMPAT, supportsMidConvoSystemMessages: true },
	},
	{
		id: "deepseek-flash",
		name: "DeepSeek V4.1 Flash",
		api: "openai-completions",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 384000,
		compat: DEEPSEEK_COMPAT,
	},
	{
		id: "deepseek-reasoner",
		name: "DeepSeek Reasoner",
		api: "openai-completions",
		reasoning: true,
		input: ["text"],
		cost: { input: 4.0, output: 16.0, cacheRead: 1.0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 64000,
		compat: DEEPSEEK_COMPAT,
	},
	{
		id: "deepseek-chat",
		name: "DeepSeek Chat",
		api: "openai-completions",
		reasoning: false,
		input: ["text"],
		cost: { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
		compat: DEEPSEEK_COMPAT,
	},
];

function resolveDefaultBuiltinSkillsDir(): string {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 4; i++) {
		const candidate = join(dir, "skills");
		if (existsSync(candidate)) return candidate;
		dir = dirname(dir);
	}
	return fileURLToPath(new URL("../skills", import.meta.url));
}

/**
 * Register DeepSeek `openai-completions` compatibility (`requiresReasoningContentOnAssistantMessages: true`)
 * and dynamically inject DPAPI-decrypted API key into `pi` provider registry without writing plaintext `auth.json`.
 */
export function registerDeepSeekCompatIfNeeded(
	pi: ExtensionAPI,
	main: MainModelConfig,
	credentialStore?: CredentialStore,
): boolean {
	const dpapiKey = main.credentialRef ? credentialStore?.get(main.credentialRef) : undefined;

	if (main.provider !== "deepseek") {
		if (dpapiKey) {
			pi.registerProvider(main.provider, {
				...(main.baseUrl ? { baseUrl: main.baseUrl } : {}),
				apiKey: dpapiKey,
			});
			return true;
		}
		return false;
	}

	const needsCustomModel = !BUILTIN_DEEPSEEK_MODEL_IDS.has(main.model);
	const needsCustomBaseUrl = main.baseUrl !== undefined;
	if (!needsCustomModel && !needsCustomBaseUrl) {
		if (dpapiKey) {
			pi.registerProvider("deepseek", { apiKey: dpapiKey });
			return true;
		}
		return false;
	}

	const models: ChatProviderModelConfig[] = DEEPSEEK_BASE_MODELS.map((model) => ({ ...model }));
	if (!models.some((model) => model.id === main.model)) {
		models.push({
			id: main.model,
			name: main.model,
			api: "openai-completions",
			reasoning: main.thinking !== "off",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 32768,
			compat: DEEPSEEK_COMPAT,
		});
	}

	pi.registerProvider("deepseek", {
		name: "DeepSeek",
		baseUrl: main.baseUrl ?? "https://api.deepseek.com",
		...(dpapiKey ? { apiKey: dpapiKey } : {}),
		api: "openai-completions",
		models,
	});
	return true;
}

/** Create the inline extension wired with the resolved assistant runtime. */
export function createPersonalAssistantExtension(
	runtime: AssistantRuntime,
	options?: AssistantExtensionOptions,
): InlineExtension {
	return {
		name: "personal-assistant",
		factory: (pi: ExtensionAPI) => {
			attachAssistantExtension(pi, runtime, options);
		},
	};
}

/** Attach all M1-M3 (`1A + [1B]`), Chapter 4 governance/security/MCP, and downstream M4-M9 modules onto `pi`. */
export function attachAssistantExtension(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	options?: AssistantExtensionOptions,
): AttachedAssistantModules {
	const builtinSkillsDir = options?.builtinSkillsDir ?? resolveDefaultBuiltinSkillsDir();
	const configManager = runtime.configManager ?? new LayeredConfigManager(runtime.config);
	runtime.configManager = configManager;

	// -------------------------------------------------------------------------
	// 1. M1 Foundation: DPAPI Credentials, Writer Lock, StateDB, SharedOllama, ModelRouter
	// -------------------------------------------------------------------------
	const credentialStore =
		options?.credentialStore ??
		runtime.credentialStore ??
		new CredentialStore({ filePath: runtime.config.credentialsPath });
	runtime.credentialStore = credentialStore;

	const writerLock =
		options?.writerLock ??
		runtime.writerLock ??
		new WorkspaceWriterLock({ lockFilePath: runtime.workspace.writerLockFile });
	runtime.writerLock = writerLock;

	const stateDb = options?.stateDb ?? runtime.stateDb ?? new StateDatabase(runtime.workspace.stateDbPath);
	runtime.stateDb = stateDb;

	const ollamaClient =
		options?.ollamaClient ??
		runtime.ollamaClient ??
		new SharedOllamaClient(runtime.config.models.ollama, {
			transport: options?.ollamaTransport,
		});
	runtime.ollamaClient = ollamaClient;

	attachCredentialsCommand(pi, credentialStore, {
		onCredentialUpdated: (ref) => {
			if (runtime.config.models.main.credentialRef && ref === runtime.config.models.main.credentialRef) {
				registerDeepSeekCompatIfNeeded(pi, runtime.config.models.main, credentialStore);
			}
		},
	});
	attachMigrateCommand(pi, runtime);
	const modelRouter = attachModelRouterModule(pi, runtime);
	registerDeepSeekCompatIfNeeded(pi, runtime.config.models.main, credentialStore);

	// Safe Diagnostic Mode Guard (`CONFIG_INVALID`): block normal user chat turns while keeping `/doctor` & `/setup` open!
	pi.on("input", (event, ctx) => {
		if (!runtime.configDiagnosticError) {
			return { action: "continue" };
		}
		const trimmed = event.text.trim();
		if (trimmed.startsWith("/doctor") || trimmed.startsWith("/setup") || trimmed.startsWith("/credentials")) {
			return { action: "continue" };
		}
		const errMsg = `[CONFIG_INVALID 安全诊断模式] 配置文件校验未通过，已阻断普通对话请求：\n${runtime.configDiagnosticError.message}\n请先修正配置文件，或运行 /doctor 查看诊断详情、运行 /setup 初始化。`;
		if (ctx.hasUI) {
			ctx.ui.notify(errMsg, "error");
		} else {
			console.error(errMsg);
		}
		return { action: "handled" };
	});

	// Dynamic per-session `projectIdentity`, branch taint, single-turn external flag & security coordinators
	let currentProjectIdentity: ProjectIdentity = computeProjectIdentity(process.cwd(), runtime.workspace.root);
	let currentReadOnlyBanner: string | undefined;
	let turnHasExternalSource = false;
	let pendingCacheRebuildReason: "tool_activation" | "thinking_toggle" | "compaction" | undefined;
	const sessionModifiedScripts = new Set<string>();
	const sessionGeneratedArtifacts = new Set<string>();

	const taintTracker = new BranchTaintTracker();
	const toolIdempotency = new ToolIdempotencyCoordinator(stateDb);
	const sidecarBreaker = new SidecarCircuitBreaker(options?.sidecar?.maxConsecutiveRejections);
	const sidecarCache = new SidecarVerdictCache();
	const scriptExemptions = new RunScriptExemptionStore();
	const sharedSidecarReviewer = options?.sidecar?.reviewer ?? createSharedClientSidecarReviewer(ollamaClient);

	let taskRunManagerRef: TaskRunManager | undefined;
	let mcpManagerRef: McpLifecycleManager | undefined;
	let toolSearchHandle:
		| {
				removeFromPool: (toolNames: readonly string[]) => void;
				resetSession: () => void;
				getActivatedCount: () => number;
		  }
		| undefined;

	const getActiveRunId = () => taskRunManagerRef?.getActiveRun()?.runId;

	const markTainted = (source: string, reason?: string) => {
		turnHasExternalSource = true;
		taintTracker.markTainted(pi, source, reason);
		const active = taskRunManagerRef?.getActiveRun();
		if (active) {
			taskRunManagerRef?.markTainted(active.runId, source);
		}
	};

	const onWaitStateChange = (state: "waiting_for_approval" | "waiting_for_input" | "running", _reason: string) => {
		const active = taskRunManagerRef?.getActiveRun();
		if (!active || isTerminalTaskRunStatus(active.status)) return;
		try {
			if (state === "waiting_for_approval") {
				taskRunManagerRef?.enterApprovalWait(active.runId);
			} else if (state === "running") {
				taskRunManagerRef?.resumeFromApprovalWait(active.runId);
			} else if (state === "waiting_for_input") {
				taskRunManagerRef?.markHumanInputRequested(active.runId);
			}
		} catch {
			// Ignore no-op state transitions
		}
	};

	const onSecurityBreakerTripped = (runId: string | undefined, reasons: string[]) => {
		const target = runId ?? taskRunManagerRef?.getActiveRun()?.runId;
		const active = taskRunManagerRef?.getActiveRun();
		if (target && active && active.runId === target && !isTerminalTaskRunStatus(active.status)) {
			try {
				taskRunManagerRef?.transition(target, "failed", {
					endReason: "security_blocked",
					reason: `连续安全硬阻断触发熔断：${reasons.join("；")}`,
				});
			} catch {
				// Ignore terminal transition errors
			}
		}
	};

	// -------------------------------------------------------------------------
	// 2. HITL Audit & Non-blocking `request_human_input` + Unified Command Security Pipeline
	// -------------------------------------------------------------------------
	const hitlStore = attachHitlTools(pi, runtime, {
		stateDb,
		getActiveRunId,
		onWaitStateChange,
		onHeadlessAskDenied: (question) => {
			const active = taskRunManagerRef?.getActiveRun();
			if (active && !isTerminalTaskRunStatus(active.status)) {
				try {
					taskRunManagerRef?.transition(active.runId, "partially_completed", {
						endReason: "headless_approval_denied",
						reason: `Headless 模式下 request_human_input 被拒：${question}`,
					});
				} catch {
					// Ignore already terminal runs
				}
			}
		},
	});
	runtime.hitlStore = hitlStore;

	let dockerExecutorRef: DockerSandboxExecutor | undefined;
	const controlledCommandRunner = (req: {
		command: string;
		cwd: string;
		timeoutMs?: number;
		allowNetwork?: boolean;
		triggerSource: string;
		toolCallId?: string;
		signal?: AbortSignal;
		ctx?: Parameters<Parameters<ExtensionAPI["registerTool"]>[0]["execute"]>[4];
	}) =>
		runControlledCommand(req, {
			config: runtime.config,
			workspace: runtime.workspace,
			hitlStore,
			sidecarReviewer: sharedSidecarReviewer,
			sidecarCache,
			securityBreaker: sidecarBreaker,
			scriptExemptions,
			dockerExecutor: dockerExecutorRef,
			getActiveRunId,
			isTainted: () => taintTracker.isTainted(),
			markTainted,
			wasScriptModifiedInSession: (normPath) => sessionModifiedScripts.has(normPath),
			onWaitStateChange: (state, reason) => onWaitStateChange(state, reason),
			onSecurityBreakerTripped,
			hostProcessRunner: options?.hostProcessRunner,
		});

	// -------------------------------------------------------------------------
	// 3. M2 Merged `todo` + M1 `TaskRun` Unified State Machine
	// -------------------------------------------------------------------------
	const defaultVerifyCmdExecutor: VerifyCmdExecutor = async (command, verifyOpts) => {
		if (!verifyOpts.hasUI && !verifyOpts.dockerSandboxEnabled) {
			return {
				exitCode: 126,
				output: "SANDBOX_UNAVAILABLE：Headless 模式禁止在宿主机降级态运行 verify_cmd。",
				headlessDenied: true,
				securityBlocked: true,
			};
		}
		const res = await controlledCommandRunner({
			command,
			cwd: verifyOpts.cwd,
			timeoutMs: verifyOpts.timeoutMs,
			triggerSource: verifyOpts.todoId ? `todo.verify_cmd:${verifyOpts.todoId}` : "todo.verify_cmd",
			signal: verifyOpts.signal,
		});
		return {
			exitCode: res.exitCode ?? (res.ok ? 0 : 1),
			output: res.output,
			timedOut: res.timedOut,
			aborted: res.aborted,
			rejectedByUser: res.rejectedByUser,
			securityBlocked: res.securityBlocked,
			headlessDenied: res.headlessDenied,
		};
	};

	const todoStore = attachTodoModule(pi, runtime, {
		verifyExecutor: options?.verifyCmdExecutor ?? defaultVerifyCmdExecutor,
		onTaskBound: (newTaskId) => {
			const active = taskRunManagerRef?.getActiveRun();
			if (active) {
				taskRunManagerRef?.bindTaskId(active.runId, newTaskId);
			}
		},
	});

	const taskRunManager = attachTaskRunModule(pi, {
		stateDb,
		getTodos: () => todoStore.getItems(),
		getBudgetLimits: () => ({
			maxIterations: runtime.config.runtime.maxIterations,
			maxDurationMs: runtime.config.runtime.maxDurationSec * 1000,
			maxTokensPerRun: runtime.config.runtime.maxTokensPerRun,
			maxCostCnyPerRun: runtime.config.runtime.maxCostCnyPerRun,
		}),
		estimateTurnCostCny: (assistant) => {
			const inputTokens = assistant.usage?.input ?? 0;
			const outputTokens = assistant.usage?.output ?? 0;
			const cacheReadTokens = assistant.usage?.cacheRead ?? 0;
			const costCny = modelRouter.estimateCostCny(assistant.model || runtime.config.models.primary.modelId, {
				inputTokens,
				outputTokens,
				cacheReadTokens,
			});
			return {
				tokens: inputTokens + outputTokens + cacheReadTokens,
				costCny,
			};
		},
		onForegroundStreamChange: (streaming) => {
			modelRouter.asyncCoordinator.setForegroundStreaming(streaming);
		},
	});
	taskRunManagerRef = taskRunManager;
	runtime.taskRunManager = taskRunManager;

	const idempotencyLedger = new SideEffectIdempotencyLedger(
		join(runtime.workspace.stateDir, "idempotency-ledger.jsonl"),
	);

	// M5 resilience (feeds abnormal exit guard into M1/M3 lifecycle)
	const resilience = attachResilienceModule(pi, {
		...options?.resilience,
		idempotencyLedger,
		onMainModelFailure: (errMsg) => {
			const active = taskRunManager.getActiveRun();
			if (active && !isTerminalTaskRunStatus(active.status)) {
				const hasCompleted = todoStore.getItems().some((t) => t.status === "completed");
				taskRunManager.transition(active.runId, hasCompleted ? "partially_completed" : "failed", {
					endReason: hasCompleted ? "incomplete_todo" : "model_error",
					reason: errMsg,
				});
			}
		},
	});

	// -------------------------------------------------------------------------
	// 4. M3 Dual-Layer Memory (M1 Profile + M2 Episodic Events + `memory_index.sqlite`)
	// -------------------------------------------------------------------------
	const profileStore = new ProfileStore({
		profileDir: runtime.workspace.profileDir,
		archiveDir: runtime.workspace.profileArchiveDir,
		suppressedFile: runtime.workspace.suppressedFile,
	});
	const candidatePool = new ProfileCandidatePool(stateDb);
	const eventStore = new EventStore(runtime.workspace.eventsDir);
	const memoryIndexDb =
		options?.memoryIndexDb ??
		new MemoryIndexDatabase(runtime.workspace.memoryIndexDbPath, {
			embeddingModel: runtime.config.models.ollama.embeddingModel,
			queryEmbedFn: (text) => ollamaClient.embedQuery(text),
			batchEmbedFn: (texts) => ollamaClient.embedBackgroundBatch(texts),
		});

	let intentRouterRef: AttachedIntentRouterController | undefined;
	const profileMerger = new ProfileMerger({
		profileStore,
		stateDb,
		candidatePool,
		writerLock,
		knowledgeDir: runtime.workspace.knowledgeDir,
		suppressedVectorBackend: memoryIndexDb,
		onImplicitCorrectionUndo: (mut) => {
			intentRouterRef?.telemetry.recordBadCase({
				reason: "memory_undo_implicit_correction",
				sessionId: mut.sourceSessionId ?? "unknown",
				note: `undone mutation ${mut.mutationId} (${mut.slotKey})`,
			});
		},
	});

	const distillCoordinator = new MemoryDistillCoordinator({
		stateDb,
		writerLock,
		eventStore,
		memoryIndexDb,
		profileMerger,
		sessionsDir: runtime.workspace.sessionsDir,
		knowledgeDir: runtime.workspace.knowledgeDir,
		asyncCoordinator: modelRouter.asyncCoordinator,
		invokeM1Extractor:
			options?.m1ExtractorLlm ??
			createCloudM1ProfileExtractor({ modelRouter, credentialStore, config: runtime.config }),
		invokeM2Distiller:
			options?.m2DistillerLlm ??
			createCloudM2EpisodeDistiller({ modelRouter, credentialStore, config: runtime.config }),
	});

	// -------------------------------------------------------------------------
	// 5. M2 Context Engineering, 4-Step Input Pipeline, `[1B]` Intent Router & C1/C2 Compaction
	// -------------------------------------------------------------------------
	const sourceIndexStore = new SourceIndexStore();
	const fileStateTracker = attachFileStateTrackerModule(pi, runtime);
	const undoEditStore = attachUndoEditModule(pi, runtime);

	const projectContext = attachProjectContextModule(pi, runtime, {
		builtinSkillsDir,
	});

	const inputPipeline = attachInputPipelineModule(pi, runtime, {
		getCustomTemplateNames: () => new Set(projectContext.templates.map((t) => t.name)),
		isPrimaryModelImageCapable: () => runtime.config.models.primary.modelId === "deepseek-flash",
		isVisionToolConfigured: () =>
			Boolean(runtime.config.models.vision?.modelId || runtime.config.models.vision?.model),
		onSpilledPasteRead: (artifactPath) => {
			markTainted(`spilled_paste:${artifactPath}`, "超长粘贴落盘内容回读");
		},
	});

	const intentRouter = attachIntentRouterModule(pi, runtime, {
		ollamaClient,
		stateDb,
		getTurnEntryState: () => inputPipeline.getLatestTurnState(),
	});
	intentRouterRef = intentRouter;

	// Subscribe `[1B]` `intent:async:memory_write` to immediately enqueue single-turn M1 extraction when signaled!
	intentRouter.dispatcher.onAsyncMemoryWrite((envelope) => {
		if (!stateDb.isMemoryEnabled() || envelope.untrustedExternalInput) return;
		if (envelope.memorySignal.hasProfileWriteSignal && envelope.userEntryId) {
			stateDb.enqueueDistillJob({
				jobId: `job-${envelope.turnId}`,
				sessionId: envelope.sessionId,
				startEntryId: envelope.userEntryId,
				endEntryId: envelope.userEntryId,
				jobType: "profile_extract",
			});
			void distillCoordinator.drainQueue({ maxJobs: 2 }).catch(() => undefined);
		}
	});

	let lastIntentEnvelope: IntentEnvelope | undefined;
	const systemPrompt = attachSystemPromptModule(pi, runtime, {
		getSessionLockedSnapshot: () => configManager.getSessionLockedSnapshot(),
		isMemoryEnabled: () => stateDb.isMemoryEnabled(),
		compileUserProfile: (maxTokens) => {
			profileStore.refreshIfModified();
			return profileStore.compileFrozenUserProfile(maxTokens).rendered;
		},
		compileMemoryToc: (projectKey, maxItems, maxTokens) =>
			memoryIndexDb.compileMemoryToc(projectKey, maxItems, maxTokens),
		getProjectKey: () => currentProjectIdentity.projectKey,
		getFrozenAgentsMd: () => projectContext.getFrozenContext(),
		getResolvedSkills: () => projectContext.getResolvedSkills(),
		getMcpCapabilityCatalog: () => mcpManagerRef?.compileCompactCapabilityCatalog() ?? "",
	});

	const toolStats = attachStatusBarModule(pi, runtime, todoStore, {
		getActiveTaskRun: () => taskRunManager.getActiveRun(),
		getTaintState: () => taintTracker.getSnapshot(),
		getActiveSkills: () => projectContext.activeSkills.getAll(),
		getNewlyDriftedFiles: () => fileStateTracker.detectNewlyDriftedFiles(),
		getIntentStatus: () => intentRouter.getCurrentStatusBadge(),
		getMemoryReadOnlyBanner: () => currentReadOnlyBanner,
		collectSyncBarrierFragments: async () => {
			const state = inputPipeline.getLatestTurnState();
			if (state.commandKind === "system_slash") return [];
			const active = taskRunManager.getActiveRun();
			const evalRes = await intentRouter.evaluateTurnBarrier({
				sessionId: active?.sessionId ?? "active",
				promptText: state.rawUserText,
			});
			lastIntentEnvelope = evalRes.envelope;
			if (evalRes.envelope.untrustedExternalInput) {
				markTainted("untrusted_user_paste", "用户本轮粘贴了不可信外部文本");
			}
			return evalRes.syncStatusFragments;
		},
	});

	const compactionCtrl = attachCompactionModule(pi, runtime, todoStore, {
		...options?.compaction,
		summarizer: options?.c2Summarizer ?? options?.compaction?.summarizer,
		sourceIndexStore,
		getActiveSkills: () => projectContext.activeSkills.getAll(),
		getContextWindowTokens: () => runtime.config.models.primary.contextWindow,
		onBeforeC2CompactEnqueueDistill: (sessionId, branchEntries) => {
			pendingCacheRebuildReason = "compaction";
			distillCoordinator.enqueueSessionBranchSlices(sessionId, branchEntries);
		},
	});

	attachSessionCommand(pi, runtime, {
		stateDb,
		undoStore: undoEditStore,
		getProjectKey: () => currentProjectIdentity.projectKey,
		getProjectLabel: () => currentProjectIdentity.projectLabel,
		onArchiveFlushDistill: (sessionId, sessionFilePath) => {
			try {
				const raw = readFileSync(sessionFilePath, "utf8");
				const entries = parseSessionEntries(raw).filter(
					(e): e is Exclude<typeof e, { type: "session" }> => e.type !== "session",
				);
				distillCoordinator.enqueueSessionBranchSlices(sessionId, entries);
			} catch {
				// Ignore unreadable session file on archive
			}
		},
		countAffectedM2Cards: (sessionId) => memoryIndexDb.findCardIdsReferencingSession(sessionId),
	});

	// -------------------------------------------------------------------------
	// 6. M3 Hybrid RAG, `profile_revoke`, `/memory`, `apply_note_changeset`, `PA-CTX-05`, `/setup`
	// -------------------------------------------------------------------------
	attachProfileRevokeTool(pi, {
		profileStore,
		profileMerger,
		stateDb,
		isCurrentTurnTaintedOrUntrusted: () =>
			Boolean(
				taintTracker.isTainted() ||
					taskRunManager.getActiveRun()?.tainted ||
					intentRouter.getLatestTurnUntrustedExternalInput(),
			),
	});

	const memoryControl = attachMemoryCommand(pi, {
		stateDb,
		writerLock,
		profileStore,
		profileMerger,
		eventStore,
		memoryIndexDb,
		distillCoordinator,
		knowledgeDir: runtime.workspace.knowledgeDir,
	});

	const rag = attachRagModule(pi, {
		config: runtime.config,
		workspace: runtime.workspace,
		ollamaClient,
		credentialStore,
		writerLock,
		sourceIndex: sourceIndexStore,
		memoryIndexDb,
		eventStore,
		profileStore,
		getCurrentProjectKey: () => currentProjectIdentity.projectKey,
		rerankInvoker: options?.rerankInvoker,
		ocrInvoker: options?.ocrInvoker,
		knowledgeDb: options?.knowledgeDb,
		ocrCache: options?.ocrCache,
		onExternalContentIngested: (source) => markTainted(source, "检索命中非受信任 raw_doc"),
	});

	const noteChangeset = attachNoteChangesetModule(pi, {
		workspace: runtime.workspace,
		knowledgeDb: rag.knowledgeDb,
		writerLock,
		sourceIndex: sourceIndexStore,
		approver: options?.noteChangesetApprover,
	});

	// Track written/edited/managed files for: knowledge immediate FTS5 sync, script-edit detection, and session artifact preview exemption
	pi.on("tool_result", (event, ctx) => {
		if (event.isError) return;
		if (event.toolName === "write" || event.toolName === "edit" || event.toolName === "fs_manage") {
			const rawPath = typeof event.input.path === "string" ? event.input.path : undefined;
			const rawNewPath =
				event.toolName === "fs_manage" && typeof event.input.newPath === "string" ? event.input.newPath : undefined;
			for (const candidate of [rawPath, rawNewPath]) {
				if (!candidate) continue;
				const abs = resolve(ctx.cwd, candidate);
				const norm = normalizeWindowsPath(abs);
				sessionGeneratedArtifacts.add(norm);
				if (SCRIPT_EXTENSIONS.has(extname(norm).toLowerCase())) {
					sessionModifiedScripts.add(norm);
				}
			}
			if (rawPath && writerLock.canWriteWorkspace()) {
				const absCandidate = join(ctx.cwd, rawPath);
				const classified =
					classifyWhitelistedKnowledgePath(runtime.workspace, rawPath) ??
					classifyWhitelistedKnowledgePath(runtime.workspace, absCandidate);
				if (classified) {
					void rag.knowledgeDb
						.syncSingleWrittenFileImmediate(runtime.workspace, classified.relPath)
						.catch(() => undefined);
				}
			}
		}
	});

	attachCitationVerifierModule(pi, {
		workspaceRoot: runtime.workspace.root,
		sourceIndexStore,
		getPdfPageCounts: () => rag.knowledgeDb.getPdfPageCountsMap(),
	});

	attachSetupCommand(pi, {
		getConfig: () => runtime.config,
		workspace: runtime.workspace,
		knowledgeDb: rag.knowledgeDb,
		ollamaClient,
		credentialStore,
		writerLock,
		ocrCache: rag.ocrCache,
	});

	// -------------------------------------------------------------------------
	// 7. Chapter 4 Tool Governance, Safe Discovery, Egress, MCP, Web, Visual, Host Ops & Downstream M4-M9
	// -------------------------------------------------------------------------
	registerSafeDiscoveryTools(pi, runtime, {
		onTaint: markTainted,
		onWaitStateChange: (state, reason) => onWaitStateChange(state, reason),
	});

	const egressGuard = attachEgressGuard(pi, runtime, {
		...options?.egress,
		hitlStore,
		taintTracker,
		getActiveRunId,
		getUserProfileSnapshot: () => {
			profileStore.refreshIfModified();
			return profileStore.compileFrozenUserProfile(runtime.config.context.userProfileMaxTokens).rendered;
		},
		getRecentUserInput: () => ({
			text: inputPipeline.getLatestTurnState().rawUserText,
			untrusted: intentRouter.getLatestTurnUntrustedExternalInput(),
		}),
		onSecurityBreakerTripped,
	});

	const toolGovernance = attachToolGovernanceModule(pi, runtime, {
		hasMcpServers: () => mcpManagerRef?.hasAuthorizedMcpServers() ?? false,
		onToolDisabled: (name) => toolSearchHandle?.removeFromPool([name]),
	});

	// Explicitly register downstream M5/M6 tools so Default-Deny does not block them
	toolGovernance.register({
		name: "generate_html_report",
		version: "1.0.0",
		scope: "workspace:write",
		purpose: "生成单文件自包含交互式 HTML 报告产物",
		phase: "1A",
		parametersSchema: { type: "object", properties: { output_path: { type: "string" }, title: { type: "string" } } },
		baseRiskLevel: "reversible_write",
		idempotencyMode: "state_check",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "sequential",
		headlessPolicy: "允许（写边界校验）",
		taintSource: "否",
	});
	toolGovernance.register({
		name: "monitor_shell",
		version: "1.0.0",
		scope: "sandbox:monitor",
		purpose: "管理后台长时任务监控与生命周期",
		phase: "1A",
		parametersSchema: { type: "object", properties: { action: { type: "string" } } },
		baseRiskLevel: "high_impact",
		idempotencyMode: "ledger_only",
		allowDisable: true,
		sidecarPolicy: "skip",
		executionMode: "sequential",
		headlessPolicy: "拒（需人工确认）",
		taintSource: "输出可能含不可信日志",
	});

	const mcpManager = attachMcpLifecycleModule(pi, runtime, toolGovernance, {
		...options?.mcp,
		stateDb,
		credentialStore,
		hitlStore,
		onTaint: markTainted,
		onToolRemovedFromSearchPool: (names) => toolSearchHandle?.removeFromPool(names),
		onDriftAlert: (_server, msg) => {
			if (msg.includes("SECURITY_BLOCKED")) {
				onSecurityBreakerTripped(getActiveRunId(), [msg]);
			}
		},
	});
	mcpManagerRef = mcpManager;

	if (mcpManager.hasAuthorizedMcpServers()) {
		toolSearchHandle = attachToolSearchTool(pi, {
			getCandidates: () => mcpManager.getSearchableToolDocuments(),
			isToolEnabled: (name) => toolGovernance.isEnabled(name),
			getActiveRunId,
			onToolsActivated: () => {
				pendingCacheRebuildReason = "tool_activation";
			},
		});
	}

	attachWebTools(pi, runtime, {
		...options?.web,
		egressGuard,
		hitlStore,
		sourceIndex: sourceIndexStore,
		isTainted: () => taintTracker.isTainted(),
		onExternalContentIngested: (source) => markTainted(source, "web 外部不可信内容"),
		onInboxFileSaved: (absPath, relPath) => {
			if (writerLock.canWriteWorkspace()) {
				void rag.knowledgeDb
					.syncSingleWrittenFileImmediate(runtime.workspace, relPath || absPath)
					.catch(() => undefined);
			}
		},
	});

	attachVisualTool(pi, runtime, {
		...options?.visual,
		sourceIndex: sourceIndexStore,
		onExternalContentIngested: (source) => markTainted(source, "analyze_visual 提取内容"),
	});

	const pathPolicy = attachPathGuard(pi, runtime, {
		authorizedTaskDirs: options?.authorizedTaskDirs,
		hitlStore,
		securityBreaker: sidecarBreaker,
		getActiveRunId,
		onTaint: markTainted,
		onWaitStateChange: (state, reason) => onWaitStateChange(state, reason),
		onSecurityBreakerTripped,
	});

	attachHostOpsTools(pi, runtime, {
		...options?.hostOps,
		authorizedTaskDirs: options?.authorizedTaskDirs,
		policy: pathPolicy,
		undoStore: undoEditStore,
		hitlStore,
		egressGuard,
		getActiveRunId,
		isTainted: () => taintTracker.isTainted(),
		markTainted,
		isSessionGeneratedArtifact: (normPath) => sessionGeneratedArtifacts.has(normPath),
		onWaitStateChange: (state, reason) => onWaitStateChange(state, reason),
	});

	const backupStore = attachRollbackGuard(pi, runtime, {
		...options?.rollback,
		policy: pathPolicy,
		idempotencyLedger,
		getActiveRunId,
	});

	attachSidecarSecurityGuard(pi, runtime, hitlStore, {
		...options?.sidecar,
		reviewer: sharedSidecarReviewer,
		getActiveRunId,
		isTainted: () => taintTracker.isTainted(),
		onSecurityBreakerTripped,
	});

	const userHookRunner = attachUserHooksModule(pi, runtime, options?.userHookExecutor);

	const dockerExecutor = attachDockerSandboxTool(pi, runtime, hitlStore, {
		...options?.dockerSandbox,
		controlledCommandRunner,
	});
	dockerExecutorRef = dockerExecutor;
	attachHtmlReportTool(pi);

	// -------------------------------------------------------------------------
	// 8. Session Lifecycle (`session_start` dynamic project_key + taint replay + idempotency convergence + `session_shutdown`)
	// -------------------------------------------------------------------------
	let activeLeasedSessionId: string | undefined;

	const backfillEgressFingerprints = () => {
		const sources: Array<{ label: string; content: string }> = [];
		const profileText = profileStore.compileFrozenUserProfile(runtime.config.context.userProfileMaxTokens).rendered;
		if (profileText) sources.push({ label: "<user_profile>", content: profileText });
		const activeCards = memoryIndexDb.listCards().slice(0, 20);
		for (const card of activeCards) {
			sources.push({ label: `memory:${card.rootId}`, content: `${card.topic}\n${card.summary}` });
		}
		if (sources.length > 0) {
			egressGuard.backfillFromSources(sources);
		}
	};

	pi.on("session_start", (event, ctx) => {
		currentProjectIdentity = computeProjectIdentity(ctx.cwd, runtime.workspace.root);
		configManager.freezeSessionSnapshot();

		// Replay branch-sticky taint state & converge crashed tool idempotency rows
		taintTracker.replayFromBranch(ctx.sessionManager.getBranch());
		toolIdempotency.convergeInFlightOnStartup();
		sidecarBreaker.reset();
		sidecarCache.clearAll();
		sessionModifiedScripts.clear();
		sessionGeneratedArtifacts.clear();
		pendingCacheRebuildReason = undefined;
		turnHasExternalSource = false;
		backfillEgressFingerprints();

		// Acquire or passively take over `state/writer.lock`
		const lockRes = writerLock.acquireOrPassiveTakeover();
		currentReadOnlyBanner = lockRes.kind === "readonly" ? lockRes.statusBanner : undefined;

		const sessionId = ctx.sessionManager.getSessionId();
		if (activeLeasedSessionId && activeLeasedSessionId !== sessionId) {
			stateDb.unregisterActiveSessionLease(activeLeasedSessionId, process.pid);
		}
		activeLeasedSessionId = sessionId;

		stateDb.upsertSession({
			sessionId,
			projectKey: currentProjectIdentity.projectKey,
			projectLabel: currentProjectIdentity.projectLabel,
		});
		stateDb.registerActiveSessionLease(sessionId, process.pid, getCurrentProcessStartedAt());

		// Inherit M1 & M2 `distill_watermarks` on `/fork` so shared ancestor turns are NEVER re-counted in `distinct_sessions`!
		if (event.reason === "fork" && event.previousSessionFile) {
			const parentId = extractSessionIdFromFile(event.previousSessionFile);
			if (parentId && parentId !== sessionId) {
				stateDb.inheritWatermarksOnFork(parentId, sessionId);
			}
		}

		if (ctx.hasUI) {
			const enabledCount = Object.values(runtime.config.flags).filter(Boolean).length;
			const roTag = currentReadOnlyBanner ? " | RO" : "";
			ctx.ui.setStatus(
				"personal-assistant",
				`assistant | ${runtime.config.models.primary.provider}/${runtime.config.models.primary.modelId} | flags ${enabledCount}/6${roTag}`,
			);
			if (currentReadOnlyBanner) {
				ctx.ui.notify(currentReadOnlyBanner, "warning");
			}
			for (const corrupted of profileStore.getCorruptedSlots()) {
				ctx.ui.notify(corrupted.error.message, "warning");
			}
		}

		// Launch non-blocking startup tasks (skipped when `disableBackgroundStartupTasks` is true in deterministic unit tests)
		if (!options?.disableBackgroundStartupTasks && !runtime.configDiagnosticError) {
			void ollamaClient.warmupQwenBackground().catch(() => undefined);
			if (lockRes.kind === "writer") {
				void rag.knowledgeDb
					.syncWorkspaceIndex(runtime.workspace, { mode: "session_start", ocrCache: rag.ocrCache })
					.catch(() => undefined);
				setTimeout(() => {
					try {
						distillCoordinator.scanMissedSessionsOnStartup({ currentSessionId: sessionId });
						void distillCoordinator.drainQueue({ maxJobs: 5 }).catch(() => undefined);
					} catch {
						// Never crash TUI from background patrol
					}
				}, 200).unref?.();
			}
		}
	});

	pi.on("session_tree", (_event, ctx) => {
		taintTracker.replayFromBranch(ctx.sessionManager.getBranch());
		backfillEgressFingerprints();
	});

	// Record `turn_meta` with TRUE single-turn `hasExternalSource` (NOT sticky branch taint!) + `assistantEntryId`
	pi.on("turn_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const sessionId = ctx.sessionManager.getSessionId();
		const branch = ctx.sessionManager.getBranch();
		const userEntryId = getLatestBranchUserEntryId(branch);
		const assistantEntryId = [...branch]
			.reverse()
			.find((e) => e.type === "message" && e.message.role === "assistant")?.id;
		const envelope = lastIntentEnvelope;
		lastIntentEnvelope = undefined;

		const singleTurnHasExternalSource = turnHasExternalSource;
		turnHasExternalSource = false;

		pi.appendEntry("turn_meta", {
			userEntryId,
			assistantEntryId,
			hasExternalSource: singleTurnHasExternalSource,
			untrustedExternalInput: intentRouter.getLatestTurnUntrustedExternalInput(),
			timestamp: new Date().toISOString(),
		});

		if (!userEntryId || !stateDb.isMemoryEnabled()) return;
		if (envelope?.routeMode === "llm_evaluated" && !envelope.memorySignal.hasProfileWriteSignal) {
			stateDb.upsertWatermark({
				sessionId,
				pipeline: "m1_profile",
				branchLeafId: userEntryId,
				reviewedEntries: [userEntryId],
			});
			return;
		}
		if (!intentRouter.getLatestTurnUntrustedExternalInput()) {
			stateDb.enqueueDistillJob({
				jobId: generateUlid("job"),
				sessionId,
				startEntryId: userEntryId,
				endEntryId: userEntryId,
				jobType: "profile_extract",
			});
		}
	});

	pi.on("agent_end", () => {
		modelRouter.asyncCoordinator.setForegroundStreaming(false);
		if (writerLock.canWriteWorkspace() && !options?.disableBackgroundStartupTasks) {
			void distillCoordinator.drainQueue({ maxJobs: 2 }).catch(() => undefined);
		}
	});

	pi.on("session_shutdown", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const branch = ctx.sessionManager.getBranch();

		// ALL shutdown reasons (`new`, `resume`, `fork`, `reload`, `quit`) enqueue current session M1/M2 delta!
		if (!resilience.abnormalExit.isAbnormal()) {
			try {
				distillCoordinator.enqueueSessionBranchSlices(sessionId, branch);
			} catch {
				// Best-effort enqueue on shutdown
			}
		}

		stateDb.unregisterActiveSessionLease(sessionId, process.pid);
		if (activeLeasedSessionId === sessionId) {
			activeLeasedSessionId = undefined;
		}

		// ONLY `reason === "quit"` (or `"signal"`) unloads Ollama VRAM (`keep_alive: 0`) and releases `state/writer.lock`!
		const rawReason = String(event.reason);
		if (rawReason === "quit" || rawReason === "signal") {
			await ollamaClient.unloadOnShutdown(rawReason);
			writerLock.releaseOnShutdown(rawReason);
			rag.knowledgeDb.close();
			memoryIndexDb.close();
			stateDb.close();
		} else if (writerLock.canWriteWorkspace() && !options?.disableBackgroundStartupTasks) {
			void distillCoordinator.drainQueue({ maxJobs: 4 }).catch(() => undefined);
		}
	});

	pi.registerCommand("assistant-status", {
		description: "显示个人助理四区工作区路径、模型路由、写锁角色与特性开关状态",
		handler: async (_args, ctx) => {
			const lines = formatAssistantStatus(runtime);
			if (ctx.hasUI) {
				ctx.ui.notify(lines.join("\n"), "info");
			} else {
				console.log(lines.join("\n"));
			}
		},
	});

	// -------------------------------------------------------------------------
	// 9. Doctor, Promote Skill, Async Monitor, Recovery, Cost, Trace, Retention, Feedback, Evolve
	// -------------------------------------------------------------------------
	attachDoctorCommand(
		pi,
		() => ({
			config: runtime.config,
			workspace: runtime.workspace,
			configDiagnosticError: runtime.configDiagnosticError,
			credentialStore,
			ollamaClient,
			writerLock,
			stateDb,
			knowledgeDb: rag.knowledgeDb,
			memoryIndexDb,
			profileStore,
			toolGovernance,
			getStaticPrefixBreakdown: () => systemPrompt.getBreakdown(),
		}),
		{ ...options?.doctor, credentialStore, ollamaClient, toolGovernance },
	);

	attachPromoteSkillCommand(pi, runtime, hitlStore);

	const sessionAsync = attachSessionAsyncModule(pi);
	const shellMonitor = attachMonitorShellTool(pi, runtime, dockerExecutor, hitlStore, options?.monitorShell);
	const taskRecovery = attachTaskRecoveryModule(pi, runtime, {
		taskRunManager,
		todoStore,
		idempotencyLedger,
		getActiveEphemeralContainers: () =>
			shellMonitor
				.listJobs()
				.filter((j) => j.status === "running")
				.map((j) => j.containerName),
	});

	const costLedger = attachCostCommand(pi, runtime);
	const traceStore = attachTraceModule(pi, runtime, {
		...options?.trace,
		taskRunManager,
		hitlStore,
		costLedger,
		modelRouter,
		getTodos: () => todoStore.getItems(),
		getTaintState: () => taintTracker.getSnapshot(),
		consumeCacheRebuildReason: () => {
			const reason = pendingCacheRebuildReason;
			pendingCacheRebuildReason = undefined;
			return reason;
		},
	});
	attachRetentionCommand(pi, runtime);
	const feedbackStore = attachFeedbackCommand(pi, runtime);

	const evolveStateStore = attachEvolveModule(pi, runtime, {
		feedbackStore,
		hitlStore,
		traceStore,
	});

	return {
		configManager,
		credentialStore,
		ollamaClient,
		writerLock,
		stateDb,
		modelRouter,
		taskRunManager,
		todoStore,
		sourceIndexStore,
		fileStateTracker,
		undoEditStore,
		inputPipeline,
		intentRouter,
		projectContext,
		systemPrompt,
		toolStats,
		pinStore: compactionCtrl.pinStore,
		compactionBreaker: compactionCtrl.breaker,
		profileStore,
		candidatePool,
		profileMerger,
		eventStore,
		memoryIndexDb,
		distillCoordinator,
		memoryControl,
		rag,
		noteChangeset,
		toolGovernance,
		idempotencyLedger,
		toolIdempotency,
		taintTracker,
		scriptExemptions,
		hitlStore,
		mcpManager,
		egressGuard,
		pathPolicy,
		backupStore,
		sidecarBreaker,
		userHookRunner,
		dockerExecutor,
		resilience,
		sessionAsync,
		shellMonitor,
		taskRecovery,
		costLedger,
		traceStore,
		feedbackStore,
		evolveStateStore,
	};
}

/** Format a concise diagnostic summary of current runtime configuration. */
export function formatAssistantStatus(runtime: AssistantRuntime): string[] {
	const { config, workspace } = runtime;
	const { flags, models } = config;
	const writerStatus = runtime.writerLock ? (runtime.writerLock.isWriter() ? "writer" : "read-only") : "uninitialized";
	return [
		`Workspace: ${workspace.root} (lock=${writerStatus})`,
		`  evidence/sessions: ${workspace.sessionsDir}`,
		`  knowledge/notes:   ${workspace.notesDir}`,
		`  state/state.sqlite:${workspace.stateDbPath}`,
		`  index:             ${workspace.indexDir}`,
		`Primary Model: ${models.primary.provider}/${models.primary.modelId} (thinking=${models.primary.thinking})`,
		`Async Cloud:   ${models.asyncCloud.provider}/${models.asyncCloud.modelId}`,
		`Local Ollama:  ${models.ollama.baseUrl} (sidecar=${models.ollama.sidecarModel}, embed=${models.ollama.embeddingModel})`,
		`Optional Cloud: rerank=${models.rerank.enabled ? models.rerank.modelId : "off"}, vision=${models.vision?.modelId ?? models.vision?.model ?? "未配置"}, judge=${models.judge?.modelId ?? models.judge?.model ?? "未配置"}`,
		`Feature Flags: statusBar=${flags.statusBar}, c1Offload=${flags.c1Offload}, c2Compaction=${flags.c2Compaction}, reranker=${flags.reranker}, sidecar=${flags.sidecar}, dockerSandbox=${flags.dockerSandbox}`,
		`Profile Budget: <= ${DEFAULT_M1_PROFILE_BUDGET_TOKENS} Tokens`,
	];
}

function extractSessionIdFromFile(filePath: string): string | undefined {
	try {
		const raw = readFileSync(filePath, "utf8");
		const firstNl = raw.indexOf("\n");
		const firstLine = (firstNl >= 0 ? raw.slice(0, firstNl) : raw).trim();
		if (firstLine) {
			const header = JSON.parse(firstLine) as { type?: string; id?: string };
			if (header.type === "session" && typeof header.id === "string" && header.id) {
				return header.id;
			}
		}
	} catch {
		// Fall back to filename stem
	}
	return basename(filePath, ".jsonl") || undefined;
}

const defaultExtensionFactory: ExtensionFactory = (pi) => {
	const safe = loadAssistantConfigSafe();
	const config = safe.kind === "ok" ? safe.config : safe.fallbackConfig;
	const { paths } = initWorkspace(config.workspacePath);
	attachAssistantExtension(pi, {
		config,
		workspace: paths,
		configManager: safe.manager,
		...(safe.kind === "diagnostic_fallback" ? { configDiagnosticError: safe.error } : {}),
	});
};

export default defaultExtensionFactory;
