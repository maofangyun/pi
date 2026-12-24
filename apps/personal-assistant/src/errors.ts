// Standard 35-code structured error contract and boundary exception normalizer (Section 1.6).

export const ALL_ASSISTANT_ERROR_CODES = [
	"CONFIG_INVALID",
	"CREDENTIAL_ERROR",
	"MODEL_AUTH_ERROR",
	"MODEL_TIMEOUT",
	"MODEL_RATE_LIMIT",
	"CONTEXT_OVERFLOW",
	"OLLAMA_UNAVAILABLE",
	"INTENT_DEGRADED",
	"BUDGET_EXHAUSTED",
	"SECURITY_BLOCKED",
	"DOMAIN_BLOCKED",
	"USER_REJECTED",
	"SIDECAR_FAIL_CLOSED",
	"SANDBOX_UNAVAILABLE",
	"TOOL_DISABLED",
	"TOOL_ACTIVATION_LIMIT",
	"TOOL_TIMEOUT",
	"TOOL_EXECUTION_ERROR",
	"MCP_UNAVAILABLE",
	"IDEMPOTENCY_UNCERTAIN",
	"FILE_STALE_READ",
	"PATH_OUT_OF_BOUNDS",
	"ENCODING_ERROR",
	"COMPACTION_CIRCUIT_OPEN",
	"LOCK_TIMEOUT",
	"INDEX_CORRUPTED",
	"SCHEMA_VERSION_MISMATCH",
	"OCR_PAGE_LIMIT_EXCEEDED",
	"MEDIA_LIMIT_EXCEEDED",
	"GIT_ERROR",
	"IO_ERROR",
	"NETWORK_ERROR",
	"NETWORK_PROXY_ERROR",
	"SESSION_NOT_FOUND",
	"INTERNAL_ERROR",
] as const;

export type AssistantErrorCode = (typeof ALL_ASSISTANT_ERROR_CODES)[number];

export interface AssistantErrorShape {
	code: AssistantErrorCode;
	message: string;
	retryable: boolean;
	recoveryHint: string;
	details?: Record<string, unknown>;
}

const DEFAULT_ERROR_META: Readonly<Record<AssistantErrorCode, { retryable: boolean; recoveryHint: string }>> = {
	CONFIG_INVALID: {
		retryable: false,
		recoveryHint: "检查 assistant.config.json 语法与字段约束，或运行 /doctor 与 /setup 进入安全诊断模式修复。",
	},
	CREDENTIAL_ERROR: {
		retryable: false,
		recoveryHint: "备份异常 credentials.dat 后运行 /setup 或 /credentials set <ref> 重新录入 API Key。",
	},
	MODEL_AUTH_ERROR: {
		retryable: false,
		recoveryHint: "检查云端 API Key 是否有效或过期，通过 /credentials set pi-assistant/deepseek 更新凭证。",
	},
	MODEL_TIMEOUT: {
		retryable: true,
		recoveryHint: "检查网络连通性或稍后重试，必要时在配置中调大请求超时时间。",
	},
	MODEL_RATE_LIMIT: {
		retryable: true,
		recoveryHint: "触发云端 API 速率限制（429），系统将按指数退避自动重试或延迟后台任务。",
	},
	CONTEXT_OVERFLOW: {
		retryable: false,
		recoveryHint: "当前轮次超出模型上下文窗口上限，请执行 /compact、清理 /pin 或开启新会话。",
	},
	OLLAMA_UNAVAILABLE: {
		retryable: true,
		recoveryHint:
			"确认本机 Ollama 服务已启动（127.0.0.1:11434）且已拉取 qwen3-4b 与 bge-m3 模型，可运行 /doctor 检查。",
	},
	INTENT_DEGRADED: {
		retryable: true,
		recoveryHint:
			"前置意图路由超时或降级，本轮已回退保守安全策略，可运行 /intent stats 或 /doctor 排查本地 Ollama 延迟。",
	},
	BUDGET_EXHAUSTED: {
		retryable: false,
		recoveryHint: "已触及运行预算上限（轮数/时长/Token/费用），请检查任务进展或调整 runtime 预算配置后继续。",
	},
	SECURITY_BLOCKED: {
		retryable: false,
		recoveryHint: "操作命中安全红线被拦截，请核查目标路径、命令参数或外联策略。",
	},
	DOMAIN_BLOCKED: {
		retryable: false,
		recoveryHint: "目标域名命中 network.domainDenylist 黑名单被硬阻断，请更换合规来源或检查 /security domain。",
	},
	USER_REJECTED: {
		retryable: false,
		recoveryHint: "用户已拒绝该高风险操作，请根据用户反馈调整方案。",
	},
	SIDECAR_FAIL_CLOSED: {
		retryable: false,
		recoveryHint: "本地 Ollama Sidecar 不可用或响应异常，按 Fail-Closed 策略已阻断或升级人工审批。",
	},
	SANDBOX_UNAVAILABLE: {
		retryable: false,
		recoveryHint:
			"Windows Docker 沙箱或 Git Bash 不可用，请启动 Docker Desktop、安装 Git for Windows 或运行 /doctor 排查。",
	},
	TOOL_DISABLED: {
		retryable: false,
		recoveryHint: "该工具已被停用或未在治理注册表登记，如需恢复请执行 /tools enable <name>。",
	},
	TOOL_ACTIVATION_LIMIT: {
		retryable: false,
		recoveryHint: "本会话动态激活的外部 MCP 工具已达上限（20 个），请开启新会话继续。",
	},
	TOOL_TIMEOUT: {
		retryable: true,
		recoveryHint: "工具执行超过单次超时上限，请缩小处理范围、优化脚本或检查目标服务响应。",
	},
	TOOL_EXECUTION_ERROR: {
		retryable: true,
		recoveryHint: "工具执行返回错误，请根据错误输出修正参数后重试。",
	},
	MCP_UNAVAILABLE: {
		retryable: true,
		recoveryHint: "外部 MCP Server 建连失败或已标记 unhealthy，请检查服务进程、凭据及 /mcp permissions。",
	},
	IDEMPOTENCY_UNCERTAIN: {
		retryable: false,
		recoveryHint: "检测到崩溃前未决的副作用调用（uncertain），严禁自动重放，请在交互恢复入口人工选择跳过或确认重跑。",
	},
	FILE_STALE_READ: {
		retryable: true,
		recoveryHint: "目标文件未在本分支读取或磁盘内容已发生变更，请先调用 read 读取最新内容后再修改。",
	},
	PATH_OUT_OF_BOUNDS: {
		retryable: false,
		recoveryHint:
			"目标路径超出允许的读写边界或命中 Deny-list，请仅在受控 cwd、knowledge/notes/ 或 experience/ 内操作。",
	},
	ENCODING_ERROR: {
		retryable: false,
		recoveryHint: "文件编码无法按 BOM / UTF-8 / GB18030 解码或包含二进制字节，请将该文件转为 UTF-8 后执行 /reindex。",
	},
	COMPACTION_CIRCUIT_OPEN: {
		retryable: false,
		recoveryHint: "自动压缩连续失败已触发熔断降级，请手动运行 /compact 或开启新会话重置熔断器。",
	},
	LOCK_TIMEOUT: {
		retryable: true,
		recoveryHint: "另一存活实例正持有工作区写锁或 Git 索引锁，请在主实例中执行写操作或关闭主实例后重试。",
	},
	INDEX_CORRUPTED: {
		retryable: false,
		recoveryHint: "SQLite 索引或状态库损坏，请运行 /reindex 重建纯派生索引，或运行 /doctor 修复 state.sqlite。",
	},
	SCHEMA_VERSION_MISMATCH: {
		retryable: false,
		recoveryHint: "检测到更高或不兼容的 schema_version，请升级 pi-assistant 或执行 /migrate。",
	},
	OCR_PAGE_LIMIT_EXCEEDED: {
		retryable: false,
		recoveryHint:
			"单次自动云端 OCR 扫描页数超过上限（默认 10 页），请使用 /reindex <path> --pages <range> 显式放行。",
	},
	MEDIA_LIMIT_EXCEEDED: {
		retryable: false,
		recoveryHint:
			"媒体文件格式、体积或单次 PDF 页数超过上限（图 ≤10MB、PDF ≤50MB、单次 ≤3 页），请压缩或拆分后重试。",
	},
	GIT_ERROR: {
		retryable: true,
		recoveryHint: "knowledge/ Git 仓库操作异常，请运行 /doctor 检查 git.exe、提交身份与工作区状态。",
	},
	IO_ERROR: {
		retryable: true,
		recoveryHint: "本地磁盘读写异常（文件不存在、权限不足或被其他程序占用），请检查文件状态后重试。",
	},
	NETWORK_ERROR: {
		retryable: true,
		recoveryHint: "外部网络请求失败或目标服务返回异常状态，请检查目标地址、网络连通性后重试。",
	},
	NETWORK_PROXY_ERROR: {
		retryable: true,
		recoveryHint: "云端网络或代理连接异常，请检查 network.proxyUrl / noProxy 配置并运行 /doctor 检测连通性。",
	},
	SESSION_NOT_FOUND: {
		retryable: false,
		recoveryHint: "目标会话不存在或已被删除，请通过 /sessions 查看可用会话列表。",
	},
	INTERNAL_ERROR: {
		retryable: false,
		recoveryHint: "发生未预期的内部异常，请查看 Trace 日志或运行 /doctor 诊断。",
	},
};

export interface AssistantErrorOptions {
	retryable?: boolean;
	recoveryHint?: string;
	details?: Record<string, unknown>;
	cause?: unknown;
}

/** Unified structured error carrying one of the 35 standard AssistantErrorCode values. */
export class AssistantError extends Error {
	readonly code: AssistantErrorCode;
	readonly retryable: boolean;
	readonly recoveryHint: string;
	readonly details?: Record<string, unknown>;

	constructor(code: AssistantErrorCode, message: string, options: AssistantErrorOptions = {}) {
		super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "AssistantError";
		this.code = code;
		const meta = DEFAULT_ERROR_META[code];
		this.retryable = options.retryable ?? meta.retryable;
		this.recoveryHint = options.recoveryHint ?? meta.recoveryHint;
		this.details = options.details;
	}

	/** Project into a plain serializable error contract object. */
	toJSON(): AssistantErrorShape {
		return {
			code: this.code,
			message: this.message,
			retryable: this.retryable,
			recoveryHint: this.recoveryHint,
			...(this.details ? { details: this.details } : {}),
		};
	}
}

/** Get default retryability and recovery guidance for a given AssistantErrorCode. */
export function getErrorCodeMeta(code: AssistantErrorCode): { retryable: boolean; recoveryHint: string } {
	return DEFAULT_ERROR_META[code];
}

/**
 * Trust-boundary exception normalizer: maps arbitrary pi / HTTP / Node / SQLite / Git errors
 * into a structured AssistantError while preserving original cause for logging.
 */
export function normalizeToAssistantError(
	error: unknown,
	fallbackCode: AssistantErrorCode = "INTERNAL_ERROR",
): AssistantError {
	if (error instanceof AssistantError) {
		return error;
	}

	// Trust boundary: inspect untyped runtime error object from Node / HTTP / SQLite / third-party libraries.
	if (typeof error === "object" && error !== null) {
		const errObj = error as {
			name?: unknown;
			message?: unknown;
			code?: unknown;
			status?: unknown;
			statusCode?: unknown;
		};
		const name = typeof errObj.name === "string" ? errObj.name : "";
		const msg = typeof errObj.message === "string" ? errObj.message : String(error);
		const rawCode = typeof errObj.code === "string" ? errObj.code : "";
		const httpStatus =
			typeof errObj.status === "number"
				? errObj.status
				: typeof errObj.statusCode === "number"
					? errObj.statusCode
					: undefined;

		if (ALL_ASSISTANT_ERROR_CODES.includes(rawCode as AssistantErrorCode)) {
			return new AssistantError(rawCode as AssistantErrorCode, msg, { cause: error });
		}
		if (name === "AssistantConfigError") {
			return new AssistantError("CONFIG_INVALID", msg, { cause: error });
		}
		if (name === "CredentialStoreError") {
			return new AssistantError("CREDENTIAL_ERROR", msg, { cause: error });
		}
		if (name === "SchemaVersionError") {
			return new AssistantError("SCHEMA_VERSION_MISMATCH", msg, { cause: error });
		}
		if (
			name === "FileLockTimeoutError" ||
			rawCode === "ELOCKED" ||
			rawCode === "SQLITE_BUSY" ||
			/database is locked|SQLITE_BUSY/i.test(msg)
		) {
			return new AssistantError("LOCK_TIMEOUT", msg, { cause: error });
		}
		if (
			rawCode === "SQLITE_CORRUPT" ||
			rawCode === "SQLITE_NOTADB" ||
			/database disk image is malformed|file is not a database/i.test(msg)
		) {
			return new AssistantError("INDEX_CORRUPTED", msg, { cause: error });
		}
		if (httpStatus === 401 || httpStatus === 403 || /invalid api key|unauthorized|authentication failed/i.test(msg)) {
			return new AssistantError("MODEL_AUTH_ERROR", msg, {
				cause: error,
				details: httpStatus ? { httpStatus } : undefined,
			});
		}
		if (httpStatus === 429 || /rate limit|too many requests/i.test(msg)) {
			return new AssistantError("MODEL_RATE_LIMIT", msg, {
				cause: error,
				details: httpStatus ? { httpStatus } : undefined,
			});
		}
		if (/context length|maximum context|context_length_exceeded|prompt is too long|context overflow/i.test(msg)) {
			return new AssistantError("CONTEXT_OVERFLOW", msg, { cause: error });
		}
		if (
			name === "AbortError" ||
			name === "TimeoutError" ||
			rawCode === "ETIMEDOUT" ||
			rawCode === "UND_ERR_CONNECT_TIMEOUT" ||
			rawCode === "UND_ERR_HEADERS_TIMEOUT" ||
			httpStatus === 408 ||
			httpStatus === 504
		) {
			return new AssistantError("MODEL_TIMEOUT", msg, { cause: error });
		}
		if (/proxy|ERR_PROXY|ECONNRESET.*proxy|tunneling socket/i.test(msg)) {
			return new AssistantError("NETWORK_PROXY_ERROR", msg, { cause: error });
		}
		if (/ollama|11434/i.test(msg) && (rawCode === "ECONNREFUSED" || /fetch failed|ECONNREFUSED/i.test(msg))) {
			return new AssistantError("OLLAMA_UNAVAILABLE", msg, { cause: error });
		}
		if (
			rawCode === "ENOENT" ||
			rawCode === "EACCES" ||
			rawCode === "EPERM" ||
			rawCode === "EBUSY" ||
			rawCode === "ENOSPC" ||
			rawCode === "EISDIR"
		) {
			return new AssistantError("IO_ERROR", msg, {
				cause: error,
				details: { errnoCode: rawCode },
			});
		}
		return new AssistantError(fallbackCode, msg, { cause: error });
	}

	return new AssistantError(fallbackCode, String(error), { cause: error });
}
