// 1B Multimodal visual analysis tool (`analyze_visual`, Section 4.1.5):
// - Magic-byte format verification via `pi` `detectSupportedImageMimeTypeFromFile`
// - Hard limits: image <= 10MB (resized temp copy via `resizeImage`), PDF <= 50MB, single call <= 3 pages (`MEDIA_LIMIT_EXCEEDED`)
// - Renders ALL requested PDF pages via real Python 3 (excludes Store stub, `py -3` fallback) + PyMuPDF
// - Wraps result in `<external_content untrusted="true">`, writes SourceIndex, taints non-notes/non-trusted sources.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { detectSupportedImageMimeTypeFromFile, type ExtensionAPI, resizeImage } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DEFAULT_MEDIA_LIMITS_CONFIG, type MediaLimitsConfig, type OptionalApiProviderConfig } from "../config.ts";
import type { SourceIndexStore } from "../context/source-index.ts";
import type { AssistantRuntime } from "../extension.ts";
import { isSubpathOrEqual, isTrustedRawDocPath, normalizeWindowsPath } from "../runtime/path-utils.ts";
import { discoverRealPythonBinary } from "../runtime/python-runtime.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import { stripCredentialsFromEnv } from "../secrets/credential-store.ts";
import { wrapExternalContent } from "./web.ts";

export interface VisualToolOptions {
	fetchFn?: typeof fetch;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	mediaLimits?: Partial<MediaLimitsConfig>;
	credentialStore?: CredentialStore;
	sourceIndex?: SourceIndexStore;
	pythonPath?: string;
	renderPdfPageToPng?: (pdfPath: string, page: number) => Buffer;
	onExternalContentIngested?: (source: string) => void;
}

export interface AnalyzeVisualInput {
	filePath: string;
	question: string;
	pages?: string;
	page?: number;
	pageEnd?: number;
}

export type MediaLimitCheckResult =
	| { ok: true; kind: "image" | "pdf"; ext: string; pages: number[]; fileSizeBytes: number }
	| { ok: false; code: "MEDIA_LIMIT_EXCEEDED"; message: string };

const AnalyzeVisualParams = Type.Object({
	file_path: Type.String({ description: "本地图片（png/jpg/jpeg/webp/gif 首帧）或 PDF 文件路径" }),
	question: Type.String({ description: "针对该图片或 PDF 指定页要解答的具体问题" }),
	pages: Type.Optional(Type.String({ description: "PDF 页码（如 '12' 或 '12-14'，单次上限 3 页）" })),
	page: Type.Optional(Type.Number({ description: "兼容参数：PDF 起始页码（>=1）", minimum: 1 })),
	page_end: Type.Optional(Type.Number({ description: "兼容参数：PDF 结束页码（>=page）", minimum: 1 })),
});

const IMAGE_MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

/** Parse PDF page specification like `"12"` or `"12-14"` into sorted page numbers. */
export function parsePagesSpec(
	pagesStr?: string,
	page?: number,
	pageEnd?: number,
): { ok: true; pages: number[] } | { ok: false; message: string } {
	if (pagesStr && pagesStr.trim().length > 0) {
		const raw = pagesStr.trim();
		const rangeMatch = /^(\d+)\s*-\s*(\d+)$/.exec(raw);
		if (rangeMatch) {
			const start = Number.parseInt(rangeMatch[1]!, 10);
			const end = Number.parseInt(rangeMatch[2]!, 10);
			if (start < 1 || end < start) {
				return { ok: false, message: `非法页码区间 "${raw}"（要求正整数且 end >= start）。` };
			}
			const out: number[] = [];
			for (let p = start; p <= end; p++) out.push(p);
			return { ok: true, pages: out };
		}
		if (/^\d+$/.test(raw)) {
			const single = Number.parseInt(raw, 10);
			if (single < 1) return { ok: false, message: `非法页码 "${raw}"（必须 >= 1）。` };
			return { ok: true, pages: [single] };
		}
		return { ok: false, message: `无法解析页码参数 "${raw}"，请使用 "12" 或 "12-14"。` };
	}
	const start = page ?? 1;
	const end = pageEnd ?? start;
	if (!Number.isInteger(start) || start < 1 || !Number.isInteger(end) || end < start) {
		return { ok: false, message: `非法 PDF 页码范围 page=${start}, page_end=${end}。` };
	}
	const out: number[] = [];
	for (let p = start; p <= end; p++) out.push(p);
	return { ok: true, pages: out };
}

/** Validate media format, separate image (10MB) / PDF (50MB) sizes, and PDF page cap (3 pages). */
export function validateVisualMediaInput(
	filePath: string,
	options: {
		pages?: string;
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
		maxImageSizeBytes:
			options.limits?.maxImageSizeBytes ??
			options.limits?.maxFileSizeBytes ??
			DEFAULT_MEDIA_LIMITS_CONFIG.maxImageSizeBytes,
		maxPdfSizeBytes: options.limits?.maxPdfSizeBytes ?? DEFAULT_MEDIA_LIMITS_CONFIG.maxPdfSizeBytes,
		maxFileSizeBytes: options.limits?.maxFileSizeBytes ?? DEFAULT_MEDIA_LIMITS_CONFIG.maxImageSizeBytes,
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
			code: "MEDIA_LIMIT_EXCEEDED",
			message: `MEDIA_LIMIT_EXCEEDED：当前配置禁止直接分析 PDF 文件。`,
		};
	}
	if (!isPdf && !isAllowedImage) {
		const allowedDesc = [...allowedImages, ...(limits.allowPdf ? [".pdf"] : [])].join(", ");
		return {
			ok: false,
			code: "MEDIA_LIMIT_EXCEEDED",
			message: `MEDIA_LIMIT_EXCEEDED：不支持的文件格式 "${ext || "unknown"}"，允许格式为 ${allowedDesc}。`,
		};
	}

	const fileSizeBytes = options.fileSizeBytes ?? (existsSync(resolvedPath) ? statSync(resolvedPath).size : 0);
	const sizeCap = isPdf ? limits.maxPdfSizeBytes : limits.maxImageSizeBytes;
	if (fileSizeBytes > sizeCap) {
		const actualMb = (fileSizeBytes / (1024 * 1024)).toFixed(2);
		const maxMb = (sizeCap / (1024 * 1024)).toFixed(2);
		return {
			ok: false,
			code: "MEDIA_LIMIT_EXCEEDED",
			message: `MEDIA_LIMIT_EXCEEDED：${isPdf ? "PDF" : "图片"}体积 ${actualMb} MB 超过上限 ${maxMb} MB。`,
		};
	}

	if (isPdf) {
		const parsedPages = parsePagesSpec(options.pages, options.page, options.pageEnd);
		if (!parsedPages.ok) {
			return { ok: false, code: "MEDIA_LIMIT_EXCEEDED", message: `MEDIA_LIMIT_EXCEEDED：${parsedPages.message}` };
		}
		if (parsedPages.pages.length > limits.maxPdfPagesPerCall) {
			return {
				ok: false,
				code: "MEDIA_LIMIT_EXCEEDED",
				message: `MEDIA_LIMIT_EXCEEDED：单次请求分析 ${parsedPages.pages.length} 页 PDF，超过上限 ${limits.maxPdfPagesPerCall} 页。请分批指定。`,
			};
		}
		return { ok: true, kind: "pdf", ext, pages: parsedPages.pages, fileSizeBytes };
	}

	return { ok: true, kind: "image", ext, pages: [], fileSizeBytes };
}

function isPdfMagicBytes(filePath: string): boolean {
	try {
		const buf = readFileSync(filePath).subarray(0, 4);
		return buf.length === 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46;
	} catch {
		return false;
	}
}

/** Analyze a local image or up to 3 PDF pages via configured cloud Vision API (concise text + provenance only). */
export async function executeAnalyzeVisual(
	visionConfig: OptionalApiProviderConfig | undefined,
	input: AnalyzeVisualInput,
	options: VisualToolOptions = {},
): Promise<
	{ ok: true; answer: string; provenance: string; pages: number[] } | { ok: false; code?: string; message: string }
> {
	const resolvedPath = resolve(input.filePath);
	const modelName = visionConfig?.modelId ?? visionConfig?.model;
	if (!visionConfig || !visionConfig.baseUrl || !modelName) {
		return {
			ok: false,
			code: "TOOL_DISABLED",
			message: "云端视觉模型（models.vision）尚未配置，请先在全局配置中设置并录入 DPAPI 凭据。",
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
			code: "CREDENTIAL_ERROR",
			message: `云端视觉模型缺少凭据（credentialRef=${visionConfig.credentialRef ?? "无"}）。`,
		};
	}

	if (!existsSync(resolvedPath)) {
		return { ok: false, code: "IO_ERROR", message: `找不到目标文件：${input.filePath}` };
	}

	const limitCheck = validateVisualMediaInput(resolvedPath, {
		pages: input.pages,
		page: input.page,
		pageEnd: input.pageEnd,
		limits: options.mediaLimits,
	});
	if (!limitCheck.ok) {
		return { ok: false, code: limitCheck.code, message: limitCheck.message };
	}

	// Magic-byte verification via pi `detectSupportedImageMimeTypeFromFile` / `%PDF`
	const renderedImages: Array<{ bytes: Buffer; mimeType: string; pageLabel?: string }> = [];
	let provenance: string;

	if (limitCheck.kind === "pdf") {
		if (!isPdfMagicBytes(resolvedPath)) {
			return {
				ok: false,
				code: "MEDIA_LIMIT_EXCEEDED",
				message: "MEDIA_LIMIT_EXCEEDED：目标文件不是合法 PDF（魔数校验失败）。",
			};
		}
		for (const p of limitCheck.pages) {
			try {
				const rawPng = options.renderPdfPageToPng
					? options.renderPdfPageToPng(resolvedPath, p)
					: renderPdfPageViaPython(resolvedPath, p, options.pythonPath);
				renderedImages.push({ bytes: rawPng, mimeType: "image/png", pageLabel: `p${p}` });
			} catch (error) {
				return {
					ok: false,
					code: "TOOL_EXECUTION_ERROR",
					message: `渲染 PDF 第 ${p} 页失败：${error instanceof Error ? error.message : String(error)}`,
				};
			}
		}
		provenance =
			limitCheck.pages.length > 1
				? `${input.filePath.replace(/\\/g, "/")}#p${limitCheck.pages[0]}-p${limitCheck.pages[limitCheck.pages.length - 1]}`
				: `${input.filePath.replace(/\\/g, "/")}#p${limitCheck.pages[0]}`;
	} else {
		const detectedMime = await detectSupportedImageMimeTypeFromFile(resolvedPath);
		if (!detectedMime) {
			return {
				ok: false,
				code: "MEDIA_LIMIT_EXCEEDED",
				message: `MEDIA_LIMIT_EXCEEDED：文件魔数校验未通过（非受支持的 png/jpg/webp/gif 图像）。`,
			};
		}
		const rawBytes = readFileSync(resolvedPath);
		// Resize temporary copy ONLY (never mutates original file on disk!)
		const resized = await resizeImage(rawBytes, detectedMime);
		const uploadBytes = resized ? Buffer.from(resized.data, "base64") : rawBytes;
		const uploadMime = resized ? resized.mimeType : detectedMime;
		renderedImages.push({ bytes: uploadBytes, mimeType: uploadMime });
		provenance = input.filePath.replace(/\\/g, "/");
	}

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
			const contentBlocks = [
				...renderedImages.map((img) => ({
					type: "image",
					source: { type: "base64", media_type: img.mimeType, data: img.bytes.toString("base64") },
				})),
				{ type: "text", text: prompt },
			];
			res = await fetchFn(endpoint, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"anthropic-version": "2023-06-01",
					...(apiKey ? { "x-api-key": apiKey } : {}),
				},
				body: JSON.stringify({
					model: modelName,
					max_tokens: 1024,
					messages: [{ role: "user", content: contentBlocks }],
				}),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} else {
			const endpoint = visionConfig.baseUrl.endsWith("/chat/completions")
				? visionConfig.baseUrl
				: `${visionConfig.baseUrl.replace(/\/+$/, "")}/chat/completions`;
			const contentBlocks = [
				{ type: "text", text: prompt },
				...renderedImages.map((img) => ({
					type: "image_url",
					image_url: { url: `data:${img.mimeType};base64,${img.bytes.toString("base64")}` },
				})),
			];
			res = await fetchFn(endpoint, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
				},
				body: JSON.stringify({
					model: modelName,
					max_tokens: 1024,
					messages: [{ role: "user", content: contentBlocks }],
				}),
				signal: AbortSignal.timeout(timeoutMs),
			});
		}

		if (!res.ok) {
			return {
				ok: false,
				code: "NETWORK_ERROR",
				message: `云端视觉 API 失败 (HTTP ${res.status}): ${await res.text()}`,
			};
		}

		const payload: unknown = await res.json();
		const answer = extractVisionText(payload);
		if (!answer) {
			return { ok: false, code: "TOOL_EXECUTION_ERROR", message: "云端视觉 API 返回空结果。" };
		}
		return { ok: true, answer, provenance, pages: limitCheck.pages };
	} catch (error) {
		return {
			ok: false,
			code: "NETWORK_ERROR",
			message: `云端视觉 API 请求异常：${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/** Register 1B `analyze_visual` tool onto pi's ExtensionAPI. */
export function attachVisualTool(pi: ExtensionAPI, runtime: AssistantRuntime, options: VisualToolOptions = {}): void {
	pi.registerTool({
		name: "analyze_visual",
		label: "Analyze Visual",
		description:
			"调用云端视觉 API 解读本地图片（<=10MB，魔数校验）或 PDF 页面（<=50MB，单次 <=3 页），仅返回精炼文本与出处并隔离不可信来源。",
		promptSnippet: "解读截图、图表或 PDF 指定页（<=10MB 图 / <=50MB PDF / <=3 页）",
		executionMode: "parallel",
		parameters: AnalyzeVisualParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const resolvedPath = resolve(ctx.cwd, params.file_path);
			const res = await executeAnalyzeVisual(
				runtime.config.models.vision,
				{
					filePath: resolvedPath,
					question: params.question,
					pages: params.pages,
					page: params.page,
					pageEnd: params.page_end,
				},
				{
					...options,
					mediaLimits: options.mediaLimits ?? runtime.config.media,
					credentialStore: options.credentialStore ?? runtime.credentialStore,
					pythonPath: options.pythonPath ?? runtime.config.runtime.pythonPath,
				},
			);

			if (!res.ok) {
				return {
					content: [{ type: "text", text: res.message }],
					details: { error: res.message, code: res.code },
				};
			}

			// Track in SourceIndex & mark tainted unless inside `knowledge/notes/` or global `trustedRawDocDirs`
			options.sourceIndex?.record(
				{
					kind: res.pages.length > 0 ? "pdf" : "file",
					key: res.provenance,
					op: "read",
					...(res.pages.length > 0 ? { pages: res.pages } : {}),
				},
				runtime.workspace.root,
			);
			const normPath = normalizeWindowsPath(resolvedPath);
			const normNotes = normalizeWindowsPath(runtime.workspace.notesDir);
			const isTrustedSource =
				isSubpathOrEqual(normPath, normNotes) ||
				isTrustedRawDocPath(normPath, runtime.workspace.root, runtime.config.security.trustedRawDocDirs);
			if (!isTrustedSource) {
				options.onExternalContentIngested?.(`visual:${res.provenance}`);
			}

			const wrapped = wrapExternalContent(
				`visual:${res.provenance}`,
				`[视觉分析结论 | 来源: ${res.provenance}]\n${res.answer}`,
			);
			return {
				content: [{ type: "text", text: wrapped }],
				details: { provenance: res.provenance, pages: res.pages, tainted: !isTrustedSource },
			};
		},
	});
}

function renderPdfPageViaPython(pdfPath: string, page: number, explicitPythonPath?: string): Buffer {
	const py = discoverRealPythonBinary({ explicitPath: explicitPythonPath });
	if (!py.available || !py.command) {
		throw new Error("未检测到可用的真实 Python 3 解释器（已排除 Windows Store 占位程序并尝试 py -3）。");
	}
	const script = [
		"import base64, sys, fitz",
		"doc = fitz.open(sys.argv[1])",
		"idx = int(sys.argv[2]) - 1",
		"if idx < 0 or idx >= len(doc): raise ValueError(f'Page {idx+1} out of range (1..{len(doc)})')",
		"pix = doc[idx].get_pixmap(dpi=150)",
		"sys.stdout.write(base64.b64encode(pix.tobytes('png')).decode('ascii'))",
	].join("; ");
	const b64 = execFileSync(py.command, [...py.argsPrefix, "-c", script, pdfPath, String(page)], {
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 25 * 1024 * 1024,
		env: stripCredentialsFromEnv(process.env),
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
	return Buffer.from(b64, "base64");
}

function extractVisionText(payload: unknown): string {
	if (typeof payload !== "object" || payload === null) return "";
	const record = payload as Record<string, unknown>;
	if (Array.isArray(record.choices) && record.choices.length > 0) {
		const first = record.choices[0] as Record<string, unknown>;
		const message = first?.message as Record<string, unknown> | undefined;
		if (typeof message?.content === "string") return message.content.trim();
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
