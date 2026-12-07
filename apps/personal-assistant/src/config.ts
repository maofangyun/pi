// Configuration loader, validator, and ablation feature flags for the personal assistant.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { scanTextForSecrets } from "./memory/secret-guard.ts";

export interface FeatureFlags {
	statusBar: boolean;
	l2MicroCompact: boolean;
	reranker: boolean;
	sidecar: boolean;
	dockerSandbox: boolean;
}

export interface WorkspaceConfig {
	workspaceDir: string;
	notesDir?: string;
	rawPdfsDir?: string;
}

export interface MainModelConfig {
	provider: string;
	model: string;
	thinking: ThinkingLevel;
	baseUrl?: string;
	apiKeyEnv: string;
	credentialRef?: string;
}

export interface OptionalApiProviderConfig {
	provider?: string;
	baseUrl?: string;
	apiKeyEnv?: string;
	credentialRef?: string;
	model?: string;
}

export type AuxiliaryTaskKind = "session_title" | "event_extraction" | "l2_semantic_prefix";

export interface AuxiliaryModelConfig {
	provider: string;
	model: string;
	baseUrl?: string;
	apiKeyEnv?: string;
	credentialRef?: string;
	tasks: AuxiliaryTaskKind[];
}

export interface ModelSamplingConfig {
	temperature?: number;
	topP?: number;
}

export interface ModelCatalogEntry {
	contextWindow: number;
	maxOutputTokens: number;
	costPerMillion: {
		input: number;
		output: number;
		cacheRead: number;
	};
}

export interface OptionalSearchConfig {
	provider?: string;
	baseUrl?: string;
	apiKeyEnv?: string;
	credentialRef?: string;
}

export interface OllamaConfig {
	baseUrl: string;
	embedModel: string;
	rerankModel: string;
	sidecarModel: string;
}

export interface BudgetConfig {
	maxTurnsPerTask: number;
	maxDurationMs: number;
	maxToolCallsPerTask: number;
	costWarnThresholdUsd: number;
	dailyLimitUsd?: number;
	monthlyLimitUsd?: number;
	budgetWarnRatio: number;
}

export interface RetentionConfig {
	artifactsDays: number;
	backupsDays: number;
	tracesDays: number;
}

export interface MediaLimitsConfig {
	allowedImageExtensions: string[];
	allowPdf: boolean;
	maxFileSizeBytes: number;
	maxPdfPagesPerCall: number;
}

export interface EgressPolicyConfig {
	allowDomains: string[];
	denyDomains: string[];
	maxParamLength: number;
	maxBodyLength: number;
}

export interface CloudBoundaryConfig {
	denyDirs: string[];
	ocrChannel: "local" | "cloud";
	localOcrModel?: string;
}

export interface UserHookConfigEntry {
	id: string;
	event: "before_tool" | "after_tool";
	tools?: string[];
	scriptPath: string;
	sha256: string;
	enabled: boolean;
}

export type ToolExposureProfile = "minimal" | "standard" | "full";

export interface ToolsExposureConfig {
	profile: ToolExposureProfile;
}

export interface AssistantConfig {
	configPath?: string;
	workspace: WorkspaceConfig;
	models: {
		main: MainModelConfig;
		auxiliary?: AuxiliaryModelConfig;
		vision?: OptionalApiProviderConfig;
		judge?: OptionalApiProviderConfig;
		sampling?: ModelSamplingConfig;
		catalog?: Record<string, ModelCatalogEntry>;
	};
	search?: OptionalSearchConfig;
	ollama: OllamaConfig;
	budget: BudgetConfig;
	retention: RetentionConfig;
	mediaLimits: MediaLimitsConfig;
	egress: EgressPolicyConfig;
	cloudBoundary: CloudBoundaryConfig;
	tools: ToolsExposureConfig;
	userHooks: UserHookConfigEntry[];
	features: FeatureFlags;
}

export interface LoadAssistantConfigOptions {
	configPath?: string;
	workspaceDir?: string;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}

export class AssistantConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AssistantConfigError";
	}
}

export const DEFAULT_FEATURE_FLAGS: Readonly<FeatureFlags> = {
	statusBar: true,
	l2MicroCompact: true,
	reranker: true,
	sidecar: true,
	dockerSandbox: true,
};

export const DEFAULT_MAIN_MODEL_CONFIG: Readonly<MainModelConfig> = {
	provider: "deepseek",
	model: "deepseek-v4-pro",
	thinking: "high",
	apiKeyEnv: "DEEPSEEK_API_KEY",
};

export const DEFAULT_OLLAMA_CONFIG: Readonly<OllamaConfig> = {
	baseUrl: "http://127.0.0.1:11434",
	embedModel: "bge-m3",
	rerankModel: "bge-reranker-v2-m3",
	sidecarModel: "qwen2.5:3b",
};

export const DEFAULT_BUDGET_CONFIG: Readonly<BudgetConfig> = {
	maxTurnsPerTask: 25,
	maxDurationMs: 30 * 60 * 1000,
	maxToolCallsPerTask: 80,
	costWarnThresholdUsd: 1.0,
	budgetWarnRatio: 0.8,
};

export const DEFAULT_RETENTION_CONFIG: Readonly<RetentionConfig> = {
	artifactsDays: 30,
	backupsDays: 30,
	tracesDays: 90,
};

export const DEFAULT_MEDIA_LIMITS_CONFIG: Readonly<MediaLimitsConfig> = {
	allowedImageExtensions: [".png", ".jpg", ".jpeg", ".webp", ".gif"],
	allowPdf: true,
	maxFileSizeBytes: 10 * 1024 * 1024,
	maxPdfPagesPerCall: 5,
};

export const DEFAULT_EGRESS_POLICY_CONFIG: Readonly<EgressPolicyConfig> = {
	allowDomains: [],
	denyDomains: [],
	maxParamLength: 512,
	maxBodyLength: 8_192,
};

export const DEFAULT_CLOUD_BOUNDARY_CONFIG: Readonly<CloudBoundaryConfig> = {
	denyDirs: [],
	ocrChannel: "local",
};

export const DEFAULT_TOOLS_EXPOSURE_CONFIG: Readonly<ToolsExposureConfig> = {
	profile: "minimal",
};

const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
function resolvePackageRootDir(): string {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 4; i++) {
		if (existsSync(resolve(dir, "package.json"))) {
			return dir;
		}
		dir = dirname(dir);
	}
	return fileURLToPath(new URL("..", import.meta.url));
}

const APP_ROOT = resolvePackageRootDir();
const DEFAULT_CONFIG_FILENAME = "assistant.config.json";

/** Load and validate assistant configuration from JSON file, env vars, and CLI overrides. */
export function loadAssistantConfig(options: LoadAssistantConfigOptions = {}): AssistantConfig {
	const cwd = options.cwd ?? process.cwd();
	const env = options.env ?? process.env;
	const configPath = resolveConfigFilePath(options.configPath, cwd, env);
	const raw = configPath ? readConfigFile(configPath) : {};
	assertConfigHasNoPlaintextKeys(raw, configPath ?? "assistant.config.json");
	const baseDir = configPath ? dirname(configPath) : cwd;

	const rawWorkspace = readOptionalRecord(raw.workspace, "workspace");
	const rawModels = readOptionalRecord(raw.models, "models");
	const rawMain = readOptionalRecord(rawModels?.main, "models.main");
	const rawOllama = readOptionalRecord(raw.ollama, "ollama");
	const rawBudget = readOptionalRecord(raw.budget, "budget");
	const rawRetention = readOptionalRecord(raw.retention, "retention");
	const rawMediaLimits = readOptionalRecord(raw.mediaLimits, "mediaLimits");
	const rawEgress = readOptionalRecord(raw.egress, "egress");
	const rawCloudBoundary = readOptionalRecord(raw.cloudBoundary, "cloudBoundary");
	const rawTools = readOptionalRecord(raw.tools, "tools");
	const rawFeatures = readOptionalRecord(raw.features, "features");

	const workspaceDir = resolveRequiredWorkspaceDir(
		options.workspaceDir,
		env.PI_ASSISTANT_WORKSPACE,
		rawWorkspace,
		cwd,
		baseDir,
	);
	const notesDir = resolveOptionalPath(
		env.PI_ASSISTANT_NOTES_DIR,
		rawWorkspace?.notesDir,
		"workspace.notesDir",
		cwd,
		baseDir,
	);
	const rawPdfsDir = resolveOptionalPath(
		env.PI_ASSISTANT_RAW_PDFS_DIR,
		rawWorkspace?.rawPdfsDir,
		"workspace.rawPdfsDir",
		cwd,
		baseDir,
	);

	const provider =
		readNonEmptyEnv(env.PI_ASSISTANT_PROVIDER) ??
		readOptionalString(rawMain?.provider, "models.main.provider") ??
		DEFAULT_MAIN_MODEL_CONFIG.provider;
	const model =
		readNonEmptyEnv(env.PI_ASSISTANT_MODEL) ??
		readOptionalString(rawMain?.model, "models.main.model") ??
		DEFAULT_MAIN_MODEL_CONFIG.model;
	const thinking = parseThinkingLevel(
		readNonEmptyEnv(env.PI_ASSISTANT_THINKING) ??
			readOptionalString(rawMain?.thinking, "models.main.thinking") ??
			DEFAULT_MAIN_MODEL_CONFIG.thinking,
	);
	const mainBaseUrl =
		(provider === "deepseek" ? readNonEmptyEnv(env.DEEPSEEK_BASE_URL) : undefined) ??
		readOptionalString(rawMain?.baseUrl, "models.main.baseUrl");
	const apiKeyEnv =
		readOptionalString(rawMain?.apiKeyEnv, "models.main.apiKeyEnv") ?? DEFAULT_MAIN_MODEL_CONFIG.apiKeyEnv;
	const mainCredentialRef = readOptionalString(rawMain?.credentialRef, "models.main.credentialRef");

	const auxiliary = parseOptionalAuxiliaryModel(rawModels?.auxiliary, "models.auxiliary");
	const vision = parseOptionalApiProvider(rawModels?.vision, "models.vision");
	const judge = parseOptionalApiProvider(rawModels?.judge, "models.judge");
	const sampling = parseOptionalSampling(rawModels?.sampling, "models.sampling");
	const catalog = parseOptionalModelCatalog(rawModels?.catalog, "models.catalog");
	const search = parseOptionalSearch(raw.search, "search");

	const ollama: OllamaConfig = {
		baseUrl:
			readNonEmptyEnv(env.OLLAMA_BASE_URL) ??
			readOptionalString(rawOllama?.baseUrl, "ollama.baseUrl") ??
			DEFAULT_OLLAMA_CONFIG.baseUrl,
		embedModel:
			readNonEmptyEnv(env.OLLAMA_EMBED_MODEL) ??
			readOptionalString(rawOllama?.embedModel, "ollama.embedModel") ??
			DEFAULT_OLLAMA_CONFIG.embedModel,
		rerankModel:
			readNonEmptyEnv(env.OLLAMA_RERANK_MODEL) ??
			readOptionalString(rawOllama?.rerankModel, "ollama.rerankModel") ??
			DEFAULT_OLLAMA_CONFIG.rerankModel,
		sidecarModel:
			readNonEmptyEnv(env.OLLAMA_SIDECAR_MODEL) ??
			readOptionalString(rawOllama?.sidecarModel, "ollama.sidecarModel") ??
			DEFAULT_OLLAMA_CONFIG.sidecarModel,
	};

	const features: FeatureFlags = {
		statusBar: resolveFeatureFlag(
			env.PI_ASSISTANT_FLAG_STATUS_BAR,
			rawFeatures?.statusBar,
			"features.statusBar",
			DEFAULT_FEATURE_FLAGS.statusBar,
		),
		l2MicroCompact: resolveFeatureFlag(
			env.PI_ASSISTANT_FLAG_L2_MICRO_COMPACT,
			rawFeatures?.l2MicroCompact,
			"features.l2MicroCompact",
			DEFAULT_FEATURE_FLAGS.l2MicroCompact,
		),
		reranker: resolveFeatureFlag(
			env.PI_ASSISTANT_FLAG_RERANKER,
			rawFeatures?.reranker,
			"features.reranker",
			DEFAULT_FEATURE_FLAGS.reranker,
		),
		sidecar: resolveFeatureFlag(
			env.PI_ASSISTANT_FLAG_SIDECAR,
			rawFeatures?.sidecar,
			"features.sidecar",
			DEFAULT_FEATURE_FLAGS.sidecar,
		),
		dockerSandbox: resolveFeatureFlag(
			env.PI_ASSISTANT_FLAG_DOCKER_SANDBOX,
			rawFeatures?.dockerSandbox,
			"features.dockerSandbox",
			DEFAULT_FEATURE_FLAGS.dockerSandbox,
		),
	};

	const budget: BudgetConfig = {
		maxTurnsPerTask: readPositiveNumber(
			rawBudget?.maxTurnsPerTask,
			"budget.maxTurnsPerTask",
			DEFAULT_BUDGET_CONFIG.maxTurnsPerTask,
		),
		maxDurationMs: readPositiveNumber(
			rawBudget?.maxDurationMs,
			"budget.maxDurationMs",
			DEFAULT_BUDGET_CONFIG.maxDurationMs,
		),
		maxToolCallsPerTask: readPositiveNumber(
			rawBudget?.maxToolCallsPerTask,
			"budget.maxToolCallsPerTask",
			DEFAULT_BUDGET_CONFIG.maxToolCallsPerTask,
		),
		costWarnThresholdUsd: readPositiveNumber(
			rawBudget?.costWarnThresholdUsd,
			"budget.costWarnThresholdUsd",
			DEFAULT_BUDGET_CONFIG.costWarnThresholdUsd,
		),
		dailyLimitUsd:
			rawBudget?.dailyLimitUsd !== undefined && rawBudget?.dailyLimitUsd !== null
				? readPositiveNumber(rawBudget.dailyLimitUsd, "budget.dailyLimitUsd", 0)
				: undefined,
		monthlyLimitUsd:
			rawBudget?.monthlyLimitUsd !== undefined && rawBudget?.monthlyLimitUsd !== null
				? readPositiveNumber(rawBudget.monthlyLimitUsd, "budget.monthlyLimitUsd", 0)
				: undefined,
		budgetWarnRatio: readPositiveNumber(
			rawBudget?.budgetWarnRatio,
			"budget.budgetWarnRatio",
			DEFAULT_BUDGET_CONFIG.budgetWarnRatio,
		),
	};

	const retention: RetentionConfig = {
		artifactsDays: readPositiveNumber(
			rawRetention?.artifactsDays,
			"retention.artifactsDays",
			DEFAULT_RETENTION_CONFIG.artifactsDays,
		),
		backupsDays: readPositiveNumber(
			rawRetention?.backupsDays,
			"retention.backupsDays",
			DEFAULT_RETENTION_CONFIG.backupsDays,
		),
		tracesDays: readPositiveNumber(
			rawRetention?.tracesDays,
			"retention.tracesDays",
			DEFAULT_RETENTION_CONFIG.tracesDays,
		),
	};

	const mediaLimits: MediaLimitsConfig = {
		allowedImageExtensions: readOptionalStringArray(
			rawMediaLimits?.allowedImageExtensions,
			"mediaLimits.allowedImageExtensions",
			DEFAULT_MEDIA_LIMITS_CONFIG.allowedImageExtensions,
		).map((ext) => (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`)),
		allowPdf: resolveFeatureFlag(
			undefined,
			rawMediaLimits?.allowPdf,
			"mediaLimits.allowPdf",
			DEFAULT_MEDIA_LIMITS_CONFIG.allowPdf,
		),
		maxFileSizeBytes: readPositiveNumber(
			rawMediaLimits?.maxFileSizeBytes,
			"mediaLimits.maxFileSizeBytes",
			DEFAULT_MEDIA_LIMITS_CONFIG.maxFileSizeBytes,
		),
		maxPdfPagesPerCall: readPositiveNumber(
			rawMediaLimits?.maxPdfPagesPerCall,
			"mediaLimits.maxPdfPagesPerCall",
			DEFAULT_MEDIA_LIMITS_CONFIG.maxPdfPagesPerCall,
		),
	};

	const egress: EgressPolicyConfig = {
		allowDomains: readOptionalStringArray(
			rawEgress?.allowDomains,
			"egress.allowDomains",
			DEFAULT_EGRESS_POLICY_CONFIG.allowDomains,
		).map((d) => d.toLowerCase()),
		denyDomains: readOptionalStringArray(
			rawEgress?.denyDomains,
			"egress.denyDomains",
			DEFAULT_EGRESS_POLICY_CONFIG.denyDomains,
		).map((d) => d.toLowerCase()),
		maxParamLength: readPositiveNumber(
			rawEgress?.maxParamLength,
			"egress.maxParamLength",
			DEFAULT_EGRESS_POLICY_CONFIG.maxParamLength,
		),
		maxBodyLength: readPositiveNumber(
			rawEgress?.maxBodyLength,
			"egress.maxBodyLength",
			DEFAULT_EGRESS_POLICY_CONFIG.maxBodyLength,
		),
	};

	const rawOcrChannel = readOptionalString(rawCloudBoundary?.ocrChannel, "cloudBoundary.ocrChannel");
	const ocrChannel: "local" | "cloud" =
		rawOcrChannel === undefined
			? DEFAULT_CLOUD_BOUNDARY_CONFIG.ocrChannel
			: rawOcrChannel === "local" || rawOcrChannel === "cloud"
				? rawOcrChannel
				: (() => {
						throw new AssistantConfigError(
							`Invalid cloudBoundary.ocrChannel "${rawOcrChannel}". Expected "local" or "cloud".`,
						);
					})();

	const cloudBoundary: CloudBoundaryConfig = {
		denyDirs: readOptionalStringArray(
			rawCloudBoundary?.denyDirs,
			"cloudBoundary.denyDirs",
			DEFAULT_CLOUD_BOUNDARY_CONFIG.denyDirs,
		),
		ocrChannel,
		localOcrModel: readOptionalString(rawCloudBoundary?.localOcrModel, "cloudBoundary.localOcrModel"),
	};

	const rawProfileEnv = env.PI_ASSISTANT_TOOLS_PROFILE?.trim();
	const rawProfile = rawProfileEnv || readOptionalString(rawTools?.profile, "tools.profile");
	const toolsProfile: ToolExposureProfile =
		rawProfile === "minimal" || rawProfile === "standard" || rawProfile === "full"
			? rawProfile
			: rawProfile
				? (() => {
						throw new AssistantConfigError(
							`Invalid tools.profile "${rawProfile}". Expected one of: minimal, standard, full.`,
						);
					})()
				: DEFAULT_TOOLS_EXPOSURE_CONFIG.profile;
	const tools: ToolsExposureConfig = { profile: toolsProfile };

	const userHooks = parseUserHooks(raw.userHooks, baseDir);

	return {
		configPath,
		workspace: {
			workspaceDir,
			notesDir,
			rawPdfsDir,
		},
		models: {
			main: {
				provider,
				model,
				thinking,
				baseUrl: mainBaseUrl,
				apiKeyEnv,
				credentialRef: mainCredentialRef,
			},
			auxiliary,
			vision,
			judge,
			sampling,
			catalog,
		},
		search,
		ollama,
		budget,
		retention,
		mediaLimits,
		egress,
		cloudBoundary,
		tools,
		userHooks,
		features,
	};
}

function resolveConfigFilePath(
	explicitPath: string | undefined,
	cwd: string,
	env: NodeJS.ProcessEnv,
): string | undefined {
	if (explicitPath) {
		const resolved = isAbsolute(explicitPath) ? explicitPath : resolve(cwd, explicitPath);
		if (!existsSync(resolved)) {
			throw new AssistantConfigError(`Config file not found: ${resolved}`);
		}
		return resolved;
	}

	const envPath = readNonEmptyEnv(env.PI_ASSISTANT_CONFIG);
	if (envPath) {
		const resolved = isAbsolute(envPath) ? envPath : resolve(cwd, envPath);
		if (!existsSync(resolved)) {
			throw new AssistantConfigError(`Config file from PI_ASSISTANT_CONFIG not found: ${resolved}`);
		}
		return resolved;
	}

	const cwdCandidate = resolve(cwd, DEFAULT_CONFIG_FILENAME);
	if (existsSync(cwdCandidate)) {
		return cwdCandidate;
	}

	const appCandidate = resolve(APP_ROOT, DEFAULT_CONFIG_FILENAME);
	if (existsSync(appCandidate)) {
		return appCandidate;
	}

	return undefined;
}

function readConfigFile(configPath: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(configPath, "utf8"));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new AssistantConfigError(`Failed to parse JSON config at ${configPath}: ${message}`);
	}

	if (!isPlainObject(parsed)) {
		throw new AssistantConfigError(`Config file ${configPath} must contain a JSON object at top level.`);
	}
	return parsed;
}

function resolveRequiredWorkspaceDir(
	cliWorkspaceDir: string | undefined,
	envWorkspaceDir: string | undefined,
	rawWorkspace: Record<string, unknown> | undefined,
	cwd: string,
	configBaseDir: string,
): string {
	if (cliWorkspaceDir && cliWorkspaceDir.trim().length > 0) {
		return resolve(cwd, cliWorkspaceDir.trim());
	}
	const fromEnv = readNonEmptyEnv(envWorkspaceDir);
	if (fromEnv) {
		return resolve(cwd, fromEnv);
	}
	const fromConfig = readOptionalString(rawWorkspace?.workspaceDir, "workspace.workspaceDir");
	if (fromConfig) {
		return resolve(configBaseDir, fromConfig);
	}
	throw new AssistantConfigError(
		[
			"Missing required workspaceDir configuration.",
			"Configure workspace.workspaceDir in assistant.config.json (see apps/personal-assistant/assistant.config.example.json),",
			"pass --workspace <dir>, or set PI_ASSISTANT_WORKSPACE.",
		].join(" "),
	);
}

function resolveOptionalPath(
	envValue: string | undefined,
	configValue: unknown,
	fieldName: string,
	cwd: string,
	configBaseDir: string,
): string | undefined {
	const fromEnv = readNonEmptyEnv(envValue);
	if (fromEnv) {
		return resolve(cwd, fromEnv);
	}
	const fromConfig = readOptionalString(configValue, fieldName);
	if (fromConfig) {
		return resolve(configBaseDir, fromConfig);
	}
	return undefined;
}

function parseOptionalApiProvider(value: unknown, fieldName: string): OptionalApiProviderConfig | undefined {
	const record = readOptionalRecord(value, fieldName);
	if (!record) return undefined;
	const config: OptionalApiProviderConfig = {
		provider: readOptionalString(record.provider, `${fieldName}.provider`),
		baseUrl: readOptionalString(record.baseUrl, `${fieldName}.baseUrl`),
		apiKeyEnv: readOptionalString(record.apiKeyEnv, `${fieldName}.apiKeyEnv`),
		credentialRef: readOptionalString(record.credentialRef, `${fieldName}.credentialRef`),
		model: readOptionalString(record.model, `${fieldName}.model`),
	};
	if (!config.provider && !config.baseUrl && !config.apiKeyEnv && !config.credentialRef && !config.model) {
		return undefined;
	}
	return config;
}

function parseOptionalSearch(value: unknown, fieldName: string): OptionalSearchConfig | undefined {
	const record = readOptionalRecord(value, fieldName);
	if (!record) return undefined;
	const config: OptionalSearchConfig = {
		provider: readOptionalString(record.provider, `${fieldName}.provider`),
		baseUrl: readOptionalString(record.baseUrl, `${fieldName}.baseUrl`),
		apiKeyEnv: readOptionalString(record.apiKeyEnv, `${fieldName}.apiKeyEnv`),
		credentialRef: readOptionalString(record.credentialRef, `${fieldName}.credentialRef`),
	};
	if (!config.provider && !config.baseUrl && !config.apiKeyEnv && !config.credentialRef) {
		return undefined;
	}
	return config;
}

const VALID_AUXILIARY_TASKS: readonly AuxiliaryTaskKind[] = ["session_title", "event_extraction", "l2_semantic_prefix"];

function parseOptionalAuxiliaryModel(value: unknown, fieldName: string): AuxiliaryModelConfig | undefined {
	const record = readOptionalRecord(value, fieldName);
	if (!record) return undefined;
	const provider = readOptionalString(record.provider, `${fieldName}.provider`);
	const model = readOptionalString(record.model, `${fieldName}.model`);
	if (!provider && !model) return undefined;
	if (!provider || !model) {
		throw new AssistantConfigError(`${fieldName} must specify both provider and model.`);
	}
	const tasks = readOptionalStringArray(record.tasks, `${fieldName}.tasks`, VALID_AUXILIARY_TASKS);
	for (const t of tasks) {
		if (!VALID_AUXILIARY_TASKS.includes(t as AuxiliaryTaskKind)) {
			throw new AssistantConfigError(
				`Invalid auxiliary task "${t}" in ${fieldName}.tasks. Expected one of: ${VALID_AUXILIARY_TASKS.join(", ")}.`,
			);
		}
	}
	return {
		provider,
		model,
		baseUrl: readOptionalString(record.baseUrl, `${fieldName}.baseUrl`),
		apiKeyEnv: readOptionalString(record.apiKeyEnv, `${fieldName}.apiKeyEnv`),
		credentialRef: readOptionalString(record.credentialRef, `${fieldName}.credentialRef`),
		tasks: tasks as AuxiliaryTaskKind[],
	};
}

function parseOptionalSampling(value: unknown, fieldName: string): ModelSamplingConfig | undefined {
	const record = readOptionalRecord(value, fieldName);
	if (!record) return undefined;
	const temperature =
		record.temperature !== undefined && record.temperature !== null
			? readNonNegativeNumber(record.temperature, `${fieldName}.temperature`)
			: undefined;
	const topP =
		record.topP !== undefined && record.topP !== null
			? readNonNegativeNumber(record.topP, `${fieldName}.topP`)
			: undefined;
	if (temperature === undefined && topP === undefined) return undefined;
	return { temperature, topP };
}

function parseOptionalModelCatalog(value: unknown, fieldName: string): Record<string, ModelCatalogEntry> | undefined {
	const record = readOptionalRecord(value, fieldName);
	if (!record) return undefined;
	const out: Record<string, ModelCatalogEntry> = {};
	for (const [modelId, rawEntry] of Object.entries(record)) {
		const entry = readOptionalRecord(rawEntry, `${fieldName}.${modelId}`);
		if (!entry) continue;
		const cost = readOptionalRecord(entry.costPerMillion, `${fieldName}.${modelId}.costPerMillion`);
		out[modelId] = {
			contextWindow: readPositiveNumber(entry.contextWindow, `${fieldName}.${modelId}.contextWindow`, 128_000),
			maxOutputTokens: readPositiveNumber(entry.maxOutputTokens, `${fieldName}.${modelId}.maxOutputTokens`, 16_384),
			costPerMillion: {
				input:
					cost?.input !== undefined
						? readNonNegativeNumber(cost.input, `${fieldName}.${modelId}.costPerMillion.input`)
						: 0,
				output:
					cost?.output !== undefined
						? readNonNegativeNumber(cost.output, `${fieldName}.${modelId}.costPerMillion.output`)
						: 0,
				cacheRead:
					cost?.cacheRead !== undefined
						? readNonNegativeNumber(cost.cacheRead, `${fieldName}.${modelId}.costPerMillion.cacheRead`)
						: 0,
			},
		};
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function parseUserHooks(value: unknown, baseDir: string): UserHookConfigEntry[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) {
		throw new AssistantConfigError("Expected array for userHooks.");
	}
	const hooks: UserHookConfigEntry[] = [];
	for (let i = 0; i < value.length; i++) {
		const rec = readOptionalRecord(value[i], `userHooks[${i}]`);
		if (!rec) continue;
		const id = readOptionalString(rec.id, `userHooks[${i}].id`);
		const event = readOptionalString(rec.event, `userHooks[${i}].event`);
		const scriptPath = readOptionalString(rec.scriptPath, `userHooks[${i}].scriptPath`);
		const sha256 = readOptionalString(rec.sha256, `userHooks[${i}].sha256`);
		if (!id || !scriptPath || !sha256 || (event !== "before_tool" && event !== "after_tool")) {
			throw new AssistantConfigError(
				`Invalid userHooks[${i}]: id, event ("before_tool"|"after_tool"), scriptPath, and sha256 are required.`,
			);
		}
		const tools =
			rec.tools !== undefined ? readOptionalStringArray(rec.tools, `userHooks[${i}].tools`, []) : undefined;
		const enabled = resolveFeatureFlag(undefined, rec.enabled, `userHooks[${i}].enabled`, true);
		hooks.push({
			id,
			event,
			tools: tools && tools.length > 0 ? tools : undefined,
			scriptPath: isAbsolute(scriptPath) ? scriptPath : resolve(baseDir, scriptPath),
			sha256: sha256.toLowerCase(),
			enabled,
		});
	}
	return hooks;
}

const FORBIDDEN_PLAINTEXT_KEY_NAMES = new Set([
	"apikey",
	"api_key",
	"secret",
	"secretkey",
	"secret_key",
	"token",
	"password",
]);

/** Enforce PA-SEC-08: reject any assistant.config.json containing plaintext API keys or secret fields. */
export function assertConfigHasNoPlaintextKeys(
	raw: Record<string, unknown>,
	configLabel = "assistant.config.json",
): void {
	const visit = (node: unknown, path: string): void => {
		if (typeof node === "string") {
			const scan = scanTextForSecrets(node);
			if (scan.hasSecrets) {
				throw new AssistantConfigError(
					`配置安全拦截（PA-SEC-08）：${configLabel} 的字段 "${path}" 检测到明文密钥/凭证。请删除配置文件中的明文 Key，改用 credentialRef 并运行 /credentials set <ref> 加密录入。`,
				);
			}
			return;
		}
		if (Array.isArray(node)) {
			for (let i = 0; i < node.length; i++) {
				visit(node[i], `${path}[${i}]`);
			}
			return;
		}
		if (isPlainObject(node)) {
			for (const [k, v] of Object.entries(node)) {
				const childPath = path ? `${path}.${k}` : k;
				if (FORBIDDEN_PLAINTEXT_KEY_NAMES.has(k.toLowerCase()) && typeof v === "string" && v.trim().length > 0) {
					throw new AssistantConfigError(
						`配置安全拦截（PA-SEC-08）：${configLabel} 禁止直接配置明文字段 "${childPath}"。请改用 credentialRef（或 apiKeyEnv）并通过 /credentials set <ref> 经 Windows DPAPI 加密保存。`,
					);
				}
				visit(v, childPath);
			}
		}
	};
	visit(raw, "");
}

function readNonNegativeNumber(value: unknown, fieldName: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new AssistantConfigError(`Expected non-negative number for ${fieldName}, got ${String(value)}.`);
	}
	return value;
}

function parseThinkingLevel(value: string): ThinkingLevel {
	if (VALID_THINKING_LEVELS.includes(value as ThinkingLevel)) {
		return value as ThinkingLevel;
	}
	throw new AssistantConfigError(
		`Invalid thinking level "${value}". Expected one of: ${VALID_THINKING_LEVELS.join(", ")}.`,
	);
}

function resolveFeatureFlag(
	envValue: string | undefined,
	configValue: unknown,
	fieldName: string,
	defaultValue: boolean,
): boolean {
	const fromEnv = readNonEmptyEnv(envValue);
	if (fromEnv !== undefined) {
		const normalized = fromEnv.toLowerCase();
		if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") {
			return true;
		}
		if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") {
			return false;
		}
		throw new AssistantConfigError(`Invalid boolean value "${fromEnv}" for ${fieldName} env override.`);
	}
	if (configValue === undefined || configValue === null) {
		return defaultValue;
	}
	if (typeof configValue !== "boolean") {
		throw new AssistantConfigError(`Expected boolean for ${fieldName}, got ${typeof configValue}.`);
	}
	return configValue;
}

function readOptionalRecord(value: unknown, fieldName: string): Record<string, unknown> | undefined {
	if (value === undefined || value === null) return undefined;
	if (!isPlainObject(value)) {
		throw new AssistantConfigError(`Expected object for ${fieldName}.`);
	}
	return value;
}

function readOptionalString(value: unknown, fieldName: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") {
		throw new AssistantConfigError(`Expected string for ${fieldName}, got ${typeof value}.`);
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function readNonEmptyEnv(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function readPositiveNumber(value: unknown, fieldName: string, defaultValue: number): number {
	if (value === undefined || value === null) return defaultValue;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new AssistantConfigError(`Expected positive number for ${fieldName}, got ${String(value)}.`);
	}
	return value;
}

function readOptionalStringArray(value: unknown, fieldName: string, defaultValue: readonly string[]): string[] {
	if (value === undefined || value === null) return [...defaultValue];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
		throw new AssistantConfigError(`Expected array of non-empty strings for ${fieldName}.`);
	}
	return (value as string[]).map((s) => s.trim());
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
