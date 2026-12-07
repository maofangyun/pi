// /setup first-time import & cold-start wizard with preflight estimation, throttled batch indexing,
// checkpoint resume via manifest.json, and structured import report (PA-MEM-04).

import { existsSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantRuntime } from "../extension.ts";
import type { HybridIndexStore, SyncIndexOptions } from "../rag/index-store.ts";
import type { RagModelClient } from "../rag/ollama-client.ts";
import { describeCloudOutboundChannels } from "../security/cloud-boundary.ts";
import type { WorkspacePaths } from "../workspace.ts";

export interface SetupPreflightScan {
	totalFiles: number;
	totalBytes: number;
	formatCounts: Record<string, number>;
	supportedFiles: number;
	imageNotesCount: number;
	pdfCount: number;
	unsupportedFiles: string[];
	estimatedMinutes: number;
	estimatedCloudOcrUsd: number;
}

export interface SetupImportOptions {
	batchSize?: number;
	concurrency?: number;
	maxFilesPerRun?: number;
	syncOptions?: SyncIndexOptions;
	onBatchProgress?: (done: number, total: number) => void;
}

export interface SetupImportReport {
	preflight: SetupPreflightScan;
	resumedFromCheckpoint: boolean;
	succeeded: number;
	skipped: number;
	failed: number;
	unsupported: string[];
	warnings: string[];
	remainingFiles: number;
	summary: string;
}

const SUPPORTED_DOC_EXTENSIONS = new Set([".md", ".markdown", ".pdf", ".docx", ".pptx", ".html", ".htm", ".epub"]);
const IMAGE_NOTE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

/** Scan workspace notes and raw_pdfs to estimate counts, format distribution, duration, and OCR cost. */
export function scanSetupPreflight(
	workspace: WorkspacePaths,
	ocrChannel: "local" | "cloud" = "local",
): SetupPreflightScan {
	const formatCounts: Record<string, number> = {};
	const unsupportedFiles: string[] = [];
	let totalFiles = 0;
	let totalBytes = 0;
	let supportedFiles = 0;
	let imageNotesCount = 0;
	let pdfCount = 0;

	const scanDir = (dir: string) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name.startsWith(".")) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				scanDir(full);
			} else if (entry.isFile()) {
				totalFiles += 1;
				totalBytes += statSync(full).size;
				const ext = extname(entry.name).toLowerCase() || "(no-ext)";
				formatCounts[ext] = (formatCounts[ext] ?? 0) + 1;
				if (SUPPORTED_DOC_EXTENSIONS.has(ext)) {
					supportedFiles += 1;
					if (ext === ".pdf") pdfCount += 1;
				} else if (IMAGE_NOTE_EXTENSIONS.has(ext)) {
					supportedFiles += 1;
					imageNotesCount += 1;
				} else {
					unsupportedFiles.push(relative(workspace.root, full).replace(/\\/g, "/"));
				}
			}
		}
	};

	scanDir(workspace.notesDir);
	if (workspace.rawPdfsDir !== workspace.notesDir) {
		scanDir(workspace.rawPdfsDir);
	}

	const estimatedMinutes = Math.max(1, Math.ceil((supportedFiles * 0.4 + pdfCount * 1.5) / 60));
	const estimatedCloudOcrUsd =
		ocrChannel === "cloud" ? Math.round((imageNotesCount + pdfCount * 2) * 0.005 * 1000) / 1000 : 0;

	return {
		totalFiles,
		totalBytes,
		formatCounts,
		supportedFiles,
		imageNotesCount,
		pdfCount,
		unsupportedFiles,
		estimatedMinutes,
		estimatedCloudOcrUsd,
	};
}

/** Run throttled, batch-checkpointed initial import that resumes cleanly after interruption (PA-MEM-04). */
export async function runSetupImport(
	runtime: AssistantRuntime,
	indexStore: HybridIndexStore,
	modelClient: RagModelClient | undefined,
	options: SetupImportOptions = {},
): Promise<SetupImportReport> {
	const preflight = scanSetupPreflight(runtime.workspace, runtime.config.cloudBoundary.ocrChannel);
	const priorManifest = indexStore.readManifest();
	const resumedFromCheckpoint = Object.keys(priorManifest.files).length > 0;

	const batchSize = Math.max(1, options.batchSize ?? 10);
	const result = await indexStore.syncWorkspace(runtime.workspace, modelClient, {
		...options.syncOptions,
		embedBatchSize: options.syncOptions?.embedBatchSize ?? batchSize,
		persistEveryBatch: batchSize,
		maxFilesToIndex: options.maxFilesPerRun,
		cloudBoundary: runtime.config.cloudBoundary,
		onProgress: options.onBatchProgress,
	});

	const failed = result.warnings.filter((w) => w.startsWith("Failed to parse")).length;
	const remainingFiles = Math.max(0, result.remainingUnindexedFiles ?? 0);

	const summary = [
		`首次导入报告（${resumedFromCheckpoint ? "断点续建" : "全新导入"}）：`,
		`- 成功索引：${result.indexedFiles} | 跳过已完成：${result.skippedFiles} | 失败：${failed} | 待续建剩余：${remainingFiles}`,
		`- 不支持格式 (${preflight.unsupportedFiles.length})：${preflight.unsupportedFiles.slice(0, 10).join(", ") || "无"}`,
		`- 当前总索引块：${result.totalChunks}`,
	].join("\n");

	return {
		preflight,
		resumedFromCheckpoint,
		succeeded: result.indexedFiles,
		skipped: result.skippedFiles,
		failed,
		unsupported: preflight.unsupportedFiles,
		warnings: result.warnings,
		remainingFiles,
		summary,
	};
}

/** Register /setup interactive cold-start import wizard onto pi's ExtensionAPI. */
export function attachSetupCommand(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	rag: { indexStore: HybridIndexStore; modelClient: RagModelClient },
): void {
	pi.registerCommand("setup", {
		description: "首次导入与冷启动向导：扫描笔记分布、预估耗时与外发通道、支持断点续建（支持 --batch <n> --yes）",
		handler: async (args, ctx) => {
			const preflight = scanSetupPreflight(runtime.workspace, runtime.config.cloudBoundary.ocrChannel);
			const channels = describeCloudOutboundChannels(runtime.config);
			const autoConfirm = args.includes("--yes");
			const batchMatch = args.match(/--batch\s+(\d+)/);
			const batchSize = batchMatch ? Number.parseInt(batchMatch[1], 10) : 10;

			const previewLines = [
				`[首次导入预检 (PA-MEM-04)] 工作区：${runtime.workspace.root}`,
				`- 扫描到 ${preflight.totalFiles} 个文件（支持 ${preflight.supportedFiles}，不支持 ${preflight.unsupportedFiles.length}，PDF=${preflight.pdfCount}，图片笔记=${preflight.imageNotesCount}）`,
				`- 格式分布：${
					Object.entries(preflight.formatCounts)
						.map(([k, v]) => `${k}:${v}`)
						.join(", ") || "空"
				}`,
				`- 预估耗时：约 ${preflight.estimatedMinutes} 分钟 | 预估云端 OCR 费用：$${preflight.estimatedCloudOcrUsd.toFixed(3)}（OCR 通道=${runtime.config.cloudBoundary.ocrChannel}）`,
				"- 云端数据外发通道说明：",
				...channels.map((c) => `  * ${c.channel} [${c.providerSummary}]: ${c.outboundDataDescription}`),
			];

			if (!autoConfirm && ctx.hasUI) {
				const choice = await ctx.ui.select(previewLines.join("\n"), ["开始/续建导入 (Start)", "取消 (Cancel)"]);
				if (choice !== "开始/续建导入 (Start)") {
					ctx.ui.notify("已取消 /setup 导入。", "info");
					return;
				}
			}

			const report = await runSetupImport(runtime, rag.indexStore, rag.modelClient, {
				batchSize,
				onBatchProgress: (done, total) => {
					if (ctx.hasUI) {
						ctx.ui.setStatus("assistant-setup", `setup indexing ${done}/${total}`);
					}
				},
			});

			if (ctx.hasUI) {
				ctx.ui.setStatus("assistant-setup", undefined);
				ctx.ui.notify(report.summary, report.failed > 0 ? "warning" : "info");
			} else {
				console.log(report.summary);
			}
		},
	});
}
