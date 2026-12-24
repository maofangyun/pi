// 1B external research tools (web_search, fetch_url) with Section 4.1.5 & 4.4.4 hardening:
// - `web_search`: Bocha (China-accessible default) / Tavily / generic adapter, limit 5 (cap 10), untrusted wrap, taint
// - `fetch_url`: DNS/IP-level SSRF defense with pinned IP, per-hop egress domain check, drop Cookie/Auth/Referer,
//   5MB text streaming cap, charset detection (Content-Type -> HTML meta -> UTF-8 fatal -> GB18030), SPA warning,
//   10m session memory cache, AND controlled `saveTo` download strictly into `evidence/raw_docs/inbox/` (<=50MB, Layer 3).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { OptionalSearchConfig } from "../config.ts";
import { spillLargeToolOutput } from "../context/compaction.ts";
import type { SourceIndexStore } from "../context/source-index.ts";
import type { AssistantRuntime } from "../extension.ts";
import { isSubpathOrEqual, normalizeWindowsPath } from "../runtime/path-utils.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import type { EgressGuard } from "../security/egress-guard.ts";
import { type DnsLookupFn, validateFetchUrlSsrf } from "../security/ssrf-guard.ts";
import { type HitlAuditStore, requestHumanApproval, SECURITY_POLICY_VERSION } from "./hitl.ts";

const FETCH_MAX_REDIRECTS = 5;
const FETCH_PER_HOP_TIMEOUT_MS = 15_000;
const FETCH_TOTAL_TIMEOUT_MS = 30_000;
const FETCH_TEXT_MAX_BYTES = 5 * 1024 * 1024;
const FETCH_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
const FETCH_CACHE_TTL_MS = 10 * 60_000;
const ALLOWED_DOWNLOAD_EXTS = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp", ".md", ".txt", ".csv", ".json"]);

export interface WebSearchResultItem {
	title: string;
	url: string;
	snippet: string;
}

export interface WebToolsOptions {
	fetchFn?: typeof fetch;
	dnsLookup?: DnsLookupFn;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	credentialStore?: CredentialStore;
	egressGuard?: EgressGuard;
	hitlStore?: HitlAuditStore;
	sourceIndex?: SourceIndexStore;
	usingProxy?: boolean;
	isTainted?: () => boolean;
	onExternalContentIngested?: (source: string) => void;
	onDiscoveredUrl?: (url: string) => void;
	onInboxFileSaved?: (absPath: string, relPath: string) => void;
}

const WebSearchParams = Type.Object({
	query: Type.String({ description: "搜索关键词或问题" }),
	options: Type.Optional(
		Type.Object({
			limit: Type.Optional(Type.Number({ description: "返回条数，默认 5，上限 10", minimum: 1, maximum: 10 })),
			timeRange: Type.Optional(Type.String({ description: "可选时间范围过滤（如 day/week/month/year）" })),
			domains: Type.Optional(Type.Array(Type.String(), { description: "可选限定域名列表" })),
		}),
	),
	// Legacy alias kept for compatibility with existing callers
	max_results: Type.Optional(Type.Number({ minimum: 1, maximum: 10 })),
});

const FetchUrlParams = Type.Object({
	url: Type.String({ description: "要抓取的 http:// 或 https:// URL" }),
	options: Type.Optional(
		Type.Object({
			extractMode: Type.Optional(Type.Union([Type.Literal("markdown"), Type.Literal("text")])),
			saveTo: Type.Optional(
				Type.String({
					description:
						"受控资料下载：仅允许相对路径写入 evidence/raw_docs/inbox/（如 inbox/paper.pdf，<=50MB，触发层 3 确认）",
				}),
			),
		}),
	),
	max_chars: Type.Optional(Type.Number({ minimum: 500, maximum: 100000 })),
});

/** Wrap external untrusted content with explicit source provenance & untrusted="true" flag. */
export function wrapExternalContent(source: string, body: string): string {
	const safeSource = source.replace(/"/g, "&quot;");
	return `<external_content source="${safeSource}" untrusted="true">\n${body.trim()}\n</external_content>`;
}

/** Decode raw HTTP response bytes using `Content-Type charset` -> HTML `<meta charset>` -> `UTF-8 (fatal)` -> `GB18030`. */
export function decodeWebBytesDeterministic(bytes: Uint8Array, contentType: string): { text: string; charset: string } {
	const headerCharset = /charset\s*=\s*["']?([a-zA-Z0-9._-]+)["']?/i.exec(contentType)?.[1]?.toLowerCase();
	if (headerCharset && headerCharset !== "utf-8" && headerCharset !== "utf8") {
		try {
			return { text: new TextDecoder(headerCharset, { fatal: false }).decode(bytes), charset: headerCharset };
		} catch {
			// Fall through to meta/UTF-8/GB18030
		}
	}

	// Sniff first 2KB ASCII bytes for HTML <meta charset="...">
	const sniff = Buffer.from(bytes.subarray(0, Math.min(2048, bytes.byteLength))).toString("latin1");
	const metaCharset =
		/<meta[^>]+charset\s*=\s*["']?([a-zA-Z0-9._-]+)["']?/i.exec(sniff)?.[1]?.toLowerCase() ??
		/<meta[^>]+content\s*=\s*["'][^"']*charset=([a-zA-Z0-9._-]+)/i.exec(sniff)?.[1]?.toLowerCase();
	if (metaCharset && metaCharset !== "utf-8" && metaCharset !== "utf8") {
		try {
			return { text: new TextDecoder(metaCharset, { fatal: false }).decode(bytes), charset: metaCharset };
		} catch {
			// Fall through
		}
	}

	try {
		return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), charset: "utf-8" };
	} catch {
		return { text: new TextDecoder("gb18030", { fatal: false }).decode(bytes), charset: "gb18030" };
	}
}

/** Convert raw HTML into clean Markdown and flag probable empty SPA pages. */
export function htmlToMarkdown(html: string): string {
	let text = html
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<(script|style|noscript|svg|nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
		.replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n")
		.replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n")
		.replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n")
		.replace(/<h[4-6]\b[^>]*>([\s\S]*?)<\/h[4-6]>/gi, "\n#### $1\n")
		.replace(/<pre\b[^>]*><code\b[^>]*>([\s\S]*?)<\/code><\/pre>/gi, "\n```\n$1\n```\n")
		.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, "`$1`")
		.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)")
		.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, "\n- $1")
		.replace(/<(?:p|div|section|article|tr|br)\b[^>]*\/?>/gi, "\n")
		.replace(/<\/(?:p|div|section|article|tr|ul|ol|table)>/gi, "\n")
		.replace(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi, " | $1")
		.replace(/<[^>]+>/g, "");

	text = decodeBasicHtmlEntities(text)
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	return text;
}

/** Detect probable client-rendered SPA empty shell (`<noscript>` present and extracted body < 100 chars). */
export function isPossibleSpaEmptyContent(rawHtml: string, extractedText: string): boolean {
	const cleanedLen = extractedText.replace(/\s+/g, "").length;
	if (cleanedLen === 0) return true;
	return /<noscript\b/i.test(rawHtml) && cleanedLen < 100;
}

/** Validate magic bytes for controlled `saveTo` binary downloads (PDF / PNG / JPEG / WebP). */
export function verifyDownloadMagicBytes(bytes: Uint8Array, ext: string): boolean {
	if (ext === ".pdf") {
		return bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46; // %PDF
	}
	if (ext === ".png") {
		return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
	}
	if (ext === ".jpg" || ext === ".jpeg") {
		return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
	}
	if (ext === ".webp") {
		return (
			bytes.length >= 12 &&
			Buffer.from(bytes.subarray(0, 4)).toString("ascii") === "RIFF" &&
			Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP"
		);
	}
	return true;
}

/** Session-scoped 10-minute memory cache for fetched text pages (cache hits do NOT clear `tainted`). */
class FetchUrlMemoryCache {
	private readonly entries = new Map<string, { value: FetchUrlSuccess; expiresAt: number }>();

	get(key: string): FetchUrlSuccess | undefined {
		const ent = this.entries.get(key);
		if (!ent) return undefined;
		if (Date.now() > ent.expiresAt) {
			this.entries.delete(key);
			return undefined;
		}
		return ent.value;
	}

	set(key: string, value: FetchUrlSuccess): void {
		this.entries.set(key, { value, expiresAt: Date.now() + FETCH_CACHE_TTL_MS });
	}
}

interface FetchUrlSuccess {
	ok: true;
	text: string;
	finalUrl: string;
	artifactPath?: string;
	contentType: string;
	charset?: string;
	warning?: "possible_spa_empty_content";
	savedPath?: string;
	fromCache?: boolean;
}

/** Execute a web search against Bocha (default China-accessible), Tavily, or generic GET provider. */
export async function executeWebSearch(
	searchConfig: OptionalSearchConfig | undefined,
	query: string,
	maxResults = 5,
	options: WebToolsOptions & { timeRange?: string; domains?: string[] } = {},
): Promise<{ ok: true; items: WebSearchResultItem[] } | { ok: false; code?: string; message: string }> {
	if (!searchConfig || !searchConfig.baseUrl) {
		return {
			ok: false,
			code: "TOOL_DISABLED",
			message:
				"联网搜索后端（search）尚未配置。请在全局 assistant.config.json 配置 search.provider (bocha | tavily | generic)、baseUrl 与 credentialRef。",
		};
	}

	const env = options.env ?? process.env;
	const apiKey = options.credentialStore
		? options.credentialStore.resolve(searchConfig.credentialRef, searchConfig.apiKeyEnv, env)
		: searchConfig.apiKeyEnv
			? env[searchConfig.apiKeyEnv]?.trim()
			: undefined;
	if ((searchConfig.credentialRef || searchConfig.apiKeyEnv) && !apiKey) {
		return {
			ok: false,
			code: "CREDENTIAL_ERROR",
			message: `联网搜索后端缺少凭据（credentialRef=${searchConfig.credentialRef ?? "无"}）。`,
		};
	}

	const clampedLimit = Math.min(10, Math.max(1, maxResults));
	const fetchFn = options.fetchFn ?? fetch;
	const timeoutMs = options.timeoutMs ?? 20_000;
	const provider = (searchConfig.provider ?? "bocha").toLowerCase();

	try {
		let res: Response;
		if (provider === "bocha") {
			res = await fetchFn(searchConfig.baseUrl, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
				},
				body: JSON.stringify({
					query,
					count: clampedLimit,
					...(options.timeRange ? { freshness: options.timeRange } : {}),
					summary: true,
				}),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} else if (provider === "tavily") {
			res = await fetchFn(searchConfig.baseUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					api_key: apiKey,
					query,
					max_results: clampedLimit,
					...(options.domains ? { include_domains: options.domains } : {}),
				}),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} else {
			const url = new URL(searchConfig.baseUrl);
			url.searchParams.set("q", query);
			url.searchParams.set("format", "json");
			url.searchParams.set("count", String(clampedLimit));
			const headers: Record<string, string> = { Accept: "application/json" };
			if (apiKey) {
				headers.Authorization = `Bearer ${apiKey}`;
				headers["X-Subscription-Token"] = apiKey;
			}
			res = await fetchFn(url.toString(), {
				method: "GET",
				headers,
				signal: AbortSignal.timeout(timeoutMs),
			});
		}

		if (!res.ok) {
			return {
				ok: false,
				code: "NETWORK_ERROR",
				message: `NETWORK_ERROR：web_search HTTP ${res.status}: ${await res.text()}`,
			};
		}

		const payload: unknown = await res.json();
		const items = parseSearchResponse(payload).slice(0, clampedLimit);
		// Always mark taint upon web_search return (per §4.1.3 & §4.4.1)
		options.onExternalContentIngested?.(`web_search:${query}`);
		for (const it of items) {
			options.onDiscoveredUrl?.(it.url);
		}
		return { ok: true, items };
	} catch (error) {
		const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
		return {
			ok: false,
			code: isTimeout ? "TOOL_TIMEOUT" : "NETWORK_ERROR",
			message: `${isTimeout ? "TOOL_TIMEOUT" : "NETWORK_ERROR"}：web_search 请求异常: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/**
 * Fetch an HTTP(S) URL with full Section 4.1.5 & 4.4.4 protections:
 * - SSRF DNS/IP validation on EVERY redirect hop (blocks deformed IPs, private/loopback/metadata, embedded creds)
 * - Drops Cookie/Authorization/Referer; enforces GET & max 5 manual redirects
 * - Text mode: 5MB limit, charset detection + GB18030 fallback, SPA empty warning, `<external_content untrusted="true">`
 * - Download mode (`saveTo`): strictly `evidence/raw_docs/inbox/<rel>`, <=50MB, magic-byte check, no overwrite.
 */
export async function executeFetchUrl(
	urlStr: string,
	options: WebToolsOptions & {
		extractMode?: "markdown" | "text";
		maxChars?: number;
		artifactsDir?: string;
		sessionId?: string;
		toolCallId?: string;
		cache?: FetchUrlMemoryCache;
		downloadTargetAbs?: string;
		downloadExt?: string;
	} = {},
): Promise<FetchUrlSuccess | { ok: false; code?: string; message: string }> {
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(urlStr);
	} catch {
		return { ok: false, code: "NETWORK_ERROR", message: `无效的 URL：${urlStr}` };
	}

	const isDownload = Boolean(options.downloadTargetAbs);
	const extractMode = options.extractMode ?? "markdown";
	const cacheKey = !isDownload ? `${parsedUrl.toString()}::${extractMode}` : undefined;
	if (cacheKey && options.cache) {
		const cached = options.cache.get(cacheKey);
		if (cached) {
			options.onExternalContentIngested?.(cached.finalUrl);
			return { ...cached, fromCache: true };
		}
	}

	const fetchFn = options.fetchFn ?? fetch;
	const deadlineAt = Date.now() + Math.min(FETCH_TOTAL_TIMEOUT_MS, options.timeoutMs ?? FETCH_TOTAL_TIMEOUT_MS);

	try {
		let currentUrl = parsedUrl;
		let res: Response | undefined;

		for (let hop = 0; hop <= FETCH_MAX_REDIRECTS; hop++) {
			// Per-hop SSRF check
			const ssrf = await validateFetchUrlSsrf(currentUrl, {
				dnsLookup: options.dnsLookup,
				usingProxy: options.usingProxy,
			});
			if (!ssrf.allowed) {
				return { ok: false, code: ssrf.code, message: `${ssrf.code}：${ssrf.reason}` };
			}
			// Per-hop egress domain check
			if (options.egressGuard) {
				const domRes = options.egressGuard.evaluateDomainOnly(ssrf.hostname, Boolean(options.isTainted?.()));
				if (domRes.action === "block") {
					return { ok: false, code: domRes.code, message: domRes.reason };
				}
			}

			const remainingMs = Math.max(1000, deadlineAt - Date.now());
			const hopTimeout = Math.min(FETCH_PER_HOP_TIMEOUT_MS, remainingMs);

			res = await fetchFn(currentUrl.toString(), {
				method: "GET",
				credentials: "omit",
				redirect: "manual",
				headers: {
					"User-Agent": "pi-personal-assistant/0.1",
					Accept: isDownload ? "*/*" : "text/html,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.5",
				},
				signal: AbortSignal.timeout(hopTimeout),
			});

			if (res.status >= 300 && res.status < 400) {
				const location = res.headers.get("location");
				if (!location) {
					return {
						ok: false,
						code: "NETWORK_ERROR",
						message: `fetch_url 收到重定向 (HTTP ${res.status}) 但缺少 Location 头。`,
					};
				}
				if (hop === FETCH_MAX_REDIRECTS) {
					return {
						ok: false,
						code: "NETWORK_ERROR",
						message: `fetch_url 重定向次数超过上限（${FETCH_MAX_REDIRECTS} 次）。`,
					};
				}
				let nextUrl: URL;
				try {
					nextUrl = new URL(location, currentUrl);
				} catch {
					return { ok: false, code: "NETWORK_ERROR", message: `fetch_url 重定向目标非法：${location}` };
				}
				if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
					return {
						ok: false,
						code: "SECURITY_BLOCKED",
						message: `SECURITY_BLOCKED (PA-SEC-06)：禁止重定向至非 http(s) 协议 "${nextUrl.protocol}"。`,
					};
				}
				currentUrl = nextUrl;
				continue;
			}
			break;
		}

		if (!res || !res.ok) {
			return {
				ok: false,
				code: "NETWORK_ERROR",
				message: `NETWORK_ERROR：fetch_url HTTP ${res?.status ?? "unknown"}：${currentUrl.toString()}`,
			};
		}

		const contentType = res.headers.get("content-type") ?? "text/plain";
		const maxBytes = isDownload ? FETCH_DOWNLOAD_MAX_BYTES : FETCH_TEXT_MAX_BYTES;
		const contentLenHeader = Number.parseInt(res.headers.get("content-length") ?? "0", 10);
		if (contentLenHeader > maxBytes) {
			return {
				ok: false,
				code: "MEDIA_LIMIT_EXCEEDED",
				message: `MEDIA_LIMIT_EXCEEDED：响应体 ${contentLenHeader} 字节超过上限 ${maxBytes} 字节。`,
			};
		}

		// Controlled `saveTo` download mode
		if (isDownload && options.downloadTargetAbs && options.downloadExt) {
			const buf = await readResponseBytesWithCap(res, maxBytes);
			if (!buf) {
				return {
					ok: false,
					code: "MEDIA_LIMIT_EXCEEDED",
					message: `MEDIA_LIMIT_EXCEEDED：下载体积超过 50MB 上限。`,
				};
			}
			if (!verifyDownloadMagicBytes(buf, options.downloadExt)) {
				return {
					ok: false,
					code: "MEDIA_LIMIT_EXCEEDED",
					message: `MEDIA_LIMIT_EXCEEDED：下载文件内容魔数与扩展名 "${options.downloadExt}" 不匹配，已拒绝落盘。`,
				};
			}
			mkdirSync(resolve(options.downloadTargetAbs, ".."), { recursive: true });
			writeFileSync(options.downloadTargetAbs, buf);
			options.onExternalContentIngested?.(currentUrl.toString());
			options.onDiscoveredUrl?.(currentUrl.toString());
			return {
				ok: true,
				text: `已受控下载外部资料至 ${options.downloadTargetAbs}（${buf.byteLength} 字节，来源：${currentUrl.toString()}，已标记分支 tainted=true）。`,
				finalUrl: currentUrl.toString(),
				contentType,
				savedPath: options.downloadTargetAbs,
			};
		}

		// Text mode: reject non-text Content-Type
		const lowCt = contentType.toLowerCase();
		if (!/(?:text\/|application\/(?:json|xml|xhtml\+xml|javascript))/.test(lowCt)) {
			return {
				ok: false,
				code: "MEDIA_LIMIT_EXCEEDED",
				message: `MEDIA_LIMIT_EXCEEDED：文本抓取模式不支持 Content-Type "${contentType}"；如需下载 PDF/图片请传 saveTo。`,
			};
		}

		const bytes = await readResponseBytesWithCap(res, maxBytes);
		if (!bytes) {
			return {
				ok: false,
				code: "MEDIA_LIMIT_EXCEEDED",
				message: `MEDIA_LIMIT_EXCEEDED：网页响应体超过 5MB 上限。`,
			};
		}

		const decoded = decodeWebBytesDeterministic(bytes, contentType);
		const isHtml = lowCt.includes("html");
		const converted = isHtml
			? extractMode === "text"
				? htmlToMarkdown(decoded.text).replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
				: htmlToMarkdown(decoded.text)
			: decoded.text.trim();
		const spaWarning =
			isHtml && isPossibleSpaEmptyContent(decoded.text, converted) ? "possible_spa_empty_content" : undefined;

		// Record discovered links from HTML markdown
		if (options.onDiscoveredUrl) {
			options.onDiscoveredUrl(currentUrl.toString());
			for (const m of converted.matchAll(/https?:\/\/[^\s)>"']+/g)) {
				options.onDiscoveredUrl(m[0]);
			}
		}

		const maxChars = options.maxChars ?? 20_000;
		const bounded =
			converted.length > maxChars
				? `${converted.slice(0, maxChars)}\n\n... [truncated at ${maxChars} chars]`
				: converted;
		const spaPrefix = spaWarning
			? `[warning: ${spaWarning} — 疑似纯 JS 渲染页面，未提取到足够正文，请勿盲猜]\n\n`
			: "";
		const wrapped = wrapExternalContent(currentUrl.toString(), `${spaPrefix}${bounded}`);
		options.onExternalContentIngested?.(currentUrl.toString());

		let finalResult: FetchUrlSuccess = {
			ok: true,
			text: wrapped,
			finalUrl: currentUrl.toString(),
			contentType,
			charset: decoded.charset,
			warning: spaWarning,
		};

		if (options.artifactsDir && options.sessionId && options.toolCallId) {
			const spilled = spillLargeToolOutput({
				artifactsDir: options.artifactsDir,
				sessionId: options.sessionId,
				toolCallId: options.toolCallId,
				toolName: "fetch_url",
				fullText: wrapped,
			});
			if (spilled) {
				finalResult = { ...finalResult, text: spilled.previewText, artifactPath: spilled.artifactPath };
			}
		}

		if (cacheKey && options.cache) {
			options.cache.set(cacheKey, finalResult);
		}
		return finalResult;
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
		const isProxy = /proxy|tunnel/i.test(msg);
		const code = isTimeout ? "TOOL_TIMEOUT" : isProxy ? "NETWORK_PROXY_ERROR" : "NETWORK_ERROR";
		return {
			ok: false,
			code,
			message: `${code}：fetch_url 抓取异常：${msg}`,
		};
	}
}

async function readResponseBytesWithCap(res: Response, maxBytes: number): Promise<Uint8Array | null> {
	if (!res.body) {
		const ab = await res.arrayBuffer();
		return ab.byteLength > maxBytes ? null : new Uint8Array(ab);
	}
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (!value) continue;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

/** Register 1B `web_search` and `fetch_url` tools onto pi's ExtensionAPI. */
export function attachWebTools(pi: ExtensionAPI, runtime: AssistantRuntime, options: WebToolsOptions = {}): void {
	const cache = new FetchUrlMemoryCache();
	const resolvedOptions: WebToolsOptions = {
		...options,
		credentialStore: options.credentialStore ?? runtime.credentialStore,
		onExternalContentIngested:
			options.onExternalContentIngested ??
			((source: string) => {
				const active = runtime.taskRunManager?.getActiveRun();
				if (active) runtime.taskRunManager?.markTainted(active.runId, source);
			}),
		onDiscoveredUrl: options.onDiscoveredUrl ?? ((url: string) => options.egressGuard?.recordDiscoveredUrl(url)),
	};

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			'调用国内可用联网搜索后端（默认博查 Bocha / Tavily）检索网页线索。返回包裹 <external_content untrusted="true"> 并置 tainted。',
		promptSnippet: "联网搜索外部资料（未配置 API Key 时不暴露）",
		executionMode: "parallel",
		parameters: WebSearchParams,
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const limit = params.options?.limit ?? params.max_results ?? 5;
			const res = await executeWebSearch(
				runtime.config.models.search ?? runtime.config.search,
				params.query,
				limit,
				{
					...resolvedOptions,
					timeRange: params.options?.timeRange,
					domains: params.options?.domains,
				},
			);
			if (!res.ok) {
				return { content: [{ type: "text", text: res.message }], details: { ok: false, code: res.code } };
			}
			if (res.items.length === 0) {
				return {
					content: [{ type: "text", text: `未搜索到与 "${params.query}" 相关的网页结果。` }],
					details: { items: [] },
				};
			}
			const body = res.items
				.map((item, i) => `${i + 1}. **${item.title}**\n   URL: ${item.url}\n   ${item.snippet}`)
				.join("\n\n");
			const wrapped = wrapExternalContent(`web_search:${params.query}`, body);
			const spilled = spillLargeToolOutput({
				artifactsDir: runtime.workspace.artifactsDir,
				sessionId: ctx.sessionManager.getSessionId(),
				toolCallId,
				toolName: "web_search",
				fullText: wrapped,
			});
			return {
				content: [{ type: "text", text: spilled ? spilled.previewText : wrapped }],
				details: { items: res.items, artifactPath: spilled?.artifactPath },
			};
		},
	});

	pi.registerTool({
		name: "fetch_url",
		label: "Fetch URL",
		description:
			"抓取 http(s) 网页转 Markdown（含 SSRF 封堵、GBK 回退与 SPA 提示），或通过 saveTo 受控下载 PDF/图片至 evidence/raw_docs/inbox/。",
		promptSnippet: "抓取网页正文或受控下载 PDF/图片至 raw_docs/inbox/（DNS/IP SSRF 封堵）",
		executionMode: "parallel",
		parameters: FetchUrlParams,
		async execute(toolCallId, params, _signal, _onUpdate, ctx) {
			const saveTo = params.options?.saveTo?.trim();
			let downloadTargetAbs: string | undefined;
			let downloadExt: string | undefined;

			if (saveTo) {
				if (isAbsolute(saveTo) || saveTo.includes("..")) {
					return {
						content: [
							{
								type: "text",
								text: "PATH_OUT_OF_BOUNDS：saveTo 仅允许不含 .. 的相对路径（落盘至 evidence/raw_docs/inbox/）。",
							},
						],
						details: { ok: false },
					};
				}
				const inboxDir = resolve(runtime.workspace.rawDocsDir, "inbox");
				const cleanRel = saveTo.replace(/\\/g, "/").replace(/^inbox\//i, "");
				downloadTargetAbs = resolve(inboxDir, cleanRel);
				if (!isSubpathOrEqual(normalizeWindowsPath(downloadTargetAbs), normalizeWindowsPath(inboxDir))) {
					return {
						content: [
							{ type: "text", text: "PATH_OUT_OF_BOUNDS：saveTo 必须严格位于 evidence/raw_docs/inbox/ 内。" },
						],
						details: { ok: false },
					};
				}
				if (existsSync(downloadTargetAbs)) {
					return {
						content: [{ type: "text", text: `SECURITY_BLOCKED：禁止覆写已存在文件 ${downloadTargetAbs}。` }],
						details: { ok: false },
					};
				}
				downloadExt = extname(downloadTargetAbs).toLowerCase();
				if (!ALLOWED_DOWNLOAD_EXTS.has(downloadExt)) {
					return {
						content: [
							{ type: "text", text: `MEDIA_LIMIT_EXCEEDED：saveTo 不支持扩展名 "${downloadExt || "(none)"}"。` },
						],
						details: { ok: false },
					};
				}
				const hitlStore = options.hitlStore ?? runtime.hitlStore;
				if (hitlStore) {
					const decision = await requestHumanApproval(hitlStore, ctx, {
						sessionId: ctx.sessionManager.getSessionId(),
						runId: runtime.taskRunManager?.getActiveRun()?.runId,
						toolCallId,
						policyVersion: SECURITY_POLICY_VERSION,
						tool: "fetch_url",
						args: { url: params.url, saveTo },
						targetScope: "host_network",
						cwd: ctx.cwd,
						triggerSource: "fetch_url:saveTo",
						kind: "security_confirm",
						actionSummary: `受控下载外部文件至 evidence/raw_docs/inbox/${cleanRel}\n来源：${params.url}`,
						riskLevel: "high",
						affectedPaths: [downloadTargetAbs],
					});
					if (!decision.approved) {
						return {
							content: [{ type: "text", text: `USER_REJECTED：${decision.reason ?? "用户拒绝下载"}` }],
							details: { ok: false, rejected: true },
						};
					}
				}
			}

			const res = await executeFetchUrl(params.url, {
				...resolvedOptions,
				extractMode: params.options?.extractMode,
				maxChars: params.max_chars,
				artifactsDir: runtime.workspace.artifactsDir,
				sessionId: ctx.sessionManager.getSessionId(),
				toolCallId,
				cache,
				downloadTargetAbs,
				downloadExt,
				usingProxy: Boolean(runtime.config.network.proxyUrl),
			});
			if (!res.ok) {
				return { content: [{ type: "text", text: res.message }], details: { error: res.message, code: res.code } };
			}
			options.sourceIndex?.record({
				kind: "url",
				key: res.finalUrl,
				op: "fetch",
			});
			if (res.savedPath) {
				const relPath = join("evidence", "raw_docs", "inbox", saveTo!.replace(/^inbox[\\/]/i, "")).replace(
					/\\/g,
					"/",
				);
				options.onInboxFileSaved?.(res.savedPath, relPath);
			}
			return {
				content: [{ type: "text", text: res.text }],
				details: {
					url: params.url,
					finalUrl: res.finalUrl,
					contentType: res.contentType,
					charset: res.charset,
					warning: res.warning,
					artifactPath: res.artifactPath,
					savedPath: res.savedPath,
					fromCache: res.fromCache,
				},
			};
		},
	});
}

function parseSearchResponse(payload: unknown): WebSearchResultItem[] {
	if (typeof payload !== "object" || payload === null) return [];
	const record = payload as Record<string, unknown>;
	// Support Bocha (`data.webPages.value`), Tavily (`results`), Brave (`web.results`), generic (`items`).
	const dataRec = isPlainRecord(record.data) ? record.data : undefined;
	const webPagesRec = dataRec && isPlainRecord(dataRec.webPages) ? dataRec.webPages : undefined;
	const rawList = Array.isArray(webPagesRec?.value)
		? webPagesRec.value
		: Array.isArray(record.results)
			? record.results
			: isPlainRecord(record.web) && Array.isArray(record.web.results)
				? record.web.results
				: Array.isArray(record.items)
					? record.items
					: [];

	const items: WebSearchResultItem[] = [];
	for (const entry of rawList) {
		if (!isPlainRecord(entry)) continue;
		const title =
			typeof entry.name === "string" ? entry.name.trim() : typeof entry.title === "string" ? entry.title.trim() : "";
		const url =
			typeof entry.url === "string" ? entry.url.trim() : typeof entry.link === "string" ? entry.link.trim() : "";
		const snippet =
			typeof entry.summary === "string"
				? entry.summary.trim()
				: typeof entry.content === "string"
					? entry.content.trim()
					: typeof entry.snippet === "string"
						? entry.snippet.trim()
						: typeof entry.description === "string"
							? entry.description.trim()
							: "";
		if (url) items.push({ title: title || url, url, snippet });
	}
	return items;
}

function decodeBasicHtmlEntities(text: string): string {
	return text
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
