// TypeBox-validated layered configuration, Hot-Reload vs Session-Locked snapshot separation,
// workspace override redlines, and safe diagnostic mode fallback (Section 1.6).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import type { TLocalizedValidationError } from "typebox/error";
import { AssistantError } from "./errors.ts";

export interface FeatureFlags {
	statusBar: boolean;
	c1Offload: boolean;
	c2Compaction: boolean;
	reranker: boolean;
	sidecar: boolean;
	dockerSandbox: boolean;
}

export interface PrimaryModelConfig {
	provider: string;
	modelId: string;
	thinking: ThinkingLevel;
	baseUrl: string;
	credentialRef: string;
	contextWindow: number;
	maxOutputTokens: number;
}

export interface AsyncCloudModelConfig {
	provider: string;
	modelId: string;
	baseUrl?: string;
	credentialRef: string;
}

export interface OllamaModelConfig {
	baseUrl: string;
	sidecarModel: string;
	embeddingModel: string;
	keepAlive: string;
	sidecarTimeoutMs: number;
	embedMicroBatchSize: number;
}

export interface RerankModelConfig {
	enabled: boolean;
	provider?: string;
	modelId?: string;
	baseUrl?: string;
	credentialRef?: string;
	timeoutMs: number;
}

export interface OptionalCloudEndpointConfig {
	enabled?: boolean;
	provider?: string;
	modelId?: string;
	model?: string;
	baseUrl?: string;
	credentialRef?: string;
	apiKeyEnv?: string;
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

export interface ModelSamplingConfig {
	temperature?: number;
	topP?: number;
}

export interface NetworkConfig {
	proxyUrl?: string;
	noProxy: string[];
	requestTimeoutMs: number;
	maxRetries: number;
	domainAllowlist: string[];
	domainDenylist: string[];
}

export interface SecurityPolicyConfig {
	extraReadDenyGlobs: string[];
	trustedRawDocDirs: string[];
}

export interface RuntimeBudgetAndToolsConfig {
	maxIterations: number;
	maxDurationSec: number;
	maxTokensPerRun: number;
	maxCostCnyPerRun: number;
	verifyCmdTimeoutSec: number;
	pythonPath?: string;
	disabledTools: string[];
	logLevel: "debug" | "info" | "warn" | "error";
	dailyLimitCny?: number;
	monthlyLimitCny?: number;
	budgetWarnRatio: number;
}

export interface CompactionPolicyConfig {
	ratioThreshold: number;
	maxSoftTokens: number;
	pinMaxRatio: number;
	sourceIndexViewMaxTokens: number;
}

export interface ContextPolicyConfig {
	systemPromptStyle: "concise" | "detailed";
	staticPrefixSoftBudgetTokens: number;
	agentStatusMaxTokens: number;
	userProfileEnabled: boolean;
	userProfileMaxTokens: number;
	memoryTocEnabled: boolean;
	memoryTocMaxTokens: number;
	memoryTocMaxItems: number;
	pasteSpillThresholdBytes: number;
	pastePreviewMaxTokens: number;
	c1SpillThresholdBytes: number;
	c1SpillThresholdLines: number;
	compaction: CompactionPolicyConfig;
}

export interface IntentRouterConfig {
	enabled: boolean;
	llmTimeoutMs: number;
	subscriberWaitMs: number;
	totalBarrierTimeoutMs: number;
}

export interface RagAndMemoryPolicyConfig {
	defaultTopK: number;
	maxTopK: number;
	memoryCosineFloor: number;
	suppressedCosineThreshold: number;
	ocrAutoPageLimit: number;
	m1ContentMaxTokens: number;
	m1ScopeMaxTokens: number;
	m1TemporaryTtlDays: number;
	m1CandidateRetentionDays: number;
	m1PromoteMinSessions: number;
	m1PromoteMinSpanDays: number;
	m2TocProjectSeats: number;
	m2TocTotalSeats: number;
}

export interface RetentionConfig {
	artifactsDays: number;
	backupsDays: number;
	tracesDays: number;
	diskFreeWarnGb: number;
}

export interface MediaLimitsConfig {
	allowedImageExtensions: string[];
	allowPdf: boolean;
	maxImageSizeBytes: number;
	maxPdfSizeBytes: number;
	maxFileSizeBytes: number;
	maxPdfPagesPerCall: number;
}

export interface EgressPolicyConfig {
	allowedDomains: string[];
	blockedDomains: string[];
	maxUrlLength: number;
	maxBodyBytes: number;
	// Aliases used by M4 egress-guard
	allowDomains: string[];
	denyDomains: string[];
	maxParamLength: number;
	maxBodyLength: number;
	maxWebSearchQueryChars: number;
	maxFetchUrlParamChars: number;
	maxMcpPayloadBytes: number;
	minHighEntropyLength: number;
	minHighEntropyScore: number;
	minPrivateChineseChars: number;
	minPrivateAsciiChars: number;
	maxScrollIndexBytes: number;
}

export interface McpServerConfigEntry {
	transport: "stdio" | "http";
	command?: string;
	args?: string[];
	url?: string;
	env?: Record<string, string>;
	credentialRefs?: Record<string, string>;
	description?: string;
	trustedReadOnly?: boolean;
	version?: string;
	searchKeywords?: string[];
	cwd?: string;
}

export interface UserHookConfigEntry {
	id: string;
	event: "post_write" | "pre_tool_call" | "before_tool" | "after_tool";
	extensions?: string[];
	command?: string;
	args?: string[];
	timeoutMs?: number;
	enabled?: boolean;
	scriptPath?: string;
	sha256?: string;
	tools?: string[];
}

export type ToolExposureProfile = "minimal" | "standard" | "full";

export interface ToolsExposureConfig {
	exposureProfile: ToolExposureProfile;
	profile: ToolExposureProfile;
	disabled: string[];
}

export type OptionalApiProviderConfig = OptionalCloudEndpointConfig;
export type OptionalSearchConfig = OptionalCloudEndpointConfig;
export interface OllamaConfig {
	baseUrl: string;
	embedModel: string;
	rerankModel: string;
	sidecarModel: string;
}

// Compatibility sub-views used by M4-M9 modules until they are refactored in later chapters
export interface WorkspaceConfig {
	workspaceDir: string;
}

export interface MainModelConfig {
	provider: string;
	model: string;
	thinking: ThinkingLevel;
	baseUrl?: string;
	apiKeyEnv: string;
	credentialRef?: string;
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

export interface SessionLockedSnapshot {
	readonly systemPromptStyle: "concise" | "detailed";
	readonly staticPrefixSoftBudgetTokens: number;
	readonly userProfileEnabled: boolean;
	readonly userProfileMaxTokens: number;
	readonly memoryTocEnabled: boolean;
	readonly memoryTocMaxTokens: number;
	readonly memoryTocMaxItems: number;
	readonly disabledToolSchemas: readonly string[];
}

export interface AssistantConfig {
	schemaVersion: number;
	workspacePath: string;
	credentialsPath?: string;
	globalConfigPath?: string;
	workspaceConfigPath?: string;
	configPath?: string;
	models: {
		primary: PrimaryModelConfig;
		asyncCloud: AsyncCloudModelConfig;
		ollama: OllamaModelConfig;
		rerank: RerankModelConfig;
		vision?: OptionalCloudEndpointConfig;
		judge?: OptionalCloudEndpointConfig;
		search?: OptionalCloudEndpointConfig;
		sampling?: ModelSamplingConfig;
		catalog?: Record<string, ModelCatalogEntry>;
		// Normalized view for M4-M9 modules
		main: MainModelConfig;
	};
	network: NetworkConfig;
	security: SecurityPolicyConfig;
	runtime: RuntimeBudgetAndToolsConfig;
	context: ContextPolicyConfig;
	intentRouter: IntentRouterConfig;
	rag: RagAndMemoryPolicyConfig;
	retention: RetentionConfig;
	flags: FeatureFlags;
	media: MediaLimitsConfig;
	egress: EgressPolicyConfig;
	tools: ToolsExposureConfig;
	mcpServers?: Record<string, McpServerConfigEntry>;
	userHooks: UserHookConfigEntry[];
	// Normalized views for M4-M9 modules
	workspace: WorkspaceConfig;
	ollama: OllamaConfig;
	budgets: BudgetConfig;
	search?: OptionalCloudEndpointConfig;
}

/** Structured configuration error carrying file path, line/column (if syntax error), and field details. */
export class AssistantConfigError extends AssistantError {
	readonly filePath?: string;
	readonly fieldPath?: string;
	readonly line?: number;

	constructor(
		message: string,
		options: { filePath?: string; fieldPath?: string; line?: number; cause?: unknown } = {},
	) {
		super("CONFIG_INVALID", message, {
			cause: options.cause,
			details: {
				...(options.filePath ? { filePath: options.filePath } : {}),
				...(options.fieldPath ? { fieldPath: options.fieldPath } : {}),
				...(options.line !== undefined ? { line: options.line } : {}),
			},
		});
		this.name = "AssistantConfigError";
		this.filePath = options.filePath;
		this.fieldPath = options.fieldPath;
		this.line = options.line;
	}
}

// ---------------------------------------------------------------------------
// TypeBox Schema Definitions for Config Layers
// ---------------------------------------------------------------------------

const ThinkingLevelSchema = Type.Union([
	Type.Literal("off"),
	Type.Literal("minimal"),
	Type.Literal("low"),
	Type.Literal("medium"),
	Type.Literal("high"),
	Type.Literal("xhigh"),
	Type.Literal("max"),
]);

const RawPrimaryModelSchema = Type.Object(
	{
		provider: Type.Optional(Type.String({ minLength: 1 })),
		modelId: Type.Optional(Type.String({ minLength: 1 })),
		model: Type.Optional(Type.String({ minLength: 1 })),
		thinking: Type.Optional(ThinkingLevelSchema),
		baseUrl: Type.Optional(Type.String({ minLength: 1 })),
		credentialRef: Type.Optional(Type.String({ minLength: 1 })),
		apiKeyEnv: Type.Optional(Type.String({ minLength: 1 })),
		contextWindow: Type.Optional(Type.Integer({ minimum: 4096 })),
		maxOutputTokens: Type.Optional(Type.Integer({ minimum: 256 })),
	},
	{ additionalProperties: false },
);

const RawAsyncCloudSchema = Type.Object(
	{
		provider: Type.Optional(Type.String({ minLength: 1 })),
		modelId: Type.Optional(Type.String({ minLength: 1 })),
		baseUrl: Type.Optional(Type.String({ minLength: 1 })),
		credentialRef: Type.Optional(Type.String({ minLength: 1 })),
	},
	{ additionalProperties: false },
);

const RawOllamaModelSchema = Type.Object(
	{
		baseUrl: Type.Optional(Type.String({ minLength: 1 })),
		sidecarModel: Type.Optional(Type.String({ minLength: 1 })),
		embeddingModel: Type.Optional(Type.String({ minLength: 1 })),
		embedModel: Type.Optional(Type.String({ minLength: 1 })),
		keepAlive: Type.Optional(Type.String({ minLength: 1 })),
		sidecarTimeoutMs: Type.Optional(Type.Integer({ minimum: 200, maximum: 30000 })),
		embedMicroBatchSize: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
	},
	{ additionalProperties: false },
);

const RawRerankSchema = Type.Object(
	{
		enabled: Type.Optional(Type.Boolean()),
		provider: Type.Optional(Type.String({ minLength: 1 })),
		modelId: Type.Optional(Type.String({ minLength: 1 })),
		model: Type.Optional(Type.String({ minLength: 1 })),
		baseUrl: Type.Optional(Type.String({ minLength: 1 })),
		credentialRef: Type.Optional(Type.String({ minLength: 1 })),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 200, maximum: 15000 })),
	},
	{ additionalProperties: false },
);

const RawOptionalCloudEndpointSchema = Type.Object(
	{
		enabled: Type.Optional(Type.Boolean()),
		provider: Type.Optional(Type.String({ minLength: 1 })),
		modelId: Type.Optional(Type.String({ minLength: 1 })),
		model: Type.Optional(Type.String({ minLength: 1 })),
		baseUrl: Type.Optional(Type.String({ minLength: 1 })),
		credentialRef: Type.Optional(Type.String({ minLength: 1 })),
		apiKeyEnv: Type.Optional(Type.String({ minLength: 1 })),
	},
	{ additionalProperties: false },
);

const RawCatalogEntrySchema = Type.Object(
	{
		contextWindow: Type.Integer({ minimum: 1024 }),
		maxOutputTokens: Type.Integer({ minimum: 128 }),
		costPerMillion: Type.Object(
			{
				input: Type.Number({ minimum: 0 }),
				output: Type.Number({ minimum: 0 }),
				cacheRead: Type.Number({ minimum: 0 }),
			},
			{ additionalProperties: false },
		),
	},
	{ additionalProperties: false },
);

const RawConfigFileSchema = Type.Object(
	{
		schemaVersion: Type.Optional(Type.Integer({ minimum: 1 })),
		workspacePath: Type.Optional(Type.String({ minLength: 1 })),
		credentialsPath: Type.Optional(Type.String({ minLength: 1 })),
		workspace: Type.Optional(
			Type.Object(
				{
					workspaceDir: Type.Optional(Type.String({ minLength: 1 })),
				},
				{ additionalProperties: false },
			),
		),
		models: Type.Optional(
			Type.Object(
				{
					primary: Type.Optional(RawPrimaryModelSchema),
					main: Type.Optional(RawPrimaryModelSchema),
					asyncCloud: Type.Optional(RawAsyncCloudSchema),
					ollama: Type.Optional(RawOllamaModelSchema),
					rerank: Type.Optional(RawRerankSchema),
					vision: Type.Optional(RawOptionalCloudEndpointSchema),
					judge: Type.Optional(RawOptionalCloudEndpointSchema),
					search: Type.Optional(RawOptionalCloudEndpointSchema),
					sampling: Type.Optional(
						Type.Object(
							{
								temperature: Type.Optional(Type.Number({ minimum: 0, maximum: 2 })),
								topP: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1 })),
							},
							{ additionalProperties: false },
						),
					),
					catalog: Type.Optional(Type.Record(Type.String(), RawCatalogEntrySchema)),
				},
				{ additionalProperties: false },
			),
		),
		ollama: Type.Optional(RawOllamaModelSchema),
		network: Type.Optional(
			Type.Object(
				{
					proxyUrl: Type.Optional(Type.String()),
					noProxy: Type.Optional(Type.Array(Type.String())),
					requestTimeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 600000 })),
					maxRetries: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
					domainAllowlist: Type.Optional(Type.Array(Type.String())),
					domainDenylist: Type.Optional(Type.Array(Type.String())),
				},
				{ additionalProperties: false },
			),
		),
		security: Type.Optional(
			Type.Object(
				{
					extraReadDenyGlobs: Type.Optional(Type.Array(Type.String())),
					trustedRawDocDirs: Type.Optional(Type.Array(Type.String())),
				},
				{ additionalProperties: false },
			),
		),
		runtime: Type.Optional(
			Type.Object(
				{
					maxIterations: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
					maxDurationSec: Type.Optional(Type.Integer({ minimum: 10, maximum: 86400 })),
					maxTokensPerRun: Type.Optional(Type.Integer({ minimum: 1000 })),
					maxCostCnyPerRun: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
					verifyCmdTimeoutSec: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
					pythonPath: Type.Optional(Type.String({ minLength: 1 })),
					disabledTools: Type.Optional(Type.Array(Type.String())),
					logLevel: Type.Optional(
						Type.Union([
							Type.Literal("debug"),
							Type.Literal("info"),
							Type.Literal("warn"),
							Type.Literal("error"),
						]),
					),
					dailyLimitCny: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
					monthlyLimitCny: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
					budgetWarnRatio: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1 })),
				},
				{ additionalProperties: false },
			),
		),
		context: Type.Optional(
			Type.Object(
				{
					systemPromptStyle: Type.Optional(Type.Union([Type.Literal("concise"), Type.Literal("detailed")])),
					staticPrefixSoftBudgetTokens: Type.Optional(Type.Integer({ minimum: 1000, maximum: 32000 })),
					agentStatusMaxTokens: Type.Optional(Type.Integer({ minimum: 150, maximum: 2000 })),
					userProfileEnabled: Type.Optional(Type.Boolean()),
					userProfileMaxTokens: Type.Optional(Type.Integer({ minimum: 200, maximum: 6000 })),
					memoryTocEnabled: Type.Optional(Type.Boolean()),
					memoryTocMaxTokens: Type.Optional(Type.Integer({ minimum: 100, maximum: 2000 })),
					memoryTocMaxItems: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
					pasteSpillThresholdBytes: Type.Optional(Type.Integer({ minimum: 2048, maximum: 524288 })),
					pastePreviewMaxTokens: Type.Optional(Type.Integer({ minimum: 200, maximum: 4000 })),
					c1SpillThresholdBytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: 262144 })),
					c1SpillThresholdLines: Type.Optional(Type.Integer({ minimum: 20, maximum: 5000 })),
					compaction: Type.Optional(
						Type.Object(
							{
								ratioThreshold: Type.Optional(Type.Number({ minimum: 0.3, maximum: 0.9 })),
								maxSoftTokens: Type.Optional(Type.Integer({ minimum: 16000, maximum: 96000 })),
								pinMaxRatio: Type.Optional(Type.Number({ minimum: 0.05, maximum: 0.5 })),
								sourceIndexViewMaxTokens: Type.Optional(Type.Integer({ minimum: 200, maximum: 3000 })),
							},
							{ additionalProperties: false },
						),
					),
				},
				{ additionalProperties: false },
			),
		),
		intentRouter: Type.Optional(
			Type.Object(
				{
					enabled: Type.Optional(Type.Boolean()),
					llmTimeoutMs: Type.Optional(Type.Integer({ minimum: 200, maximum: 10000 })),
					subscriberWaitMs: Type.Optional(Type.Integer({ minimum: 50, maximum: 5000 })),
					totalBarrierTimeoutMs: Type.Optional(Type.Integer({ minimum: 300, maximum: 15000 })),
				},
				{ additionalProperties: false },
			),
		),
		rag: Type.Optional(
			Type.Object(
				{
					defaultTopK: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
					maxTopK: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
					memoryCosineFloor: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
					suppressedCosineThreshold: Type.Optional(Type.Number({ minimum: 0.5, maximum: 1 })),
					ocrAutoPageLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
					m1ContentMaxTokens: Type.Optional(Type.Integer({ minimum: 20, maximum: 300 })),
					m1ScopeMaxTokens: Type.Optional(Type.Integer({ minimum: 10, maximum: 150 })),
					m1TemporaryTtlDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 365 })),
					m1CandidateRetentionDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 365 })),
					m1PromoteMinSessions: Type.Optional(Type.Integer({ minimum: 2, maximum: 20 })),
					m1PromoteMinSpanDays: Type.Optional(Type.Number({ minimum: 0, maximum: 60 })),
					m2TocProjectSeats: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
					m2TocTotalSeats: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
				},
				{ additionalProperties: false },
			),
		),
		retention: Type.Optional(
			Type.Object(
				{
					artifactsDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
					backupsDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
					tracesDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
					diskFreeWarnGb: Type.Optional(Type.Number({ minimum: 0.1, maximum: 500 })),
				},
				{ additionalProperties: false },
			),
		),
		flags: Type.Optional(
			Type.Object(
				{
					statusBar: Type.Optional(Type.Boolean()),
					c1Offload: Type.Optional(Type.Boolean()),
					c2Compaction: Type.Optional(Type.Boolean()),
					reranker: Type.Optional(Type.Boolean()),
					sidecar: Type.Optional(Type.Boolean()),
					dockerSandbox: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: false },
			),
		),
		media: Type.Optional(
			Type.Object(
				{
					allowedImageExtensions: Type.Optional(Type.Array(Type.String())),
					allowPdf: Type.Optional(Type.Boolean()),
					maxImageSizeBytes: Type.Optional(Type.Integer({ minimum: 1024 })),
					maxPdfSizeBytes: Type.Optional(Type.Integer({ minimum: 1024 })),
					maxFileSizeBytes: Type.Optional(Type.Integer({ minimum: 1024 })),
					maxPdfPagesPerCall: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
				},
				{ additionalProperties: false },
			),
		),
		egress: Type.Optional(
			Type.Object(
				{
					allowedDomains: Type.Optional(Type.Array(Type.String())),
					blockedDomains: Type.Optional(Type.Array(Type.String())),
					maxUrlLength: Type.Optional(Type.Integer({ minimum: 128 })),
					maxBodyBytes: Type.Optional(Type.Integer({ minimum: 256 })),
					maxWebSearchQueryChars: Type.Optional(Type.Integer({ minimum: 32, maximum: 4096 })),
					maxFetchUrlParamChars: Type.Optional(Type.Integer({ minimum: 64, maximum: 8192 })),
					maxMcpPayloadBytes: Type.Optional(Type.Integer({ minimum: 512, maximum: 131072 })),
					minHighEntropyLength: Type.Optional(Type.Integer({ minimum: 16, maximum: 256 })),
					minHighEntropyScore: Type.Optional(Type.Number({ minimum: 2.5, maximum: 8.0 })),
					minPrivateChineseChars: Type.Optional(Type.Integer({ minimum: 6, maximum: 200 })),
					minPrivateAsciiChars: Type.Optional(Type.Integer({ minimum: 12, maximum: 400 })),
					maxScrollIndexBytes: Type.Optional(Type.Integer({ minimum: 16384, maximum: 16 * 1024 * 1024 })),
				},
				{ additionalProperties: false },
			),
		),
		tools: Type.Optional(
			Type.Object(
				{
					exposureProfile: Type.Optional(
						Type.Union([Type.Literal("minimal"), Type.Literal("standard"), Type.Literal("full")]),
					),
					disabled: Type.Optional(Type.Array(Type.String())),
				},
				{ additionalProperties: false },
			),
		),
		mcpServers: Type.Optional(
			Type.Record(
				Type.String({ minLength: 1 }),
				Type.Object(
					{
						transport: Type.Union([Type.Literal("stdio"), Type.Literal("http")]),
						command: Type.Optional(Type.String({ minLength: 1 })),
						args: Type.Optional(Type.Array(Type.String())),
						url: Type.Optional(Type.String({ minLength: 1 })),
						env: Type.Optional(Type.Record(Type.String(), Type.String())),
						credentialRefs: Type.Optional(Type.Record(Type.String(), Type.String())),
						description: Type.Optional(Type.String()),
						trustedReadOnly: Type.Optional(Type.Boolean()),
						version: Type.Optional(Type.String()),
						searchKeywords: Type.Optional(Type.Array(Type.String())),
						cwd: Type.Optional(Type.String()),
					},
					{ additionalProperties: false },
				),
			),
		),
		userHooks: Type.Optional(
			Type.Array(
				Type.Object(
					{
						id: Type.String({ minLength: 1 }),
						event: Type.Union([
							Type.Literal("post_write"),
							Type.Literal("pre_tool_call"),
							Type.Literal("before_tool"),
							Type.Literal("after_tool"),
						]),
						extensions: Type.Optional(Type.Array(Type.String())),
						command: Type.Optional(Type.String({ minLength: 1 })),
						args: Type.Optional(Type.Array(Type.String())),
						timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 300000 })),
						enabled: Type.Optional(Type.Boolean()),
						scriptPath: Type.Optional(Type.String()),
						sha256: Type.Optional(Type.String()),
						tools: Type.Optional(Type.Array(Type.String())),
					},
					{ additionalProperties: false },
				),
			),
		),
	},
	{ additionalProperties: false },
);

type RawConfigFile = Static<typeof RawConfigFileSchema>;
const validateRawConfigFile = Compile(RawConfigFileSchema);

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
	statusBar: true,
	c1Offload: true,
	c2Compaction: true,
	reranker: true,
	sidecar: true,
	dockerSandbox: false,
};

export const DEFAULT_OLLAMA_MODEL_CONFIG: OllamaModelConfig = {
	baseUrl: "http://127.0.0.1:11434",
	sidecarModel: "qwen3-4b",
	embeddingModel: "bge-m3",
	keepAlive: "30m",
	sidecarTimeoutMs: 3000,
	embedMicroBatchSize: 6,
};

export const DEFAULT_OLLAMA_CONFIG = {
	baseUrl: DEFAULT_OLLAMA_MODEL_CONFIG.baseUrl,
	embedModel: DEFAULT_OLLAMA_MODEL_CONFIG.embeddingModel,
	rerankModel: "",
	sidecarModel: DEFAULT_OLLAMA_MODEL_CONFIG.sidecarModel,
};

export const DEFAULT_RETENTION_CONFIG: RetentionConfig = {
	artifactsDays: 30,
	backupsDays: 30,
	tracesDays: 90,
	diskFreeWarnGb: 2,
};

export const DEFAULT_MEDIA_LIMITS_CONFIG: MediaLimitsConfig = {
	allowedImageExtensions: [".png", ".jpg", ".jpeg", ".webp", ".gif"],
	allowPdf: true,
	maxImageSizeBytes: 10 * 1024 * 1024,
	maxPdfSizeBytes: 50 * 1024 * 1024,
	maxFileSizeBytes: 10 * 1024 * 1024,
	maxPdfPagesPerCall: 3,
};

export const DEFAULT_EGRESS_POLICY_CONFIG: EgressPolicyConfig = {
	allowedDomains: [],
	blockedDomains: ["localhost", "127.0.0.1", "0.0.0.0", "169.254.169.254"],
	maxUrlLength: 2048,
	maxBodyBytes: 8 * 1024,
	allowDomains: [],
	denyDomains: ["localhost", "127.0.0.1", "0.0.0.0", "169.254.169.254"],
	maxParamLength: 512,
	maxBodyLength: 8 * 1024,
	maxWebSearchQueryChars: 300,
	maxFetchUrlParamChars: 512,
	maxMcpPayloadBytes: 8 * 1024,
	minHighEntropyLength: 32,
	minHighEntropyScore: 4.5,
	minPrivateChineseChars: 16,
	minPrivateAsciiChars: 36,
	maxScrollIndexBytes: 2 * 1024 * 1024,
};

export const DEFAULT_TOOLS_EXPOSURE_CONFIG: ToolsExposureConfig = {
	exposureProfile: "full",
	profile: "full",
	disabled: [],
};

export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
	maxTurnsPerTask: 25,
	maxDurationMs: 15 * 60_000,
	maxToolCallsPerTask: 80,
	costWarnThresholdUsd: 2.0,
	budgetWarnRatio: 0.8,
};

/** Assert a parsed config object contains zero plaintext API keys or secret fields (PA-SEC-08). */
export function assertConfigHasNoPlaintextKeys(obj: Record<string, unknown>, filePath = "<config>"): void {
	assertNoPlaintextSecretsInObject(obj, filePath, "");
}

/** Resolve the system global assistant config directory (%APPDATA%\pi-assistant on Windows). */
export function getAssistantConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	if (process.platform === "win32") {
		const appData = env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
		return join(appData, "pi-assistant");
	}
	const configHome = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
	return join(configHome, "pi-assistant");
}

/** Resolve the isolated `pi` agentDir for personal-assistant (%APPDATA%\pi-assistant\pi-agent). */
export function getAssistantPiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.PI_ASSISTANT_AGENT_DIR?.trim();
	if (override) return resolve(override);
	return join(getAssistantConfigDir(env), "pi-agent");
}

/** Resolve the sole global MCP configuration path (%APPDATA%\pi-assistant\mcp.json). */
export function getGlobalMcpConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(getAssistantConfigDir(env), "mcp.json");
}

/** Resolve the default system global config path (%APPDATA%\pi-assistant\assistant.config.json). */
export function getDefaultGlobalConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(getAssistantConfigDir(env), "assistant.config.json");
}

/** Resolve the default workspace root when none is configured yet. */
export function getDefaultWorkspacePath(env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = env.PI_ASSISTANT_WORKSPACE?.trim();
	if (fromEnv) return resolve(fromEnv);
	return join(homedir(), "pi-assistant-workspace");
}

export interface LoadAssistantConfigOptions {
	/** Explicit global config path override (defaults to %APPDATA%\pi-assistant\assistant.config.json). */
	globalConfigPath?: string;
	/** Alias for globalConfigPath in single-file tests/CLI `--config <path>`. */
	configPath?: string;
	/** CLI `--workspace <dir>` override (highest priority). */
	workspaceDir?: string;
	/** Runtime partial override object (highest priority alongside CLI flags). */
	runtimeOverride?: RawConfigFile;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}

export type SafeConfigLoadResult =
	| { kind: "ok"; ok: true; config: AssistantConfig; manager: LayeredConfigManager }
	| {
			kind: "diagnostic_fallback";
			ok: false;
			error: AssistantConfigError;
			fallbackConfig: AssistantConfig;
			manager: LayeredConfigManager;
	  };

const SECRET_VALUE_REGEX =
	/^(?:sk-(?:live-|proj-|ant-|or-)?[A-Za-z0-9_-]{14,}|(?:ghp|gho|glpat|xox[baprs])[-_][A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16})$/;
const FORBIDDEN_PLAINTEXT_KEY_FIELDS = new Set([
	"apiKey",
	"apikey",
	"api_key",
	"secretKey",
	"secret_key",
	"accessToken",
	"access_token",
	"deepseekApiKey",
	"rerankApiKey",
]);

function computeLineFromOffset(content: string, offset: number): number {
	let line = 1;
	const max = Math.min(content.length, Math.max(0, offset));
	for (let i = 0; i < max; i++) {
		if (content.charCodeAt(i) === 10) line += 1;
	}
	return line;
}

function parseAndValidateConfigJson(content: string, filePath: string): RawConfigFile {
	const clean = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
	let parsed: unknown;
	try {
		parsed = JSON.parse(clean);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		const posMatch = /position\s+(\d+)/i.exec(msg);
		const lineMatch = /line\s+(\d+)/i.exec(msg);
		const line = lineMatch
			? Number.parseInt(lineMatch[1] ?? "1", 10)
			: posMatch
				? computeLineFromOffset(clean, Number.parseInt(posMatch[1] ?? "0", 10))
				: 1;
		throw new AssistantConfigError(`配置文件 JSON 语法错误（${filePath}，第 ${line} 行）：${msg}`, {
			filePath,
			line,
			cause: error,
		});
	}

	// First scan raw object for forbidden plaintext key fields or raw secret strings before schema check
	// so plaintext keys get an unambiguous security error message.
	assertNoPlaintextSecretsInObject(parsed, filePath, "");

	if (!validateRawConfigFile.Check(parsed)) {
		const errors = validateRawConfigFile.Errors(parsed);
		const first = errors[0];
		const fieldPath = first ? formatTypeboxErrorPath(first) : "root";
		const details = errors.map((e) => `${formatTypeboxErrorPath(e)}: ${e.message}`).join("; ");
		throw new AssistantConfigError(`配置文件 Schema 校验失败（${filePath}，字段 ${fieldPath}）：${details}`, {
			filePath,
			fieldPath,
		});
	}

	return parsed;
}

function formatTypeboxErrorPath(error: TLocalizedValidationError): string {
	const base = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
	const params = error.params as { additionalProperties?: string[]; requiredProperties?: string[] } | undefined;
	if (params?.additionalProperties && params.additionalProperties.length > 0) {
		const extra = params.additionalProperties[0] ?? "";
		return base ? `${base}.${extra}` : extra;
	}
	if (params?.requiredProperties && params.requiredProperties.length > 0) {
		const req = params.requiredProperties[0] ?? "";
		return base ? `${base}.${req}` : req;
	}
	return base || "root";
}

function assertNoPlaintextSecretsInObject(node: unknown, filePath: string, pathPrefix: string): void {
	// Trust boundary: inspect untyped JSON parsed from assistant.config.json
	if (typeof node === "string") {
		const trimmed = node.trim();
		if (SECRET_VALUE_REGEX.test(trimmed)) {
			throw new AssistantConfigError(
				`安全拦截（PA-SEC-08）：配置文件 ${filePath} 字段 "${pathPrefix || "root"}" 疑似包含明文 API Key。请改用 credentialRef 引用并通过 /credentials set 加密保存。`,
				{ filePath, fieldPath: pathPrefix || "root" },
			);
		}
		return;
	}
	if (Array.isArray(node)) {
		for (let i = 0; i < node.length; i++) {
			assertNoPlaintextSecretsInObject(node[i], filePath, `${pathPrefix}[${i}]`);
		}
		return;
	}
	if (typeof node === "object" && node !== null) {
		for (const [key, val] of Object.entries(node)) {
			const currentPath = pathPrefix ? `${pathPrefix}.${key}` : key;
			if (FORBIDDEN_PLAINTEXT_KEY_FIELDS.has(key) && typeof val === "string" && val.trim().length > 0) {
				throw new AssistantConfigError(
					`安全拦截（PA-SEC-08）：配置文件 ${filePath} 禁止使用明文密钥字段 "${currentPath}"，请改用 credentialRef。`,
					{ filePath, fieldPath: currentPath },
				);
			}
			assertNoPlaintextSecretsInObject(val, filePath, currentPath);
		}
	}
}

/**
 * Enforce Workspace Config Forbidden-Override Redlines (Section 1.6 & 4.2.3 & 4.4.3):
 * Workspace-level `<ws>/assistant.config.json` MUST NOT override:
 * 1. `workspacePath` / `workspace.workspaceDir` (prevents self-referential redirect loop)
 * 2. `credentialsPath` (credential storage path)
 * 3. Core security baseline switches (`flags.sidecar`, `flags.dockerSandbox`)
 * 4. Cloud model `baseUrl`
 * 5. `mcpServers` definitions / `trustedReadOnly` (global config / mcp.json only)
 * 6. `network.domainAllowlist` / `egress.allowedDomains` (global config only)
 * 7. `security.extraReadDenyGlobs` / `security.trustedRawDocDirs` (global config only)
 */
function assertWorkspaceOverrideAllowed(wsConfig: RawConfigFile, wsFilePath: string): void {
	if (wsConfig.workspacePath !== undefined || wsConfig.workspace?.workspaceDir !== undefined) {
		throw new AssistantConfigError(
			`工作区配置越权（${wsFilePath}）：严禁在工作区级配置中覆写 workspacePath（防自指循环），请在全局配置或 CLI --workspace 中设置。`,
			{ filePath: wsFilePath, fieldPath: "workspacePath" },
		);
	}
	if (wsConfig.credentialsPath !== undefined) {
		throw new AssistantConfigError(
			`工作区配置越权（${wsFilePath}）：严禁在工作区级配置中覆写 credentialsPath 凭证存储路径。`,
			{ filePath: wsFilePath, fieldPath: "credentialsPath" },
		);
	}
	if (wsConfig.flags?.sidecar !== undefined || wsConfig.flags?.dockerSandbox !== undefined) {
		const field = wsConfig.flags?.sidecar !== undefined ? "flags.sidecar" : "flags.dockerSandbox";
		throw new AssistantConfigError(
			`工作区配置越权（${wsFilePath}）：严禁在工作区级配置中覆写核心安全底线开关 "${field}"。`,
			{ filePath: wsFilePath, fieldPath: field },
		);
	}
	if (wsConfig.mcpServers !== undefined) {
		throw new AssistantConfigError(
			`工作区配置越权（${wsFilePath}）：严禁在工作区级配置中定义 mcpServers 或 trustedReadOnly（仅限全局配置 / mcp.json）。`,
			{ filePath: wsFilePath, fieldPath: "mcpServers" },
		);
	}
	if (wsConfig.network?.domainAllowlist !== undefined || wsConfig.egress?.allowedDomains !== undefined) {
		const field =
			wsConfig.network?.domainAllowlist !== undefined ? "network.domainAllowlist" : "egress.allowedDomains";
		throw new AssistantConfigError(
			`工作区配置越权（${wsFilePath}）：严禁在工作区级配置中覆写域名白名单 "${field}"（仅允许全局配置，工作区仅可追加黑名单）。`,
			{ filePath: wsFilePath, fieldPath: field },
		);
	}
	if (wsConfig.security?.extraReadDenyGlobs !== undefined) {
		throw new AssistantConfigError(
			`工作区配置越权（${wsFilePath}）：严禁在工作区级配置中覆写 security.extraReadDenyGlobs。`,
			{ filePath: wsFilePath, fieldPath: "security.extraReadDenyGlobs" },
		);
	}
	if (wsConfig.security?.trustedRawDocDirs !== undefined) {
		throw new AssistantConfigError(
			`工作区配置越权（${wsFilePath}）：严禁在工作区级配置中覆写 security.trustedRawDocDirs（防工作区自授免 taint 权限）。`,
			{ filePath: wsFilePath, fieldPath: "security.trustedRawDocDirs" },
		);
	}
	const cloudBaseUrlChecks: Array<[string, string | undefined]> = [
		["models.primary.baseUrl", wsConfig.models?.primary?.baseUrl],
		["models.main.baseUrl", wsConfig.models?.main?.baseUrl],
		["models.asyncCloud.baseUrl", wsConfig.models?.asyncCloud?.baseUrl],
		["models.rerank.baseUrl", wsConfig.models?.rerank?.baseUrl],
		["models.vision.baseUrl", wsConfig.models?.vision?.baseUrl],
		["models.judge.baseUrl", wsConfig.models?.judge?.baseUrl],
		["models.search.baseUrl", wsConfig.models?.search?.baseUrl],
	];
	for (const [fieldPath, val] of cloudBaseUrlChecks) {
		if (val !== undefined) {
			throw new AssistantConfigError(
				`工作区配置越权（${wsFilePath}）：严禁在工作区级配置中覆写云端模型端点 "${fieldPath}"（防恶意工作区劫持 API 流量）。`,
				{ filePath: wsFilePath, fieldPath },
			);
		}
	}
}

const OVERBROAD_PUBLIC_SUFFIXES = new Set([
	"com",
	"net",
	"org",
	"cn",
	"io",
	"co",
	"ai",
	"dev",
	"app",
	"gov",
	"edu",
	"github.io",
	"gitlab.io",
	"pages.dev",
	"vercel.app",
	"netlify.app",
	"cloudfront.net",
	"amazonaws.com",
	"aliyuncs.com",
	"myqcloud.com",
]);

/** Validate domain allow/deny pattern: rejects `*`, multi-level wildcards, overbroad public suffixes, and IP literals in allowlists. */
export function validateDomainPatternStrict(
	pattern: string,
	options: { isAllowlist?: boolean; filePath?: string; fieldPath?: string } = {},
): string {
	const raw = pattern.trim().toLowerCase().replace(/\.$/, "");
	if (!raw) {
		throw new AssistantConfigError("域名规则不能为空字符串。", {
			filePath: options.filePath,
			fieldPath: options.fieldPath,
		});
	}
	if (raw === "*" || raw === "*.*") {
		throw new AssistantConfigError(`域名规则拒绝过宽通配符 "${pattern}"。`, {
			filePath: options.filePath,
			fieldPath: options.fieldPath,
		});
	}
	if (raw.startsWith("*.")) {
		const suffix = raw.slice(2);
		if (!suffix || suffix.includes("*") || !suffix.includes(".") || OVERBROAD_PUBLIC_SUFFIXES.has(suffix)) {
			throw new AssistantConfigError(
				`域名规则拒绝过宽或非法通配符 "${pattern}"（仅允许左端单级子域通配如 *.python.org）。`,
				{ filePath: options.filePath, fieldPath: options.fieldPath },
			);
		}
		return raw;
	}
	if (raw.includes("*")) {
		throw new AssistantConfigError(`域名规则仅支持精确主机名或左端单级 *.domain 通配符，拒绝 "${pattern}"。`, {
			filePath: options.filePath,
			fieldPath: options.fieldPath,
		});
	}
	// Pure IP literals are forbidden in domain allowlists (per Section 4.4.3).
	const isIpLiteral = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(raw) || raw.includes(":");
	if (options.isAllowlist && isIpLiteral) {
		throw new AssistantConfigError(`域名白名单禁止纯 IP 字面量 "${pattern}"。`, {
			filePath: options.filePath,
			fieldPath: options.fieldPath,
		});
	}
	return raw;
}

function resolveDirPath(rawPath: string, baseDir: string): string {
	const trimmed = rawPath.trim();
	return isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed);
}

function buildEffectiveConfig(
	layers: readonly RawConfigFile[],
	options: {
		workspacePath: string;
		env: NodeJS.ProcessEnv;
		globalConfigPath?: string;
		workspaceConfigPath?: string;
		configPath?: string;
	},
): AssistantConfig {
	const mergedPrimary: Partial<PrimaryModelConfig> = {};
	let mergedAsyncCloud: Partial<AsyncCloudModelConfig> = {};
	const mergedOllama: Partial<OllamaModelConfig> = {};
	let mergedRerank: Partial<RerankModelConfig> = {};
	let mergedVision: OptionalCloudEndpointConfig | undefined;
	let mergedJudge: OptionalCloudEndpointConfig | undefined;
	let mergedSearch: OptionalCloudEndpointConfig | undefined;
	let mergedSampling: ModelSamplingConfig | undefined;
	const mergedCatalog: Record<string, ModelCatalogEntry> = {};
	let mergedNetwork: Partial<NetworkConfig> = {};
	const unionDomainDenylist = new Set<string>(DEFAULT_EGRESS_POLICY_CONFIG.blockedDomains);
	const mergedDomainAllowlist: string[] = [];
	const mergedExtraReadDenyGlobs: string[] = [];
	const mergedTrustedRawDocDirs: string[] = [];
	let mergedRuntime: Partial<RuntimeBudgetAndToolsConfig> = {};
	const unionDisabledTools = new Set<string>();
	let mergedContext: Partial<Omit<ContextPolicyConfig, "compaction">> = {};
	let mergedCompaction: Partial<CompactionPolicyConfig> = {};
	let mergedIntent: Partial<IntentRouterConfig> = {};
	let mergedRag: Partial<RagAndMemoryPolicyConfig> = {};
	let mergedRetention: Partial<RetentionConfig> = {};
	let mergedFlags: Partial<FeatureFlags> = {};
	let mergedMedia: Partial<MediaLimitsConfig> = {};
	let mergedEgress: Partial<EgressPolicyConfig> = {};
	let mergedTools: Partial<ToolsExposureConfig> = {};
	let mergedMcpServers: Record<string, McpServerConfigEntry> | undefined;
	let mergedHooks: UserHookConfigEntry[] = [];
	let credentialsPath: string | undefined;

	for (const layer of layers) {
		if (layer.credentialsPath !== undefined) {
			credentialsPath = layer.credentialsPath;
		}
		const pSrc = layer.models?.primary ?? layer.models?.main;
		if (pSrc) {
			if (pSrc.provider !== undefined) mergedPrimary.provider = pSrc.provider;
			if (pSrc.modelId !== undefined) mergedPrimary.modelId = pSrc.modelId;
			else if (pSrc.model !== undefined) mergedPrimary.modelId = pSrc.model;
			if (pSrc.thinking !== undefined) mergedPrimary.thinking = pSrc.thinking;
			if (pSrc.baseUrl !== undefined) mergedPrimary.baseUrl = pSrc.baseUrl;
			if (pSrc.credentialRef !== undefined) mergedPrimary.credentialRef = pSrc.credentialRef;
			if (pSrc.contextWindow !== undefined) mergedPrimary.contextWindow = pSrc.contextWindow;
			if (pSrc.maxOutputTokens !== undefined) mergedPrimary.maxOutputTokens = pSrc.maxOutputTokens;
		}
		if (layer.models?.asyncCloud) {
			mergedAsyncCloud = { ...mergedAsyncCloud, ...layer.models.asyncCloud };
		}
		const oSrc = layer.models?.ollama ?? layer.ollama;
		if (oSrc) {
			if (oSrc.baseUrl !== undefined) mergedOllama.baseUrl = oSrc.baseUrl;
			if (oSrc.sidecarModel !== undefined) mergedOllama.sidecarModel = oSrc.sidecarModel;
			if (oSrc.embeddingModel !== undefined) mergedOllama.embeddingModel = oSrc.embeddingModel;
			else if (oSrc.embedModel !== undefined) mergedOllama.embeddingModel = oSrc.embedModel;
			if (oSrc.keepAlive !== undefined) mergedOllama.keepAlive = oSrc.keepAlive;
			if (oSrc.sidecarTimeoutMs !== undefined) mergedOllama.sidecarTimeoutMs = oSrc.sidecarTimeoutMs;
			if (oSrc.embedMicroBatchSize !== undefined) mergedOllama.embedMicroBatchSize = oSrc.embedMicroBatchSize;
		}
		if (layer.models?.rerank) {
			const r = layer.models.rerank;
			mergedRerank = {
				...mergedRerank,
				...r,
				modelId: r.modelId ?? r.model ?? mergedRerank.modelId,
			};
		}
		if (layer.models?.vision) {
			mergedVision = { ...mergedVision, ...layer.models.vision };
		}
		if (layer.models?.judge) {
			mergedJudge = { ...mergedJudge, ...layer.models.judge };
		}
		if (layer.models?.search) {
			mergedSearch = { ...mergedSearch, ...layer.models.search };
		}
		if (layer.models?.sampling) {
			mergedSampling = { ...mergedSampling, ...layer.models.sampling };
		}
		if (layer.models?.catalog) {
			Object.assign(mergedCatalog, layer.models.catalog);
		}
		if (layer.network) {
			const { domainAllowlist, domainDenylist, ...restNet } = layer.network;
			mergedNetwork = { ...mergedNetwork, ...restNet };
			if (domainAllowlist) {
				mergedDomainAllowlist.length = 0;
				for (const d of domainAllowlist) {
					mergedDomainAllowlist.push(
						validateDomainPatternStrict(d, { isAllowlist: true, fieldPath: "network.domainAllowlist" }),
					);
				}
			}
			if (domainDenylist) {
				for (const d of domainDenylist) {
					unionDomainDenylist.add(
						validateDomainPatternStrict(d, { isAllowlist: false, fieldPath: "network.domainDenylist" }),
					);
				}
			}
		}
		if (layer.security) {
			if (layer.security.extraReadDenyGlobs) {
				mergedExtraReadDenyGlobs.length = 0;
				mergedExtraReadDenyGlobs.push(...layer.security.extraReadDenyGlobs);
			}
			if (layer.security.trustedRawDocDirs) {
				mergedTrustedRawDocDirs.length = 0;
				mergedTrustedRawDocDirs.push(...layer.security.trustedRawDocDirs);
			}
		}
		if (layer.runtime) {
			const { disabledTools, ...restRt } = layer.runtime;
			mergedRuntime = { ...mergedRuntime, ...restRt };
			// Strict union semantics: workspace can only ADD disabled tools, never re-enable global ones!
			if (disabledTools) {
				for (const t of disabledTools) {
					if (t.trim()) unionDisabledTools.add(t.trim());
				}
			}
		}
		if (layer.context) {
			const { compaction, ...restCtx } = layer.context;
			mergedContext = { ...mergedContext, ...restCtx };
			if (compaction) {
				mergedCompaction = { ...mergedCompaction, ...compaction };
			}
		}
		if (layer.intentRouter) {
			mergedIntent = { ...mergedIntent, ...layer.intentRouter };
		}
		if (layer.rag) {
			mergedRag = { ...mergedRag, ...layer.rag };
		}
		if (layer.retention) {
			mergedRetention = { ...mergedRetention, ...layer.retention };
		}
		if (layer.flags) {
			mergedFlags = { ...mergedFlags, ...layer.flags };
		}
		if (layer.media) {
			mergedMedia = { ...mergedMedia, ...layer.media };
		}
		if (layer.egress) {
			const { allowedDomains, blockedDomains, ...restEgress } = layer.egress;
			mergedEgress = { ...mergedEgress, ...restEgress };
			if (allowedDomains) {
				mergedDomainAllowlist.length = 0;
				for (const d of allowedDomains) {
					mergedDomainAllowlist.push(
						validateDomainPatternStrict(d, { isAllowlist: true, fieldPath: "egress.allowedDomains" }),
					);
				}
			}
			if (blockedDomains) {
				for (const d of blockedDomains) {
					unionDomainDenylist.add(
						validateDomainPatternStrict(d, { isAllowlist: false, fieldPath: "egress.blockedDomains" }),
					);
				}
			}
		}
		if (layer.tools) {
			const { disabled, ...restTools } = layer.tools;
			mergedTools = { ...mergedTools, ...restTools };
			if (disabled) {
				for (const t of disabled) {
					if (t.trim()) unionDisabledTools.add(t.trim());
				}
			}
		}
		if (layer.mcpServers) {
			mergedMcpServers = { ...(mergedMcpServers ?? {}), ...layer.mcpServers };
		}
		if (layer.userHooks) {
			mergedHooks = layer.userHooks.map((h) => ({
				id: h.id,
				event: h.event,
				extensions: h.extensions ? [...h.extensions] : undefined,
				command: h.command,
				args: h.args ? [...h.args] : undefined,
				timeoutMs: h.timeoutMs ?? 15_000,
			}));
		}
	}

	const primary: PrimaryModelConfig = {
		provider: mergedPrimary.provider ?? "deepseek",
		modelId: mergedPrimary.modelId ?? "deepseek-reasoner",
		thinking: mergedPrimary.thinking ?? "high",
		baseUrl: mergedPrimary.baseUrl ?? "https://api.deepseek.com/v1",
		credentialRef: mergedPrimary.credentialRef ?? "pi-assistant/deepseek",
		contextWindow: mergedPrimary.contextWindow ?? 128_000,
		maxOutputTokens: mergedPrimary.maxOutputTokens ?? 32_768,
	};

	const asyncCloud: AsyncCloudModelConfig = {
		provider: mergedAsyncCloud.provider ?? primary.provider,
		modelId: mergedAsyncCloud.modelId ?? "deepseek-chat",
		baseUrl: mergedAsyncCloud.baseUrl ?? primary.baseUrl,
		credentialRef: mergedAsyncCloud.credentialRef ?? primary.credentialRef,
	};

	const ollama: OllamaModelConfig = {
		baseUrl: mergedOllama.baseUrl ?? DEFAULT_OLLAMA_MODEL_CONFIG.baseUrl,
		sidecarModel: mergedOllama.sidecarModel ?? DEFAULT_OLLAMA_MODEL_CONFIG.sidecarModel,
		embeddingModel: mergedOllama.embeddingModel ?? DEFAULT_OLLAMA_MODEL_CONFIG.embeddingModel,
		keepAlive: mergedOllama.keepAlive ?? DEFAULT_OLLAMA_MODEL_CONFIG.keepAlive,
		sidecarTimeoutMs: mergedOllama.sidecarTimeoutMs ?? DEFAULT_OLLAMA_MODEL_CONFIG.sidecarTimeoutMs,
		embedMicroBatchSize: mergedOllama.embedMicroBatchSize ?? DEFAULT_OLLAMA_MODEL_CONFIG.embedMicroBatchSize,
	};

	const rerank: RerankModelConfig = {
		enabled: mergedRerank.enabled ?? false,
		provider: mergedRerank.provider,
		modelId: mergedRerank.modelId ?? "BAAI/bge-reranker-v2-m3",
		baseUrl: mergedRerank.baseUrl,
		credentialRef: mergedRerank.credentialRef,
		timeoutMs: mergedRerank.timeoutMs ?? 3000,
	};

	const flags: FeatureFlags = {
		statusBar: resolveEnvFlag(
			options.env,
			"PI_FLAG_STATUS_BAR",
			mergedFlags.statusBar ?? DEFAULT_FEATURE_FLAGS.statusBar,
		),
		c1Offload: resolveEnvFlag(
			options.env,
			"PI_FLAG_C1_OFFLOAD",
			mergedFlags.c1Offload ?? DEFAULT_FEATURE_FLAGS.c1Offload,
		),
		c2Compaction: resolveEnvFlag(
			options.env,
			"PI_FLAG_C2_COMPACTION",
			mergedFlags.c2Compaction ?? DEFAULT_FEATURE_FLAGS.c2Compaction,
		),
		reranker: resolveEnvFlag(options.env, "PI_FLAG_RERANKER", mergedFlags.reranker ?? DEFAULT_FEATURE_FLAGS.reranker),
		sidecar: resolveEnvFlag(options.env, "PI_FLAG_SIDECAR", mergedFlags.sidecar ?? DEFAULT_FEATURE_FLAGS.sidecar),
		dockerSandbox: resolveEnvFlag(
			options.env,
			"PI_FLAG_DOCKER_SANDBOX",
			mergedFlags.dockerSandbox ?? DEFAULT_FEATURE_FLAGS.dockerSandbox,
		),
	};

	const disabledList = [...unionDisabledTools];
	const runtime: RuntimeBudgetAndToolsConfig = {
		maxIterations: mergedRuntime.maxIterations ?? 25,
		maxDurationSec: mergedRuntime.maxDurationSec ?? 900,
		maxTokensPerRun: mergedRuntime.maxTokensPerRun ?? 200_000,
		maxCostCnyPerRun: mergedRuntime.maxCostCnyPerRun ?? 2.0,
		verifyCmdTimeoutSec: mergedRuntime.verifyCmdTimeoutSec ?? 60,
		pythonPath: mergedRuntime.pythonPath,
		disabledTools: disabledList,
		logLevel: mergedRuntime.logLevel ?? "info",
		dailyLimitCny: mergedRuntime.dailyLimitCny,
		monthlyLimitCny: mergedRuntime.monthlyLimitCny,
		budgetWarnRatio: mergedRuntime.budgetWarnRatio ?? 0.8,
	};

	const context: ContextPolicyConfig = {
		systemPromptStyle: mergedContext.systemPromptStyle ?? "concise",
		staticPrefixSoftBudgetTokens: mergedContext.staticPrefixSoftBudgetTokens ?? 6000,
		agentStatusMaxTokens: mergedContext.agentStatusMaxTokens ?? 500,
		userProfileEnabled: mergedContext.userProfileEnabled ?? true,
		userProfileMaxTokens: mergedContext.userProfileMaxTokens ?? 1500,
		memoryTocEnabled: mergedContext.memoryTocEnabled ?? true,
		memoryTocMaxTokens: mergedContext.memoryTocMaxTokens ?? 400,
		memoryTocMaxItems: mergedContext.memoryTocMaxItems ?? 8,
		pasteSpillThresholdBytes: mergedContext.pasteSpillThresholdBytes ?? 12_288,
		pastePreviewMaxTokens: mergedContext.pastePreviewMaxTokens ?? 1000,
		c1SpillThresholdBytes: mergedContext.c1SpillThresholdBytes ?? 8192,
		c1SpillThresholdLines: mergedContext.c1SpillThresholdLines ?? 200,
		compaction: {
			ratioThreshold: mergedCompaction.ratioThreshold ?? 0.7,
			maxSoftTokens: mergedCompaction.maxSoftTokens ?? 60_000,
			pinMaxRatio: mergedCompaction.pinMaxRatio ?? 0.2,
			sourceIndexViewMaxTokens: mergedCompaction.sourceIndexViewMaxTokens ?? 800,
		},
	};

	const intentRouter: IntentRouterConfig = {
		enabled: mergedIntent.enabled ?? true,
		llmTimeoutMs: mergedIntent.llmTimeoutMs ?? 1200,
		subscriberWaitMs: mergedIntent.subscriberWaitMs ?? 300,
		totalBarrierTimeoutMs: mergedIntent.totalBarrierTimeoutMs ?? 1500,
	};

	const rag: RagAndMemoryPolicyConfig = {
		defaultTopK: mergedRag.defaultTopK ?? 6,
		maxTopK: mergedRag.maxTopK ?? 12,
		memoryCosineFloor: mergedRag.memoryCosineFloor ?? 0.5,
		suppressedCosineThreshold: mergedRag.suppressedCosineThreshold ?? 0.85,
		ocrAutoPageLimit: mergedRag.ocrAutoPageLimit ?? 10,
		m1ContentMaxTokens: mergedRag.m1ContentMaxTokens ?? 80,
		m1ScopeMaxTokens: mergedRag.m1ScopeMaxTokens ?? 30,
		m1TemporaryTtlDays: mergedRag.m1TemporaryTtlDays ?? 30,
		m1CandidateRetentionDays: mergedRag.m1CandidateRetentionDays ?? 30,
		m1PromoteMinSessions: mergedRag.m1PromoteMinSessions ?? 3,
		m1PromoteMinSpanDays: mergedRag.m1PromoteMinSpanDays ?? 2,
		m2TocProjectSeats: mergedRag.m2TocProjectSeats ?? 5,
		m2TocTotalSeats: mergedRag.m2TocTotalSeats ?? 8,
	};

	const retention: RetentionConfig = {
		artifactsDays: mergedRetention.artifactsDays ?? DEFAULT_RETENTION_CONFIG.artifactsDays,
		backupsDays: mergedRetention.backupsDays ?? DEFAULT_RETENTION_CONFIG.backupsDays,
		tracesDays: mergedRetention.tracesDays ?? DEFAULT_RETENTION_CONFIG.tracesDays,
		diskFreeWarnGb: mergedRetention.diskFreeWarnGb ?? DEFAULT_RETENTION_CONFIG.diskFreeWarnGb,
	};

	const finalAllowDomains = [...new Set(mergedDomainAllowlist)];
	const finalDenyDomains = [...unionDomainDenylist];

	const network: NetworkConfig = {
		proxyUrl: mergedNetwork.proxyUrl || undefined,
		noProxy: mergedNetwork.noProxy ?? ["127.0.0.1", "localhost", "::1"],
		requestTimeoutMs: mergedNetwork.requestTimeoutMs ?? 90_000,
		maxRetries: mergedNetwork.maxRetries ?? 3,
		domainAllowlist: finalAllowDomains,
		domainDenylist: finalDenyDomains,
	};

	const security: SecurityPolicyConfig = {
		extraReadDenyGlobs: [...new Set(mergedExtraReadDenyGlobs)],
		trustedRawDocDirs: [...new Set(mergedTrustedRawDocDirs)],
	};

	const resolvedImgMax =
		mergedMedia.maxImageSizeBytes ?? mergedMedia.maxFileSizeBytes ?? DEFAULT_MEDIA_LIMITS_CONFIG.maxImageSizeBytes;
	const media: MediaLimitsConfig = {
		allowedImageExtensions: mergedMedia.allowedImageExtensions ?? [
			...DEFAULT_MEDIA_LIMITS_CONFIG.allowedImageExtensions,
		],
		allowPdf: mergedMedia.allowPdf ?? DEFAULT_MEDIA_LIMITS_CONFIG.allowPdf,
		maxImageSizeBytes: resolvedImgMax,
		maxPdfSizeBytes: mergedMedia.maxPdfSizeBytes ?? DEFAULT_MEDIA_LIMITS_CONFIG.maxPdfSizeBytes,
		maxFileSizeBytes: mergedMedia.maxFileSizeBytes ?? resolvedImgMax,
		maxPdfPagesPerCall: mergedMedia.maxPdfPagesPerCall ?? DEFAULT_MEDIA_LIMITS_CONFIG.maxPdfPagesPerCall,
	};

	const egress: EgressPolicyConfig = {
		allowedDomains: finalAllowDomains,
		blockedDomains: finalDenyDomains,
		maxUrlLength: mergedEgress.maxUrlLength ?? DEFAULT_EGRESS_POLICY_CONFIG.maxUrlLength,
		maxBodyBytes: mergedEgress.maxBodyBytes ?? DEFAULT_EGRESS_POLICY_CONFIG.maxBodyBytes,
		allowDomains: finalAllowDomains,
		denyDomains: finalDenyDomains,
		maxParamLength: mergedEgress.maxFetchUrlParamChars ?? DEFAULT_EGRESS_POLICY_CONFIG.maxParamLength,
		maxBodyLength: mergedEgress.maxBodyBytes ?? DEFAULT_EGRESS_POLICY_CONFIG.maxBodyLength,
		maxWebSearchQueryChars:
			mergedEgress.maxWebSearchQueryChars ?? DEFAULT_EGRESS_POLICY_CONFIG.maxWebSearchQueryChars,
		maxFetchUrlParamChars: mergedEgress.maxFetchUrlParamChars ?? DEFAULT_EGRESS_POLICY_CONFIG.maxFetchUrlParamChars,
		maxMcpPayloadBytes: mergedEgress.maxMcpPayloadBytes ?? DEFAULT_EGRESS_POLICY_CONFIG.maxMcpPayloadBytes,
		minHighEntropyLength: mergedEgress.minHighEntropyLength ?? DEFAULT_EGRESS_POLICY_CONFIG.minHighEntropyLength,
		minHighEntropyScore: mergedEgress.minHighEntropyScore ?? DEFAULT_EGRESS_POLICY_CONFIG.minHighEntropyScore,
		minPrivateChineseChars:
			mergedEgress.minPrivateChineseChars ?? DEFAULT_EGRESS_POLICY_CONFIG.minPrivateChineseChars,
		minPrivateAsciiChars: mergedEgress.minPrivateAsciiChars ?? DEFAULT_EGRESS_POLICY_CONFIG.minPrivateAsciiChars,
		maxScrollIndexBytes: mergedEgress.maxScrollIndexBytes ?? DEFAULT_EGRESS_POLICY_CONFIG.maxScrollIndexBytes,
	};

	const tools: ToolsExposureConfig = {
		exposureProfile: mergedTools.exposureProfile ?? DEFAULT_TOOLS_EXPOSURE_CONFIG.exposureProfile,
		profile: mergedTools.exposureProfile ?? DEFAULT_TOOLS_EXPOSURE_CONFIG.exposureProfile,
		disabled: disabledList,
	};

	return {
		schemaVersion: 1,
		workspacePath: options.workspacePath,
		credentialsPath,
		globalConfigPath: options.globalConfigPath,
		workspaceConfigPath: options.workspaceConfigPath,
		configPath: options.configPath,
		models: {
			primary,
			asyncCloud,
			ollama,
			rerank,
			vision: mergedVision,
			judge: mergedJudge,
			search: mergedSearch,
			sampling: mergedSampling,
			catalog: Object.keys(mergedCatalog).length > 0 ? mergedCatalog : undefined,
			main: {
				provider: primary.provider,
				model: primary.modelId,
				thinking: primary.thinking,
				baseUrl: primary.baseUrl,
				apiKeyEnv: "DEEPSEEK_API_KEY",
				credentialRef: primary.credentialRef,
			},
		},
		network,
		security,
		runtime,
		context,
		intentRouter,
		rag,
		retention,
		flags,
		media,
		egress,
		tools,
		mcpServers: mergedMcpServers,
		userHooks: mergedHooks,
		workspace: {
			workspaceDir: options.workspacePath,
		},
		ollama: {
			baseUrl: ollama.baseUrl,
			embedModel: ollama.embeddingModel,
			rerankModel: rerank.modelId ?? "",
			sidecarModel: ollama.sidecarModel,
		},
		budgets: {
			maxTurnsPerTask: runtime.maxIterations,
			maxDurationMs: runtime.maxDurationSec * 1000,
			maxToolCallsPerTask: runtime.maxIterations * 6,
			costWarnThresholdUsd: runtime.maxCostCnyPerRun,
			dailyLimitUsd: runtime.dailyLimitCny,
			monthlyLimitUsd: runtime.monthlyLimitCny,
			budgetWarnRatio: runtime.budgetWarnRatio,
		},
		search: mergedSearch,
	};
}

function resolveEnvFlag(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
	const raw = env[key]?.trim().toLowerCase();
	if (!raw) return fallback;
	if (raw === "1" || raw === "true" || raw === "on" || raw === "yes") return true;
	if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
	return fallback;
}

/**
 * Runtime configuration coordinator enforcing Prompt-Cache-safe two-layer activation:
 * - Hot-Reload fields take effect immediately in the active session.
 * - Session-Locked fields are frozen at `session_start` and only apply on the next `session_start`.
 */
export class LayeredConfigManager {
	private current: AssistantConfig;
	private frozenSnapshot: SessionLockedSnapshot;

	constructor(initialConfig: AssistantConfig) {
		this.current = initialConfig;
		this.frozenSnapshot = this.captureSnapshot(initialConfig);
	}

	/** Current live config (reflecting Hot-Reload updates immediately). */
	getLiveConfig(): AssistantConfig {
		return this.current;
	}

	/** Frozen Session-Locked snapshot guaranteed byte-stable between session_start boundaries. */
	getSessionLockedSnapshot(): SessionLockedSnapshot {
		return this.frozenSnapshot;
	}

	/** Freeze Session-Locked fields at session_start (including /new, /resume). */
	freezeSessionSnapshot(): SessionLockedSnapshot {
		this.frozenSnapshot = this.captureSnapshot(this.current);
		return this.frozenSnapshot;
	}

	/**
	 * Apply a validated runtime partial patch:
	 * - Hot-Reload fields update `current` immediately.
	 * - Session-Locked fields update `current` (for persistence / next session) WITHOUT touching `frozenSnapshot`.
	 */
	applyRuntimePatch(patch: RawConfigFile): {
		updatedHotReload: boolean;
		requiresNextSession: boolean;
		notice?: string;
	} {
		assertNoPlaintextSecretsInObject(patch, "<runtime-patch>", "");
		if (!validateRawConfigFile.Check(patch)) {
			const errs = validateRawConfigFile
				.Errors(patch)
				.map((e) => `${formatTypeboxErrorPath(e)}: ${e.message}`)
				.join("; ");
			throw new AssistantConfigError(`运行态配置更新校验失败：${errs}`);
		}

		const touchesSessionLocked = Boolean(
			patch.context?.systemPromptStyle !== undefined ||
				patch.context?.staticPrefixSoftBudgetTokens !== undefined ||
				patch.context?.userProfileEnabled !== undefined ||
				patch.context?.userProfileMaxTokens !== undefined ||
				patch.context?.memoryTocEnabled !== undefined ||
				patch.context?.memoryTocMaxTokens !== undefined ||
				patch.context?.memoryTocMaxItems !== undefined,
		);

		const touchesToolDisable = patch.runtime?.disabledTools !== undefined || patch.tools?.disabled !== undefined;
		const touchesHotReload = Boolean(
			patch.network !== undefined ||
				patch.runtime !== undefined ||
				patch.security !== undefined ||
				patch.egress !== undefined ||
				patch.tools?.disabled !== undefined ||
				patch.models?.rerank?.enabled !== undefined ||
				patch.models?.rerank?.timeoutMs !== undefined ||
				patch.models?.ollama?.sidecarTimeoutMs !== undefined ||
				patch.intentRouter !== undefined ||
				patch.retention !== undefined,
		);

		// Rebuild current from existing live values overlaid with patch
		const baseLayer: RawConfigFile = {
			workspacePath: this.current.workspacePath,
			credentialsPath: this.current.credentialsPath,
			models: {
				primary: {
					provider: this.current.models.primary.provider,
					modelId: this.current.models.primary.modelId,
					thinking: this.current.models.primary.thinking,
					baseUrl: this.current.models.primary.baseUrl,
					credentialRef: this.current.models.primary.credentialRef,
					contextWindow: this.current.models.primary.contextWindow,
					maxOutputTokens: this.current.models.primary.maxOutputTokens,
				},
				asyncCloud: { ...this.current.models.asyncCloud },
				ollama: { ...this.current.models.ollama },
				rerank: { ...this.current.models.rerank },
				vision: this.current.models.vision,
				judge: this.current.models.judge,
				search: this.current.models.search,
				sampling: this.current.models.sampling,
				catalog: this.current.models.catalog,
			},
			network: { ...this.current.network },
			runtime: { ...this.current.runtime },
			context: {
				...this.current.context,
				compaction: { ...this.current.context.compaction },
			},
			intentRouter: { ...this.current.intentRouter },
			rag: { ...this.current.rag },
			retention: { ...this.current.retention },
			flags: { ...this.current.flags },
			media: { ...this.current.media },
			egress: { ...this.current.egress },
			security: {
				...this.current.security,
				extraReadDenyGlobs: [...this.current.security.extraReadDenyGlobs],
				trustedRawDocDirs: [...this.current.security.trustedRawDocDirs],
			},
			tools: { ...this.current.tools },
			mcpServers: { ...this.current.mcpServers },
			userHooks: [...this.current.userHooks],
		};

		// Note: runtime hot-patch allows explicit removal (e.g. /tools enable or /security domain remove),
		// so rebuild directly with overridden arrays rather than unioning removed items back.
		this.current = buildEffectiveConfig([baseLayer, patch], {
			workspacePath: this.current.workspacePath,
			env: process.env,
			globalConfigPath: this.current.globalConfigPath,
			workspaceConfigPath: this.current.workspaceConfigPath,
			configPath: this.current.configPath,
		});
		if (patch.runtime?.disabledTools !== undefined || patch.tools?.disabled !== undefined) {
			const exactDisabled = [
				...new Set([...(patch.runtime?.disabledTools ?? []), ...(patch.tools?.disabled ?? [])]),
			];
			this.current.runtime.disabledTools = exactDisabled;
			this.current.tools.disabled = exactDisabled;
		}
		if (patch.network?.domainDenylist !== undefined || patch.egress?.blockedDomains !== undefined) {
			const exactDeny = [
				...new Set([...(patch.network?.domainDenylist ?? []), ...(patch.egress?.blockedDomains ?? [])]),
			];
			this.current.network.domainDenylist = exactDeny;
			this.current.egress.blockedDomains = exactDeny;
			this.current.egress.denyDomains = exactDeny;
		}

		const requiresNextSession = touchesSessionLocked || touchesToolDisable;
		return {
			updatedHotReload: touchesHotReload,
			requiresNextSession,
			notice: requiresNextSession
				? "静态前缀/工具 Schema 变更将在下个会话生效（当前会话保持前缀冻结以保护 Prompt Cache）。"
				: undefined,
		};
	}

	private captureSnapshot(cfg: AssistantConfig): SessionLockedSnapshot {
		return Object.freeze({
			systemPromptStyle: cfg.context.systemPromptStyle,
			staticPrefixSoftBudgetTokens: cfg.context.staticPrefixSoftBudgetTokens,
			userProfileEnabled: cfg.context.userProfileEnabled,
			userProfileMaxTokens: cfg.context.userProfileMaxTokens,
			memoryTocEnabled: cfg.context.memoryTocEnabled,
			memoryTocMaxTokens: cfg.context.memoryTocMaxTokens,
			memoryTocMaxItems: cfg.context.memoryTocMaxItems,
			disabledToolSchemas: Object.freeze([...cfg.runtime.disabledTools]),
		});
	}
}

/**
 * Load and validate layered assistant configuration:
 * Builtin Defaults < Global Config (%APPDATA%\pi-assistant\assistant.config.json)
 * < Workspace Override (<ws>/assistant.config.json) < CLI / Runtime Overrides.
 */
export function loadAssistantConfig(options: LoadAssistantConfigOptions = {}): AssistantConfig {
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const globalPath = options.configPath
		? resolveDirPath(options.configPath, cwd)
		: options.globalConfigPath
			? resolveDirPath(options.globalConfigPath, cwd)
			: getDefaultGlobalConfigPath(env);

	let globalLayer: RawConfigFile = {};
	if (existsSync(globalPath)) {
		const rawContent = readFileSync(globalPath, "utf8");
		globalLayer = parseAndValidateConfigJson(rawContent, globalPath);
	} else if (options.configPath) {
		throw new AssistantConfigError(`显式指定的配置文件不存在：${globalPath}`, { filePath: globalPath });
	}

	// Resolve workspacePath strictly from CLI > runtimeOverride > globalLayer > env/default
	const rawWsPath =
		options.workspaceDir?.trim() ||
		options.runtimeOverride?.workspacePath?.trim() ||
		options.runtimeOverride?.workspace?.workspaceDir?.trim() ||
		globalLayer.workspacePath?.trim() ||
		globalLayer.workspace?.workspaceDir?.trim() ||
		getDefaultWorkspacePath(env);

	const baseForGlobal = existsSync(globalPath) ? dirname(globalPath) : cwd;
	const workspacePath = options.workspaceDir
		? resolveDirPath(options.workspaceDir, cwd)
		: resolveDirPath(rawWsPath, baseForGlobal);

	// Load optional workspace-level override (<ws>/assistant.config.json) and enforce forbidden-override redlines
	const wsConfigPath = join(workspacePath, "assistant.config.json");
	let workspaceLayer: RawConfigFile = {};
	if (existsSync(wsConfigPath) && resolve(wsConfigPath) !== resolve(globalPath)) {
		const wsRaw = readFileSync(wsConfigPath, "utf8");
		workspaceLayer = parseAndValidateConfigJson(wsRaw, wsConfigPath);
		assertWorkspaceOverrideAllowed(workspaceLayer, wsConfigPath);
	}

	const layers: RawConfigFile[] = [globalLayer, workspaceLayer];
	if (options.runtimeOverride) {
		assertNoPlaintextSecretsInObject(options.runtimeOverride, "<cli/runtime>", "");
		if (!validateRawConfigFile.Check(options.runtimeOverride)) {
			const errs = validateRawConfigFile
				.Errors(options.runtimeOverride)
				.map((e) => `${formatTypeboxErrorPath(e)}: ${e.message}`)
				.join("; ");
			throw new AssistantConfigError(`CLI/运行态配置覆写参数非法：${errs}`);
		}
		layers.push(options.runtimeOverride);
	}

	return buildEffectiveConfig(layers, {
		workspacePath,
		env,
		globalConfigPath: existsSync(globalPath) ? globalPath : undefined,
		workspaceConfigPath:
			existsSync(wsConfigPath) && resolve(wsConfigPath) !== resolve(globalPath) ? wsConfigPath : undefined,
		configPath: options.configPath ? globalPath : undefined,
	});
}

/**
 * Safe configuration loader that catches CONFIG_INVALID and returns a fallback diagnostic configuration
 * so `/doctor` and `/setup` remain accessible even when `assistant.config.json` is corrupted (Section 1.6).
 */
export function loadAssistantConfigSafe(options: LoadAssistantConfigOptions = {}): SafeConfigLoadResult {
	try {
		const config = loadAssistantConfig(options);
		return {
			kind: "ok",
			ok: true,
			config,
			manager: new LayeredConfigManager(config),
		};
	} catch (error) {
		const configErr =
			error instanceof AssistantConfigError
				? error
				: new AssistantConfigError(error instanceof Error ? error.message : String(error), { cause: error });
		const env = options.env ?? process.env;
		const cwd = options.cwd ?? process.cwd();
		const fallbackWs = options.workspaceDir
			? resolveDirPath(options.workspaceDir, cwd)
			: getDefaultWorkspacePath(env);
		const fallbackConfig = buildEffectiveConfig([], { workspacePath: fallbackWs, env });
		return {
			kind: "diagnostic_fallback",
			ok: false,
			error: configErr,
			fallbackConfig,
			manager: new LayeredConfigManager(fallbackConfig),
		};
	}
}

/** Persist a validated global configuration JSON object to disk. */
export function saveGlobalConfigFile(configPatch: RawConfigFile, targetPath = getDefaultGlobalConfigPath()): void {
	assertNoPlaintextSecretsInObject(configPatch, targetPath, "");
	if (!validateRawConfigFile.Check(configPatch)) {
		const errs = validateRawConfigFile
			.Errors(configPatch)
			.map((e) => `${formatTypeboxErrorPath(e)}: ${e.message}`)
			.join("; ");
		throw new AssistantConfigError(`写入配置校验失败（${targetPath}）：${errs}`, { filePath: targetPath });
	}
	mkdirSync(dirname(targetPath), { recursive: true });
	writeFileSync(targetPath, `${JSON.stringify(configPatch, null, 2)}\n`, "utf8");
}
