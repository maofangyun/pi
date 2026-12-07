// Multimodal visual analysis tool (analyze_visual) calling a user-configured cloud Vision API
// and returning only concise text answers + provenance without bloating DeepSeek context with raw images.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	type CloudBoundaryConfig,
	DEFAULT_CLOUD_BOUNDARY_CONFIG,
	DEFAULT_MEDIA_LIMITS_CONFIG,
	type MediaLimitsConfig,
	type OptionalApiProviderConfig,
} from "../config.ts";
import type { AssistantRuntime } from "../extension.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { isCloudDeniedDocument } from "../security/cloud-boundary.ts";

export interface VisualToolOptions {
	fetchFn?: typeof fetch;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	mediaLimits?: Partial<MediaLimitsConfig>;
	cloudBoundary?: CloudBoundaryConfig;
	credentialStore?: CredentialStore;
	allowCloudDenyOverride?: boolean;
	/** Optional PDF page renderer returning PNG bytes (injectable for Docker/tests). */
	renderPdfPageToPng?: (pdfPath: string, page: number) => Buffer;
}

export interface AnalyzeVisualInput {
	filePath: string;
	question: string;
	page?: number;
	pageEnd?: number;
}

export type MediaLimitCheckResult =
	| { ok: true; kind: "image" | "pdf"; ext: string; pages: number[]; fileSizeBytes: number }
	| { ok: false; message: string };

const AnalyzeVisualParams = Type.Object({
	file_path: Type.String({ description: "本地图片（png/jpg/webp/gif）或 PDF 文件路径" }),
	question: Type.String({ description: "针对该图片或 PDF 指定页要解答的具体问题" }),
	page: Type.Optional(
		Type.Number({ description: "当 file_path 为 PDF 时的起始页码（从 1 开始，默认 1）", minimum: 1 }),
	),
	page_end: Type.Optional(
		Type.Number({ description: "当 file_path 为 PDF 时的结束页码（可选，受单次最大页数限制）", minimum: 1 }),
	),
});

const IMAGE_MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

/** Validate media format, file size, and PDF page count against configured MM-004 limits. */
export function validateVisualMediaInput(
	filePath: string,
	options: {
		page?: number;
		pageEnd?: number;
		limits?: Partial<MediaLimitsConfig>;
		fileSizeBytes?: number;
	} = {},
): MediaLimitCheckResult {
	const limits: MediaLimitsConfig = {
		allowedImageExtensions:
			options.limits?.allowedImageExtensions ?? DEFAULT_MEDIA_LIMITS_CONFIG.allowedImageExtensions,
		allowPdf: options.limits?.allowPdf ?? DEFAULT_MEDIA_LIMITS_CONFIG.allowPdf,
		maxFileSizeBytes: options.limits?.maxFileSizeBytes ?? DEFAULT_MEDIA_LIMITS_CONFIG.maxFileSizeBytes,
		maxPdfPagesPerCall: options.limits?.maxPdfPagesPerCall ?? DEFAULT_MEDIA_LIMITS_CONFIG.maxPdfPagesPerCall,
	};

	const resolvedPath = resolve(filePath);
	const ext = extname(resolvedPath).toLowerCase();
	const allowedImages = limits.allowedImageExtensions.map((e) =>
		e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`,
	);
	const isPdf = ext === ".pdf";
	const isAllowedImage = allowedImages.includes(ext) && Boolean(IMAGE_MIME_BY_EXT[ext]);

	if (isPdf && !limits.allowPdf) {
		return {
			ok: false,
			message: `媒体输入超限拒绝（MM-004）：当前配置禁止直接分析 PDF 文件，仅允许图片格式 ${allowedImages.join(", ")}。`,
		};
	}

	if (!isPdf && !isAllowedImage) {
		const allowedDesc = [...allowedImages, ...(limits.allowPdf ? [".pdf"] : [])].join(", ");
		return {
			ok: false,
			message: `媒体输入超限拒绝（MM-004）：不支持的文件格式 "${ext || "unknown"}"，允许格式为 ${allowedDesc}。`,
		};
	}

	const fileSizeBytes = options.fileSizeBytes ?? (existsSync(resolvedPath) ? statSync(resolvedPath).size : 0);
	if (fileSizeBytes > limits.maxFileSizeBytes) {
		const actualMb = (fileSizeBytes / (1024 * 1024)).toFixed(2);
		const maxMb = (limits.maxFileSizeBytes / (1024 * 1024)).toFixed(2);
		return {
			ok: false,
			message: `媒体输入超限拒绝（MM-004）：文件体积 ${actualMb} MB 超过单文件上限 ${maxMb} MB（${limits.maxFileSizeBytes} bytes）。请压缩图片或拆分 PDF 后再调用。`,
		};
	}

	if (isPdf) {
		const startPage = options.page ?? 1;
		const endPage = options.pageEnd ?? startPage;
		if (!Number.isInteger(startPage) || startPage < 1 || !Number.isInteger(endPage) || endPage < startPage) {
			return {
				ok: false,
				message: `媒体输入超限拒绝（MM-004）：非法 PDF 页码范围 page=${startPage}, page_end=${endPage}（必须为正整数且 page_end >= page）。`,
			};
		}
		const requestedPages = endPage - startPage + 1;
		if (requestedPages > limits.maxPdfPagesPerCall) {
			return {
				ok: false,
				message: `媒体输入超限拒绝（MM-004）：单次请求分析 ${requestedPages} 页 PDF（p${startPage}-p${endPage}），超过单次最大页数上限 ${limits.maxPdfPagesPerCall} 页。请分批指定较小页码区间。`,
			};
		}
		const pages: number[] = [];
		for (let p = startPage; p <= endPage; p++) {
			pages.push(p);
		}
		return { ok: true, kind: "pdf", ext, pages, fileSizeBytes };
	}

	return { ok: true, kind: "image", ext, pages: [], fileSizeBytes };
}

/** Analyze a local image or specific PDF page via the configured cloud Vision API, returning concise text only. */
export async function executeAnalyzeVisual(
	visionConfig: OptionalApiProviderConfig | undefined,
	input: AnalyzeVisualInput,
	options: VisualToolOptions = {},
): Promise<{ ok: true; answer: string; provenance: string } | { ok: false; message: string }> {
	const resolvedPath = resolve(input.filePath);
	const cloudBoundary = options.cloudBoundary ?? DEFAULT_CLOUD_BOUNDARY_CONFIG;
	if (
		!options.allowCloudDenyOverride &&
		(isCloudDeniedDocument(input.filePath, cloudBoundary) || isCloudDeniedDocument(resolvedPath, cloudBoundary))
	) {
		return {
			ok: false,
			message: `云端外发边界拦截 (PA-SEC-07)：目标文件 "${input.filePath}" 位于 cloud: deny 禁止外发目录，拒绝调用云端视觉 API。请改用本地 OCR 通道（cloudBoundary.ocrChannel="local"）或经人工单次审批放行。`,
		};
	}

	if (!visionConfig || !visionConfig.baseUrl || !visionConfig.model) {
		const localHint =
			cloudBoundary.ocrChannel === "local"
				? "当前默认 OCR 通道为 local，如需云端视觉图表解读，请在 assistant.config.json 中配置 models.vision。"
				: "请在 assistant.config.json 中配置 models.vision.baseUrl、models.vision.model 与 models.vision.credentialRef/apiKeyEnv，并通过 /doctor 检查配置状态。";
		return {
			ok: false,
			message: `云端视觉模型（models.vision）尚未配置。${localHint}`,
		};
	}

	const env = options.env ?? process.env;
	const apiKey = options.credentialStore
		? options.credentialStore.resolve(visionConfig.credentialRef, visionConfig.apiKeyEnv, env)
		: visionConfig.apiKeyEnv
			? env[visionConfig.apiKeyEnv]?.trim()
			: undefined;
	if ((visionConfig.credentialRef || visionConfig.apiKeyEnv) && !apiKey) {
		return {
			ok: false,
			message: `云端视觉模型缺少凭据（credentialRef=${visionConfig.credentialRef ?? "无"}, apiKeyEnv=${visionConfig.apiKeyEnv ?? "无"}），请使用 /credentials set 或环境变量配置后再调用 analyze_visual。`,
		};
	}

	if (!existsSync(resolvedPath)) {
		return { ok: false, message: `找不到目标文件：${input.filePath}` };
	}

	const limitCheck = validateVisualMediaInput(resolvedPath, {
		page: input.page,
		pageEnd: input.pageEnd,
		limits: options.mediaLimits,
	});
	if (!limitCheck.ok) {
		return { ok: false, message: limitCheck.message };
	}

	let imageBytes: Buffer;
	let mimeType: string;
	let provenance: string;

	if (limitCheck.kind === "pdf") {
		const page = limitCheck.pages[0] ?? 1;
		try {
			imageBytes = options.renderPdfPageToPng
				? options.renderPdfPageToPng(resolvedPath, page)
				: renderPdfPageViaPython(resolvedPath, page);
		} catch (error) {
			return {
				ok: false,
				message: `渲染 PDF 第 ${page} 页为图片失败：${error instanceof Error ? error.message : String(error)}`,
			};
		}
		mimeType = "image/png";
		provenance =
			limitCheck.pages.length > 1
				? `${input.filePath.replace(/\\/g, "/")}#p${limitCheck.pages[0]}-p${limitCheck.pages[limitCheck.pages.length - 1]}`
				: `${input.filePath.replace(/\\/g, "/")}#p${page}`;
	} else {
		imageBytes = readFileSync(resolvedPath);
		mimeType = IMAGE_MIME_BY_EXT[limitCheck.ext];
		provenance = input.filePath.replace(/\\/g, "/");
	}

	const base64 = imageBytes.toString("base64");
	const fetchFn = options.fetchFn ?? fetch;
	const timeoutMs = options.timeoutMs ?? 45_000;
	const provider = (visionConfig.provider ?? "openai-compatible").toLowerCase();

	try {
		const prompt = [
			"请严格基于所提供的图像内容回答以下问题，输出精炼、准确的中文事实与数值，不要编造看不清的信息：",
			`问题：${input.question}`,
		].join("\n");

		let res: Response;
		if (provider === "anthropic") {
			const endpoint = visionConfig.baseUrl.endsWith("/messages")
				? visionConfig.baseUrl
				: `${visionConfig.baseUrl.replace(/\/+$/, "")}/v1/messages`;
			res = await fetchFn(endpoint, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"anthropic-version": "2023-06-01",
					...(apiKey ? { "x-api-key": apiKey } : {}),
				},
				body: JSON.stringify({
					model: visionConfig.model,
					max_tokens: 1024,
					messages: [
						{
							role: "user",
							content: [
								{
									type: "image",
									source: { type: "base64", media_type: mimeType, data: base64 },
								},
								{ type: "text", text: prompt },
							],
						},
					],
				}),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} else {
			const endpoint = visionConfig.baseUrl.endsWith("/chat/completions")
				? visionConfig.baseUrl
				: `${visionConfig.baseUrl.replace(/\/+$/, "")}/chat/completions`;
			res = await fetchFn(endpoint, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
				},
				body: JSON.stringify({
					model: visionConfig.model,
					max_tokens: 1024,
					messages: [
						{
							role: "user",
							content: [
								{ type: "text", text: prompt },
								{ type: "image_url", image_url: { url: `data:${mimeType};base64,${base64}` } },
							],
						},
					],
				}),
				signal: AbortSignal.timeout(timeoutMs),
			});
		}

		if (!res.ok) {
			return { ok: false, message: `云端视觉 API 调用失败 (HTTP ${res.status}): ${await res.text()}` };
		}

		const payload: unknown = await res.json();
		const answer = extractVisionText(payload);
		if (!answer) {
			return { ok: false, message: "云端视觉 API 返回了空结果或无法识别的响应格式。" };
		}

		return { ok: true, answer, provenance };
	} catch (error) {
		return {
			ok: false,
			message: `云端视觉 API 请求异常：${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/** Register analyze_visual tool onto pi's ExtensionAPI. */
export function attachVisualTool(pi: ExtensionAPI, runtime: AssistantRuntime, options: VisualToolOptions = {}): void {
	pi.registerTool({
		name: "analyze_visual",
		label: "Analyze Visual",
		description:
			"针对本地图片、截图或 PDF 指定页调用云端视觉 API 进行图表/扫描件解读，仅返回针对问题的精炼文本结论与页码出处（不将原图塞入主上下文）。",
		promptSnippet: "调用云端视觉 API 解读截图、图表或 PDF 指定页（仅回传精炼文本与页码出处）",
		parameters: AnalyzeVisualParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const resolvedPath = resolve(ctx.cwd, params.file_path);
			const res = await executeAnalyzeVisual(
				runtime.config.models.vision,
				{
					filePath: resolvedPath,
					question: params.question,
					page: params.page,
					pageEnd: params.page_end,
				},
				{
					...options,
					mediaLimits: options.mediaLimits ?? runtime.config.mediaLimits,
					cloudBoundary: options.cloudBoundary ?? runtime.config.cloudBoundary,
					credentialStore: options.credentialStore ?? runtime.credentialStore,
				},
			);

			if (!res.ok) {
				return {
					content: [{ type: "text", text: res.message }],
					details: { error: res.message },
				};
			}

			const formatted = `[视觉分析结论 | 来源: ${res.provenance}]\n${res.answer}`;
			return {
				content: [{ type: "text", text: formatted }],
				details: { provenance: res.provenance, page: params.page },
			};
		},
	});
}

function renderPdfPageViaPython(pdfPath: string, page: number): Buffer {
	const pythonBin = process.platform === "win32" ? "python" : "python3";
	const script = [
		"import base64, sys, fitz",
		"doc = fitz.open(sys.argv[1])",
		"idx = int(sys.argv[2]) - 1",
		"if idx < 0 or idx >= len(doc): raise ValueError(f'Page {idx+1} out of range (1..{len(doc)})')",
		"pix = doc[idx].get_pixmap(dpi=150)",
		"sys.stdout.write(base64.b64encode(pix.tobytes('png')).decode('ascii'))",
	].join("; ");
	const b64 = execFileSync(pythonBin, ["-c", script, pdfPath, String(page)], {
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 25 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
	return Buffer.from(b64, "base64");
}

function extractVisionText(payload: unknown): string {
	if (typeof payload !== "object" || payload === null) return "";
	const record = payload as Record<string, unknown>;

	// OpenAI-compatible format
	if (Array.isArray(record.choices) && record.choices.length > 0) {
		const first = record.choices[0] as Record<string, unknown>;
		const message = first?.message as Record<string, unknown> | undefined;
		if (typeof message?.content === "string") {
			return message.content.trim();
		}
		if (Array.isArray(message?.content)) {
			return message.content
				.filter(
					(b): b is { type: string; text: string } =>
						typeof b === "object" &&
						b !== null &&
						(b as { type?: string }).type === "text" &&
						typeof (b as { text?: unknown }).text === "string",
				)
				.map((b) => b.text.trim())
				.join("\n")
				.trim();
		}
	}

	// Anthropic format
	if (Array.isArray(record.content)) {
		return record.content
			.filter(
				(b): b is { type: string; text: string } =>
					typeof b === "object" &&
					b !== null &&
					(b as { type?: string }).type === "text" &&
					typeof (b as { text?: unknown }).text === "string",
			)
			.map((b) => b.text.trim())
			.join("\n")
			.trim();
	}

	return "";
}
