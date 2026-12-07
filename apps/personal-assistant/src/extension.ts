// Personal Assistant Extension bundle aggregating milestone modules onto pi's ExtensionAPI.

import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionFactory,
	InlineExtension,
	ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import { attachSessionAsyncModule, type SessionAsyncController } from "./async/session-async.ts";
import { attachTaskRecoveryModule, type TaskCheckpointStore } from "./async/task-recovery.ts";
import { attachCostCommand, type CostBudgetLedger } from "./commands/cost.ts";
import { attachCredentialsCommand } from "./commands/credentials.ts";
import { attachDoctorCommand, type RunDoctorOptions } from "./commands/doctor.ts";
import { attachEvolveModule } from "./commands/evolve.ts";
import { attachFeedbackCommand, type FeedbackStore } from "./commands/feedback.ts";
import { attachMemoryCommand, MemoryControlStore } from "./commands/memory.ts";
import { attachMigrateCommand } from "./commands/migrate.ts";
import { attachPromoteSkillCommand } from "./commands/promote-skill.ts";
import { attachRewindCommand } from "./commands/rewind.ts";
import { attachSessionCommand } from "./commands/session.ts";
import { attachSetupCommand } from "./commands/setup.ts";
import { type AssistantConfig, loadAssistantConfig, type MainModelConfig } from "./config.ts";
import { type AcceptanceCriteriaStore, attachAcceptanceCriteriaModule } from "./context/acceptance-criteria.ts";
import {
	type AttachCompactionOptions,
	attachCompactionModule,
	type CompactionCircuitBreaker,
	type PinStore,
} from "./context/compaction.ts";
import { attachProjectContextModule } from "./context/project-context.ts";
import { attachStatusBarModule, type ToolStatsTracker } from "./context/status-bar.ts";
import { attachSystemPromptModule } from "./context/system-prompt.ts";
import { attachTodoModule, type TodoStore } from "./context/todo.ts";
import type { EvolveStateStore } from "./evolve/signal-detector.ts";
import { attachUserHooksModule, type UserHookRunner, type UserHookScriptExecutor } from "./extensibility/user-hooks.ts";
import { attachMemoryEventModule, type EventStore } from "./memory/event-store.ts";
import { ProfileStore } from "./memory/profile-store.ts";
import { attachRetentionCommand } from "./observability/retention.ts";
import { type AttachTraceOptions, attachTraceModule, type TraceStore } from "./observability/trace-store.ts";
import { attachCitationVerifierModule } from "./rag/citation-verifier.ts";
import { type AttachedRagModule, type AttachRagOptions, attachRagModule } from "./rag/tools.ts";
import { attachModelRouterModule, type ModelRouter } from "./runtime/model-router.ts";
import { type AttachedResilience, attachResilienceModule, type ResilienceOptions } from "./runtime/resilience.ts";
import { attachTaskRunModule, isTerminalTaskRunStatus, type TaskRunManager } from "./runtime/task-run.ts";
import {
	type AttachDockerSandboxOptions,
	attachDockerSandboxTool,
	type DockerSandboxExecutor,
} from "./sandbox/docker-executor.ts";
import { CredentialStore } from "./secrets/credential-store.ts";
import { type AttachEgressGuardOptions, attachEgressGuard, type EgressGuard } from "./security/egress-guard.ts";
import { attachPathGuard, type PathBoundaryPolicy } from "./security/path-guard.ts";
import {
	attachRollbackGuard,
	type RollbackBackupStore,
	type RollbackGuardOptions,
	SideEffectIdempotencyLedger,
} from "./security/rollback-guard.ts";
import {
	type AttachSidecarOptions,
	attachSidecarSecurityGuard,
	type SidecarCircuitBreaker,
} from "./security/sidecar.ts";
import { attachHitlTools, type HitlAuditStore } from "./tools/hitl.ts";
import { attachHostOpsTools, type HostOpsOptions } from "./tools/host-ops.ts";
import { attachHtmlReportTool } from "./tools/html-report.ts";
import { type AttachMcpProxyOptions, attachMcpProxyTools, type LazyMcpProxy } from "./tools/mcp-proxy.ts";
import {
	type AttachMonitorShellOptions,
	attachMonitorShellTool,
	type BackgroundShellMonitor,
} from "./tools/monitor-shell.ts";
import { attachToolGovernanceModule, type ToolGovernanceRegistry } from "./tools/registry-governance.ts";
import { attachVisualTool, type VisualToolOptions } from "./tools/visual.ts";
import { attachWebTools, type WebToolsOptions } from "./tools/web.ts";
import { initWorkspace, type WorkspacePaths } from "./workspace.ts";

export interface AssistantRuntime {
	config: AssistantConfig;
	workspace: WorkspacePaths;
	credentialStore?: CredentialStore;
	taskRunManager?: TaskRunManager;
	hitlStore?: HitlAuditStore;
}

export interface AssistantExtensionOptions {
	credentialStore?: CredentialStore;
	compaction?: AttachCompactionOptions;
	rag?: AttachRagOptions;
	web?: WebToolsOptions;
	visual?: VisualToolOptions;
	mcp?: AttachMcpProxyOptions;
	egress?: AttachEgressGuardOptions;
	hostOps?: HostOpsOptions;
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
	credentialStore: CredentialStore;
	modelRouter: ModelRouter;
	taskRunManager: TaskRunManager;
	acceptanceCriteriaStore: AcceptanceCriteriaStore;
	todoStore: TodoStore;
	toolStats: ToolStatsTracker;
	pinStore: PinStore;
	compactionBreaker: CompactionCircuitBreaker;
	profileStore: ProfileStore;
	eventStore: EventStore;
	memoryControl: MemoryControlStore;
	rag: AttachedRagModule;
	toolGovernance: ToolGovernanceRegistry;
	idempotencyLedger: SideEffectIdempotencyLedger;
	hitlStore: HitlAuditStore;
	mcpProxy: LazyMcpProxy;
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
		cost: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0 },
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
		cost: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
		compat: DEEPSEEK_COMPAT,
	},
];

/**
 * Register DeepSeek custom model/baseUrl compatibility and/or inject DPAPI-decrypted main-model API key
 * into pi's provider runtime without overwriting ~/.pi/agent/auth.json resolution.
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

	// Only pass explicit apiKey when decrypted from DPAPI; otherwise omit apiKey so pi inherits
	// built-in deepseek auth (~/.pi/agent/auth.json + DEEPSEEK_API_KEY env var).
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

/** Attach all enabled milestone modules onto pi's ExtensionAPI. */
export function attachAssistantExtension(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	options?: AssistantExtensionOptions,
): AttachedAssistantModules {
	// M1: DPAPI credentials, schema /migrate, ModelRouter (/thinking), DeepSeek compatibility, status footer.
	const credentialStore = options?.credentialStore ?? runtime.credentialStore ?? new CredentialStore();
	runtime.credentialStore = credentialStore;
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

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		const enabledCount = Object.values(runtime.config.features).filter(Boolean).length;
		ctx.ui.setStatus(
			"personal-assistant",
			`assistant | ${runtime.config.models.main.provider}/${runtime.config.models.main.model} | flags ${enabledCount}/5`,
		);
	});

	pi.registerCommand("assistant-status", {
		description: "显示个人助理工作区路径、模型配置、可选外部后端与特性开关状态",
		handler: async (_args, ctx) => {
			const lines = formatAssistantStatus(runtime);
			if (ctx.hasUI) {
				ctx.ui.notify(lines.join("\n"), "info");
			} else {
				console.log(lines.join("\n"));
			}
		},
	});

	// M2 TODO & M1 TaskRun unified state machine + AcceptanceCriteria + M3 memory toggle control.
	const todoStore = attachTodoModule(pi, runtime);
	const taskRunManager = attachTaskRunModule(pi, { getTodos: () => todoStore.getItems() });
	runtime.taskRunManager = taskRunManager;
	const acceptanceCriteriaStore = attachAcceptanceCriteriaModule(pi, runtime, taskRunManager);
	const memoryControl = new MemoryControlStore(join(runtime.workspace.root, ".pi", "memory-control.json"));
	const idempotencyLedger = new SideEffectIdempotencyLedger(
		join(runtime.workspace.root, ".pi", "idempotency-ledger.jsonl"),
	);

	// M5 resilience (initialized early so shutdown death-spiral guard feeds into M3 EventStore and TaskRun).
	const resilience = attachResilienceModule(pi, {
		...options?.resilience,
		idempotencyLedger,
		onMainModelFailure: (errMsg) => {
			const active = taskRunManager.getActiveRun();
			if (active && !isTerminalTaskRunStatus(active.status)) {
				const hasCompleted = todoStore.getItems().some((t) => t.status === "completed");
				taskRunManager.transition(active.runId, hasCompleted ? "partially_completed" : "failed", {
					reason: errMsg,
				});
			}
		},
	});

	// M2: Static prefix + <user_profile> + frozen AGENTS.md/prompts, /session, <agent_status>, and L1/L2/L3 compaction.
	attachSystemPromptModule(pi, runtime, {
		isMemoryEnabled: (sessionId) => memoryControl.isEnabled(sessionId),
	});
	attachProjectContextModule(pi, runtime);
	attachSessionCommand(pi, runtime);
	const toolStats = attachStatusBarModule(pi, runtime, todoStore, undefined, () => taskRunManager.getActiveRun());
	const { pinStore, circuitBreaker } = attachCompactionModule(pi, runtime, todoStore, {
		...options?.compaction,
		getAcceptanceCriteria: () => acceptanceCriteriaStore.getItems(),
	});

	// M3: Dual-layer memory (YAML Profile + ADD-only JSONL Events), /memory, /setup, Hybrid RAG, and citation verification.
	const profileStore = new ProfileStore(runtime.workspace.profileDir, runtime.workspace.knowledgeDir);
	const rag = attachRagModule(pi, runtime, options?.rag);
	attachSetupCommand(pi, runtime, rag);
	attachCitationVerifierModule(pi, runtime);
	const eventStore = attachMemoryEventModule(pi, runtime, {
		getTodos: () => todoStore.getItems(),
		isAbnormalShutdown: () => resilience.abnormalExit.isAbnormal(),
		isMemoryEnabled: (sessionId) => memoryControl.isEnabled(sessionId),
	});
	attachMemoryCommand(pi, runtime, profileStore, eventStore, memoryControl);

	// M4: Tool governance, web/visual/HITL/lazy MCP/host-ops tools, and 4-layer execution security + egress guards.
	const toolGovernance = attachToolGovernanceModule(pi, runtime);
	attachWebTools(pi, runtime, options?.web);
	attachVisualTool(pi, runtime, options?.visual);
	const hitlStore = attachHitlTools(pi, runtime, {
		getActiveRunId: () => taskRunManager.getActiveRun()?.runId,
		onWaitStateChange: (state, reason) => {
			const active = taskRunManager.getActiveRun();
			if (!active || isTerminalTaskRunStatus(active.status)) return;
			try {
				taskRunManager.transition(active.runId, state, { reason });
			} catch {
				// Ignore invalid transition if run is already in target state.
			}
		},
	});
	runtime.hitlStore = hitlStore;
	const mcpProxy = attachMcpProxyTools(pi, runtime, {
		...options?.mcp,
		hitlStore,
		getActiveRunId: () => taskRunManager.getActiveRun()?.runId,
	});
	const pathPolicy = attachPathGuard(pi, runtime, options?.authorizedTaskDirs);
	attachHostOpsTools(pi, runtime, {
		...options?.hostOps,
		authorizedTaskDirs: options?.authorizedTaskDirs,
		policy: pathPolicy,
	});
	const egressGuard = attachEgressGuard(pi, runtime, {
		...options?.egress,
		hitlStore,
	});
	const backupStore = attachRollbackGuard(pi, runtime, {
		...options?.rollback,
		policy: pathPolicy,
		idempotencyLedger,
		getActiveRunId: () => taskRunManager.getActiveRun()?.runId,
	});
	const sidecarBreaker = attachSidecarSecurityGuard(pi, runtime, hitlStore, {
		...options?.sidecar,
		getActiveRunId: () => taskRunManager.getActiveRun()?.runId,
	});
	// Mount controlled user hooks AFTER all M4 security guards so user hooks can only warn/block, never relax M4.
	const userHookRunner = attachUserHooksModule(pi, runtime, options?.userHookExecutor);

	// M5: Windows Docker sandbox, HTML report tool, /doctor (with tool/DPAPI/cloud/Git Bash checks), and /promote-skill.
	const dockerExecutor = attachDockerSandboxTool(pi, runtime, hitlStore, options?.dockerSandbox);
	attachHtmlReportTool(pi);
	attachDoctorCommand(pi, runtime, { ...options?.doctor, toolGovernance, credentialStore });
	attachPromoteSkillCommand(pi, runtime, hitlStore);

	// M6: Phase 1 in-session async interrupt/queue primitives, monitor_shell, /rewind, and cross-process recovery.
	const sessionAsync = attachSessionAsyncModule(pi);
	const shellMonitor = attachMonitorShellTool(pi, runtime, dockerExecutor, hitlStore, options?.monitorShell);
	attachRewindCommand(pi, runtime, { rollbackStore: backupStore });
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

	// M7: Cross-session /cost budget ledger, Trace ledger (runId + redaction + budget halt), /cleanup, and /feedback.
	const costLedger = attachCostCommand(pi, runtime);
	const traceStore = attachTraceModule(pi, runtime, {
		...options?.trace,
		taskRunManager,
		hitlStore,
		costLedger,
		modelRouter,
		getTodos: () => todoStore.getItems(),
	});
	attachRetentionCommand(pi, runtime);
	const feedbackStore = attachFeedbackCommand(pi, runtime);

	// M9: Manual /evolve offline continuous evolution loop & zero-LLM signal reminders.
	const evolveStateStore = attachEvolveModule(pi, runtime, {
		feedbackStore,
		hitlStore,
		traceStore,
	});

	return {
		credentialStore,
		modelRouter,
		taskRunManager,
		acceptanceCriteriaStore,
		todoStore,
		toolStats,
		pinStore,
		compactionBreaker: circuitBreaker,
		profileStore,
		eventStore,
		memoryControl,
		rag,
		toolGovernance,
		idempotencyLedger,
		hitlStore,
		mcpProxy,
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
	const { features, models, ollama, search } = config;
	return [
		`Workspace: ${workspace.root}`,
		`  evidence/sessions: ${workspace.sessionsDir}`,
		`  knowledge/notes:   ${workspace.notesDir}`,
		`  index:             ${workspace.indexDir}`,
		`Main Model: ${models.main.provider}/${models.main.model} (thinking=${models.main.thinking})`,
		`Optional Backends: vision=${models.vision?.model ?? "未配置"}, judge=${models.judge?.model ?? "未配置"}, search=${search?.provider ?? "未配置"}`,
		`Ollama: ${ollama.baseUrl} (embed=${ollama.embedModel}, rerank=${ollama.rerankModel}, sidecar=${ollama.sidecarModel})`,
		`Feature Flags: statusBar=${features.statusBar}, l2MicroCompact=${features.l2MicroCompact}, reranker=${features.reranker}, sidecar=${features.sidecar}, dockerSandbox=${features.dockerSandbox}`,
	];
}

const defaultExtensionFactory: ExtensionFactory = (pi) => {
	const config = loadAssistantConfig();
	const { paths } = initWorkspace(config.workspace);
	attachAssistantExtension(pi, { config, workspace: paths });
};

export default defaultExtensionFactory;
