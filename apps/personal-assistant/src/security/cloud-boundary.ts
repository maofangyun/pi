// Cloud outbound data boundary enforcement (PA-SEC-07):
// 1. Explicit cloud channel disclosures (/doctor & /setup);
// 2. cloud: deny document/directory enforcement on RAG retrieval & analyze_visual;
// 3. Secret-guard scanning of all outbound retrieval snippets; local vs cloud OCR channel check.

import type { AssistantConfig, CloudBoundaryConfig } from "../config.ts";
import { redactSecretsInText } from "../memory/secret-guard.ts";
import type { RetrievedHit } from "../rag/retriever.ts";

export interface CloudOutboundChannelInfo {
	channel: "main_model" | "cloud_vision" | "web_search";
	configured: boolean;
	providerSummary: string;
	outboundDataDescription: string;
}

export interface CloudBoundaryFilterResult {
	hits: RetrievedHit[];
	redactedDenyPaths: string[];
	redactedSecretCount: number;
}

/** Describe all 3 cloud outbound channels and what data leaves the machine (shown in /doctor & /setup). */
export function describeCloudOutboundChannels(config: AssistantConfig): CloudOutboundChannelInfo[] {
	return [
		{
			channel: "main_model",
			configured: true,
			providerSummary: `${config.models.main.provider}/${config.models.main.model}`,
			outboundDataDescription:
				"发送对话上下文、检索命中的非 cloud:deny 笔记片段与工具摘要（受 secret-guard 脱敏保护）",
		},
		{
			channel: "cloud_vision",
			configured: Boolean(config.models.vision?.baseUrl && config.models.vision?.model),
			providerSummary: config.models.vision?.model
				? `${config.models.vision.provider ?? "custom"}/${config.models.vision.model} (OCR通道=${config.cloudBoundary.ocrChannel})`
				: `未配置 (OCR通道=${config.cloudBoundary.ocrChannel})`,
			outboundDataDescription:
				config.cloudBoundary.ocrChannel === "local"
					? "默认走本地 OCR/视觉通道，仅在显式调用云端视觉且非 cloud:deny 时外发指定图片或 PDF 单页"
					: "调用 analyze_visual 或云端 OCR 时外发指定图片或 PDF 单页图像（cloud:deny 文件自动拒绝）",
		},
		{
			channel: "web_search",
			configured: Boolean(config.search?.baseUrl),
			providerSummary: config.search?.baseUrl
				? `${config.search.provider ?? "custom"} (${config.search.baseUrl})`
				: "未配置",
			outboundDataDescription: "仅外发检索查询词（受宿主 egress-guard 长度与私有片段重合拦截保护）",
		},
	];
}

/** Determine whether a document path or frontmatter is marked cloud: deny (PA-SEC-07). */
export function isCloudDeniedDocument(
	relOrAbsPath: string,
	cloudBoundary: CloudBoundaryConfig,
	frontmatterCloudDeny?: boolean,
): boolean {
	if (frontmatterCloudDeny === true) return true;
	const normalized = relOrAbsPath.replace(/\\/g, "/").toLowerCase();
	for (const denyDir of cloudBoundary.denyDirs) {
		const normDir = denyDir
			.replace(/\\/g, "/")
			.replace(/^\/+|\/+$/g, "")
			.toLowerCase();
		if (!normDir) continue;
		if (normalized === normDir || normalized.startsWith(`${normDir}/`) || normalized.includes(`/${normDir}/`)) {
			return true;
		}
	}
	return false;
}

/**
 * Filter RAG retrieval hits before returning them to a cloud main model (PA-SEC-07):
 * - For cloud: deny documents (unless explicitly approved for this single call), emit ONLY title + path;
 * - Redact any accidental plaintext secrets from all outbound snippets.
 */
export function filterHitsForCloudDelivery(
	hits: readonly RetrievedHit[],
	cloudBoundary: CloudBoundaryConfig,
	options: { approvedDocPaths?: ReadonlySet<string> } = {},
): CloudBoundaryFilterResult {
	const redactedDenyPaths: string[] = [];
	let redactedSecretCount = 0;

	const filtered = hits.map((hit) => {
		const isDenied = isCloudDeniedDocument(hit.docPath, cloudBoundary, hit.cloudDeny);
		const isApproved = options.approvedDocPaths?.has(hit.docPath) ?? false;

		if (isDenied && !isApproved) {
			if (!redactedDenyPaths.includes(hit.docPath)) {
				redactedDenyPaths.push(hit.docPath);
			}
			return {
				...hit,
				cloudDeny: true,
				contextPrefix: `[文档: ${hit.title} | 路径: ${hit.docPath} | cloud: deny]`,
				content:
					"[云端外发边界拦截 (PA-SEC-07)：该文档已标记 cloud: deny，仅向主模型提供标题与路径，正文未外发。如确需使用，请经人工单次审批放行。]",
			};
		}

		const redactedBody = redactSecretsInText(hit.content);
		const redactedPrefix = redactSecretsInText(hit.contextPrefix);
		redactedSecretCount += redactedBody.redactedCount + redactedPrefix.redactedCount;
		return {
			...hit,
			contextPrefix: redactedPrefix.text,
			content: redactedBody.text,
		};
	});

	return {
		hits: filtered,
		redactedDenyPaths,
		redactedSecretCount,
	};
}
