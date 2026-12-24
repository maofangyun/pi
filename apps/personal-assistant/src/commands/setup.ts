// 1A Graded, Skippable, Idempotent Cold-Start Wizard `/setup` (`PA-MEM-04`, `PA-SEC-07`, Section 3.5):
// - Works even when `assistant.config.json` entered diagnostic fallback mode
// - 1A Core 3 Items:
//   1. DeepSeek Primary API Key (Windows DPAPI `CredentialStore` encryption & optional connectivity probe)
//   2. Local Ollama + `qwen3-4b` + `bge-m3` + `OLLAMA_MAX_LOADED_MODELS >= 2` (with `ollama pull` commands & Skip-to-Degrade option)
//   3. Four-zone workspace + `knowledge/` Git repo (`main`, `.gitignore`, local Git identity fallback) + `python3 + pymupdf` check
// - Optional items (Cloud Rerank, `[1B]` Cloud Vision/OCR, `[1C]` GLM Judge, Docker sandbox) with explicit Cloud Outbound & No-Docker Network Risk Disclosure
// - Whitelist preflight scan (`notes/`, `experience/`, `raw_docs/`) & batch-checkpointed resumable initial indexing report.

import { execFileSync } from "node:child_process";
import { extname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantConfig } from "../config.ts";
import {
	type KnowledgeDatabase,
	type SyncWorkspaceIndexOptions,
	scanWhitelistedWorkspaceFiles,
} from "../rag/knowledge-db.ts";
import type { OcrCacheStore } from "../rag/ocr-cache.ts";
import { detectPythonPymupdfRuntime } from "../rag/parser.ts";
import type { SharedOllamaClient } from "../runtime/ollama-client.ts";
import type { WorkspaceWriterLock } from "../runtime/writer-lock.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { initWorkspace, type WorkspacePaths } from "../workspace.ts";

export interface OutboundChannelDisclosure {
	channel: string;
	enabled: boolean;
	providerSummary: string;
	outboundDataDescription: string;
}

export interface SetupPreflightScan {
	totalFiles: number;
	totalBytes: number;
	formatCounts: Record<string, number>;
	supportedFiles: number;
	imageNotesCount: number;
	pdfCount: number;
	unsupportedFiles: string[];
	estimatedMinutes: number;
	estimatedCloudOcrCny: number;
}

export interface SetupImportOptions {
	batchSize?: number;
	maxFilesPerRun?: number;
	syncOptions?: SyncWorkspaceIndexOptions;
	ocrCache?: OcrCacheStore;
	onBatchProgress?: (done: number, total: number) => void;
}

export interface SetupImportReport {
	preflight: SetupPreflightScan;
	resumedFromCheckpoint: boolean;
	workspaceInitialized: boolean;
	gitBranch?: string;
	pymupdfAvailable: boolean;
	dockerIsolated: boolean;
	outboundChannels: OutboundChannelDisclosure[];
	succeeded: number;
	skipped: number;
	failed: number;
	unsupported: string[];
	scannedPdfNotices: Array<{ relPath: string; pages: number[]; status: string }>;
	warnings: string[];
	remainingFiles: number;
	summary: string;
}

const SUPPORTED_1A_1B_EXTENSIONS = new Set([".md", ".txt", ".pdf", ".docx", ".pptx", ".html", ".htm", ".epub"]);
const SUPPORTED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

/**
 * Enumerate all outbound cloud channels and data-flow disclosures (`PA-SEC-07`, no cancelled `cloud:deny` rules).
 */
export function describeOutboundDataFlow(config: AssistantConfig): OutboundChannelDisclosure[] {
	const channels: OutboundChannelDisclosure[] = [
		{
			channel: "主决策与后台蒸馏 (DeepSeek)",
			enabled: true,
			providerSummary: `${config.models.primary.provider}/${config.models.primary.modelId} + ${config.models.asyncCloud.modelId}`,
			outboundDataDescription: "发送当前会话消息、冻结用户画像/情景目录、工具调用返回摘要及待提炼记忆增量。",
		},
		{
			channel: "国内三方云端 Rerank (精排)",
			enabled: config.flags.reranker && config.models.rerank.enabled,
			providerSummary:
				config.flags.reranker && config.models.rerank.enabled
					? `${config.models.rerank.provider ?? "cloud"}/${config.models.rerank.modelId ?? "bge-reranker-v2-m3"}`
					: "未启用（使用本地 RRF 排序）",
			outboundDataDescription:
				"仅在 search_knowledge 检索时发送当前查询词与本地粗排 Top-20 文本片段（3s 超时自动回退本地 RRF）。",
		},
		{
			channel: "[1B] 云端视觉与扫描页 OCR",
			enabled: Boolean(config.models.vision?.modelId || config.models.vision?.model),
			providerSummary:
				config.models.vision?.modelId || config.models.vision?.model
					? `${config.models.vision.provider ?? "vision"}/${config.models.vision.modelId ?? config.models.vision.model}`
					: "未配置（扫描页记入 pending_ocr_pages 跳过）",
			outboundDataDescription:
				"仅对图片笔记或 <30 字/页的 PDF 扫描页外发渲染页图（单文件 >10 页受成本闸门硬拦截，结果持久缓存至 parsed_cache）。",
		},
		{
			channel: "[1C] 异源评估裁判 (GLM Judge)",
			enabled: Boolean(config.models.judge?.modelId || config.models.judge?.model),
			providerSummary:
				config.models.judge?.modelId || config.models.judge?.model
					? `${config.models.judge.provider ?? "zhipu"}/${config.models.judge.modelId ?? config.models.judge.model}`
					: "未配置（仅离线评测脚本使用）",
			outboundDataDescription: "仅在手动运行离线 evals 时发送评测集样本轨迹与输出，日常会话零外发。",
		},
	];
	return channels;
}

/**
 * Scan ONLY the 3 whitelisted directories (`knowledge/notes/`, `knowledge/experience/`, `evidence/raw_docs/`)
 * to estimate counts, format distribution, duration, and `[1B]` OCR cost.
 */
export function scanSetupPreflight(workspace: WorkspacePaths, cloudOcrEnabled = false): SetupPreflightScan {
	const files = scanWhitelistedWorkspaceFiles(workspace);
	const formatCounts: Record<string, number> = {};
	const unsupportedFiles: string[] = [];
	let totalBytes = 0;
	let supportedFiles = 0;
	let imageNotesCount = 0;
	let pdfCount = 0;

	for (const f of files) {
		totalBytes += f.size;
		const ext = extname(f.relPath).toLowerCase() || "(no-ext)";
		formatCounts[ext] = (formatCounts[ext] ?? 0) + 1;
		if (SUPPORTED_1A_1B_EXTENSIONS.has(ext)) {
			supportedFiles += 1;
			if (ext === ".pdf") pdfCount += 1;
		} else if (SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
			supportedFiles += 1;
			imageNotesCount += 1;
		} else {
			unsupportedFiles.push(f.relPath);
		}
	}

	const estimatedMinutes = Math.max(1, Math.ceil((supportedFiles * 0.35 + pdfCount * 1.2) / 60));
	const estimatedCloudOcrCny = cloudOcrEnabled ? Math.round((imageNotesCount + pdfCount * 2) * 0.02 * 100) / 100 : 0;

	return {
		totalFiles: files.length,
		totalBytes,
		formatCounts,
		supportedFiles,
		imageNotesCount,
		pdfCount,
		unsupportedFiles,
		estimatedMinutes,
		estimatedCloudOcrCny,
	};
}

function probeDockerDaemonQuick(): boolean {
	try {
		execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
			encoding: "utf8",
			timeout: 3500,
			stdio: ["ignore", "pipe", "pipe"],
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * Execute idempotent workspace init + batch-checkpointed initial knowledge indexing (`PA-MEM-04`).
 * Resumes seamlessly from `knowledge.sqlite.file_manifest` if interrupted mid-import!
 */
export async function runSetupImport(
	params: {
		config: AssistantConfig;
		workspace: WorkspacePaths;
		knowledgeDb: KnowledgeDatabase;
		dockerAvailable?: boolean;
	},
	options: SetupImportOptions = {},
): Promise<SetupImportReport> {
	const wsInit = initWorkspace(params.workspace.root);
	const pyStatus = detectPythonPymupdfRuntime();
	const dockerIsolated = params.dockerAvailable ?? probeDockerDaemonQuick();
	const cloudOcrEnabled = Boolean(params.config.models.vision?.modelId || params.config.models.vision?.model);
	const preflight = scanSetupPreflight(wsInit.paths, cloudOcrEnabled);
	const outboundChannels = describeOutboundDataFlow(params.config);

	const priorManifestRows = params.knowledgeDb.listManifestRows();
	const resumedFromCheckpoint = priorManifestRows.length > 0;

	const syncSummary = await params.knowledgeDb.syncWorkspaceIndex(wsInit.paths, {
		...options.syncOptions,
		mode: "setup",
		maxFilesToIndex: options.maxFilesPerRun,
		ocrCache: options.ocrCache,
		onProgress: options.onBatchProgress,
	});

	const warnings = [...syncSummary.warnings];
	if (!pyStatus.available) {
		warnings.push(
			"未检测到真实 Python 3 + pymupdf（已排除 WindowsApps 商店空桩，优先探测 py -3；pip install pymupdf），PDF 解析已暂跳，安装后运行 /reindex 即可自动补建。",
		);
	}
	if (!dockerIsolated) {
		warnings.push(
			"安全边界告知：当前未启用/未检测到 Docker Desktop 沙箱，降级至宿主机 Git Bash 受控执行的命令/脚本【具备宿主机联网与当前 Windows 用户本地文件系统读写权限，无容器隔离】。仅严格只读单命令白名单免审批；其余执行须人工确认，按脚本免审批严格绑定 (run_id, normalized_cwd, script_file_sha256)。",
		);
	}

	const summaryLines = [
		`[/setup 冷启动与首次导入报告 (${resumedFromCheckpoint ? "断点续建" : "全新初始化"})]`,
		`- 四区目录与 knowledge/ Git 仓库: 已就绪 (branch=${wsInit.gitBranch ?? "main"}, pymupdf=${pyStatus.available ? "就绪" : "未安装"})`,
		`- 沙箱隔离状态: ${dockerIsolated ? "Docker 容器禁网隔离已就绪 (--network=none, .git:ro)" : "⚠️ 无 Docker 宿主机降级模式（具网络与当前用户本地文件读写权限，无容器隔离；严格只读单命令白名单外强制人工确认，按脚本豁免绑定 run_id+cwd+sha256）"}`,
		`- 白名单索引结果: 入库 ${syncSummary.indexedFiles} | 跳过已完成 ${syncSummary.skippedFiles} | 失败 ${syncSummary.failedFiles} | 不支持格式 ${preflight.unsupportedFiles.length} | 待续建剩余 ${syncSummary.remainingUnindexedFiles}`,
		`- 当前知识库总分块: ${syncSummary.totalChunks} (已补算向量 ${syncSummary.embeddedChunks})`,
		...(syncSummary.scannedPdfNotices.length > 0
			? [
					`- 扫描页 PDF 提示: ${syncSummary.scannedPdfNotices.map((n) => `${n.relPath}(p${n.pages.join(",")})`).join("；")}`,
				]
			: []),
		...(warnings.length > 0 ? [`- 提示 (${warnings.length}): ${warnings.slice(0, 4).join("；")}`] : []),
	];

	return {
		preflight,
		resumedFromCheckpoint,
		workspaceInitialized: true,
		gitBranch: wsInit.gitBranch,
		pymupdfAvailable: pyStatus.available,
		dockerIsolated,
		outboundChannels,
		succeeded: syncSummary.indexedFiles,
		skipped: syncSummary.skippedFiles,
		failed: syncSummary.failedFiles,
		unsupported: preflight.unsupportedFiles,
		scannedPdfNotices: syncSummary.scannedPdfNotices,
		warnings,
		remainingFiles: syncSummary.remainingUnindexedFiles,
		summary: summaryLines.join("\n"),
	};
}

export interface AttachSetupCommandDeps {
	getConfig: () => AssistantConfig;
	workspace: WorkspacePaths;
	knowledgeDb: KnowledgeDatabase;
	ollamaClient: SharedOllamaClient;
	credentialStore: CredentialStore;
	writerLock?: WorkspaceWriterLock;
	ocrCache?: OcrCacheStore;
}

/**
 * Register graded, skippable, idempotent `/setup` wizard onto pi's ExtensionAPI.
 */
export function attachSetupCommand(pi: ExtensionAPI, deps: AttachSetupCommandDeps): void {
	pi.registerCommand("setup", {
		description:
			"分级可跳过首次配置与冷启动导入向导（核心3项：DeepSeek DPAPI凭证 / 本地Ollama双模型 / 四区目录与白名单断点续建；支持 --yes --max <n>）",
		handler: async (args, ctx) => {
			if (deps.writerLock && !deps.writerLock.canWriteWorkspace()) {
				const msg = "当前实例未持有 state/writer.lock（另一存活实例正在运行），请关闭另一实例后再运行 /setup。";
				if (ctx.hasUI) ctx.ui.notify(msg, "warning");
				else console.log(msg);
				return;
			}

			const config = deps.getConfig();
			const autoConfirm = args.includes("--yes");
			const maxMatch = /--max\s+(\d+)/.exec(args);
			const maxFilesPerRun = maxMatch ? Number.parseInt(maxMatch[1]!, 10) : undefined;

			// Step 1 (1A Core ①): DeepSeek API Key via Windows DPAPI
			const primaryRef = config.models.primary.credentialRef ?? "pi-assistant/deepseek";
			let hasDeepSeekKey = Boolean(
				deps.credentialStore.resolve({
					credentialRef: primaryRef,
					fallbackEnvVar: config.models.main.apiKeyEnv,
					provider: config.models.primary.provider,
				}),
			);

			if (!hasDeepSeekKey && !autoConfirm && ctx.hasUI) {
				const keyChoice = await ctx.ui.select(`[1/3 核心项] 未检测到主模型 DeepSeek API Key (${primaryRef})`, [
					"现在加密录入 API Key (Windows DPAPI)",
					"暂时跳过（稍后通过 /credentials set 录入）",
				]);
				if (keyChoice?.startsWith("现在加密录入")) {
					const entered = await ctx.ui.input(`请输入 ${primaryRef} 的 API Key（将通过本机 DPAPI 加密落盘）:`);
					if (entered?.trim()) {
						deps.credentialStore.set(primaryRef, entered.trim());
						hasDeepSeekKey = true;
						ctx.ui.notify(`已通过 Windows DPAPI 加密保存凭据：${primaryRef}`, "info");
					}
				}
			}

			// Step 2 (1A Core ②): Local Ollama + `qwen3-4b` & `bge-m3` + `OLLAMA_MAX_LOADED_MODELS >= 2`
			const ollamaHealth = await deps.ollamaClient.checkHealth();
			const ollamaCfg = deps.ollamaClient.getConfig();
			const missingOllamaModels: string[] = [];
			if (ollamaHealth.reachable) {
				if (!ollamaHealth.hasSidecarModel) missingOllamaModels.push(ollamaCfg.sidecarModel);
				if (!ollamaHealth.hasEmbeddingModel) missingOllamaModels.push(ollamaCfg.embeddingModel);
			}

			if ((!ollamaHealth.reachable || missingOllamaModels.length > 0) && !autoConfirm && ctx.hasUI) {
				const pullCmd = `ollama pull ${ollamaCfg.sidecarModel} && ollama pull ${ollamaCfg.embeddingModel}`;
				const ollamaPrompt = !ollamaHealth.reachable
					? `[2/3 核心项] 本地 Ollama (${ollamaCfg.baseUrl}) 当前未启动或不可达。\n建议执行：设置系统环境变量 OLLAMA_MAX_LOADED_MODELS=2 后启动 ollama serve，并运行：\n  ${pullCmd}`
					: `[2/3 核心项] 本地 Ollama 在线，但缺少模型：${missingOllamaModels.join(", ")}${ollamaHealth.maxLoadedModelsEnvOk === false ? "（且 OLLAMA_MAX_LOADED_MODELS < 2）" : ""}。\n请执行：${missingOllamaModels.map((m) => `ollama pull ${m}`).join(" && ")}`;
				const choice = await ctx.ui.select(ollamaPrompt, [
					"跳过并以纯 FTS5 降级模式继续初始化 (Skip & Degrade)",
					"取消 /setup",
				]);
				if (choice === "取消 /setup") {
					ctx.ui.notify("已取消 /setup。", "info");
					return;
				}
			}

			// Step 3 (1A Core ③ + Cloud & Sandbox Transparency Disclosure + Resumable Import)
			const cloudOcrEnabled = Boolean(config.models.vision?.modelId || config.models.vision?.model);
			const preflight = scanSetupPreflight(deps.workspace, cloudOcrEnabled);
			const channels = describeOutboundDataFlow(config);
			const dockerOk = probeDockerDaemonQuick();

			const disclosureText = [
				`[3/3 四区初始化、透明边界告知与知识库导入] 工作区: ${deps.workspace.root}`,
				`- DeepSeek 凭据: ${hasDeepSeekKey ? "已就绪" : "未录入（对话前需 /credentials set）"}`,
				`- 本地 Ollama: ${ollamaHealth.reachable && missingOllamaModels.length === 0 ? "双模型已就绪" : "降级模式（检索退回纯 FTS5，稍后补装模型无需重设工作区）"}`,
				`- 白名单扫描 (notes/ + experience/ + raw_docs/): 共 ${preflight.totalFiles} 个文件（可索引 ${preflight.supportedFiles}，不支持 ${preflight.unsupportedFiles.length}，PDF=${preflight.pdfCount}，图片=${preflight.imageNotesCount}），预估 ~${preflight.estimatedMinutes} 分钟`,
				`- 执行沙箱边界: ${dockerOk ? "Docker Desktop 在线（支持 --network=none 与 .git:ro 隔离）" : "⚠️ 未检测到 Docker Desktop — 宿主机降级执行【具网络与当前 Windows 用户本地文件读写权限，无容器隔离】；仅严格只读单命令白名单免审，按脚本豁免绑定 (run_id, normalized_cwd, script_file_sha256)"}`,
				"- 云端数据外发通道透明清单 (PA-SEC-07):",
				...channels.map((c) => `  * ${c.channel} [${c.providerSummary}]: ${c.outboundDataDescription}`),
			].join("\n");

			if (!autoConfirm && ctx.hasUI) {
				const confirm = await ctx.ui.select(disclosureText, [
					"确认初始化并开始/续建知识库索引 (Start)",
					"取消 (Cancel)",
				]);
				if (!confirm || confirm === "取消 (Cancel)") {
					ctx.ui.notify("已取消 /setup 索引导入。", "info");
					return;
				}
			}

			const report = await runSetupImport(
				{
					config,
					workspace: deps.workspace,
					knowledgeDb: deps.knowledgeDb,
					dockerAvailable: dockerOk,
				},
				{
					maxFilesPerRun,
					ocrCache: deps.ocrCache,
					onBatchProgress: (done, total) => {
						if (ctx.hasUI) {
							ctx.ui.setStatus("assistant-setup", `setup indexing ${done}/${total}`);
						}
					},
				},
			);

			if (ctx.hasUI) {
				ctx.ui.setStatus("assistant-setup", undefined);
				ctx.ui.notify(report.summary, report.failed > 0 ? "warning" : "info");
			} else {
				console.log(report.summary);
			}
		},
	});
}
