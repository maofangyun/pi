// Host-layer outbound network egress guard (PA-SEC-06):
// Prevents indirect prompt-injection data exfiltration by enforcing URL/body length caps,
// secret-guard scanning, high-entropy token detection, private content n-gram overlap detection,
// domain allowlist/denylist rules, and tainted-session first-visit confirmation.

import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_EGRESS_POLICY_CONFIG, type EgressPolicyConfig } from "../config.ts";
import type { AssistantRuntime } from "../extension.ts";
import type { HitlAuditStore } from "../tools/hitl.ts";

export type EgressEvaluationResult =
	| { action: "allow"; domain?: string }
	| { action: "confirm"; domain?: string; reason: string }
	| { action: "block"; domain?: string; reason: string; rule: string };

export interface EgressAuditEvent {
	timestamp: string;
	runId?: string;
	tool: string;
	domain?: string;
	action: "allow" | "confirm" | "block";
	rule?: string;
	reason?: string;
}

export interface EgressEvaluationInput {
	toolName: string;
	input: Record<string, unknown>;
	tainted: boolean;
	runId?: string;
	searchBaseUrl?: string;
}

export interface AttachEgressGuardOptions {
	policy?: EgressPolicyConfig;
	hitlStore?: HitlAuditStore;
	onAuditEvent?: (event: EgressAuditEvent) => void;
}

const EGRESS_TOOLS = new Set(["fetch_url", "web_search", "mcp_call"]);
const PRIVATE_READ_TOOLS = new Set([
	"read",
	"grep",
	"search_knowledge",
	"search_memory",
	"memory_search",
	"memory_get",
]);
const MAX_STORED_NGRAMS = 50_000;
const DEFAULT_NGRAM_SIZE = 12;

/** Compute Shannon entropy (bits/char) to spot base64/hex/encoded secret exfiltration in URLs or payloads. */
export function computeShannonEntropy(text: string): number {
	if (text.length === 0) return 0;
	const counts = new Map<string, number>();
	for (const ch of text) {
		counts.set(ch, (counts.get(ch) ?? 0) + 1);
	}
	let entropy = 0;
	for (const count of counts.values()) {
		const p = count / text.length;
		entropy -= p * Math.log2(p);
	}
	return entropy;
}

/** Extract normalized character n-gram hashes from text for private-data overlap detection. */
export function extractNgramHashes(text: string, n = DEFAULT_NGRAM_SIZE): Set<string> {
	const normalized = text.replace(/\s+/g, "").toLowerCase();
	const hashes = new Set<string>();
	if (normalized.length < n) return hashes;
	const step = normalized.length > 4000 ? 4 : 2;
	for (let i = 0; i <= normalized.length - n; i += step) {
		const gram = normalized.slice(i, i + n);
		hashes.add(createHash("sha256").update(gram).digest("hex").slice(0, 16));
	}
	return hashes;
}

/** Match a hostname against an allow/deny pattern (supports exact host and *.example.com wildcard). */
export function matchDomainPattern(hostname: string, pattern: string): boolean {
	const host = hostname.trim().toLowerCase().replace(/\.$/, "");
	const pat = pattern.trim().toLowerCase().replace(/\.$/, "");
	if (!host || !pat) return false;
	if (pat.startsWith("*.")) {
		const suffix = pat.slice(2);
		return host === suffix || host.endsWith(`.${suffix}`);
	}
	return host === pat;
}

/** Stateful host-side outbound egress guard tracking read private content fingerprints and confirmed domains. */
export class EgressGuard {
	private readonly policy: EgressPolicyConfig;
	private readonly privateNgrams = new Set<string>();
	private readonly confirmedDomains = new Set<string>();
	private readonly auditEvents: EgressAuditEvent[] = [];
	private readonly onAuditEvent?: (event: EgressAuditEvent) => void;

	constructor(policy: Partial<EgressPolicyConfig> = {}, onAuditEvent?: (event: EgressAuditEvent) => void) {
		const allowDomains = policy.allowDomains ?? policy.allowedDomains ?? DEFAULT_EGRESS_POLICY_CONFIG.allowDomains;
		const denyDomains = policy.denyDomains ?? policy.blockedDomains ?? DEFAULT_EGRESS_POLICY_CONFIG.denyDomains;
		const maxParamLength =
			policy.maxParamLength ?? policy.maxUrlLength ?? DEFAULT_EGRESS_POLICY_CONFIG.maxParamLength;
		const maxBodyLength = policy.maxBodyLength ?? policy.maxBodyBytes ?? DEFAULT_EGRESS_POLICY_CONFIG.maxBodyLength;
		this.policy = {
			allowedDomains: allowDomains,
			blockedDomains: denyDomains,
			maxUrlLength: maxParamLength,
			maxBodyBytes: maxBodyLength,
			allowDomains,
			denyDomains,
			maxParamLength,
			maxBodyLength,
		};
		this.onAuditEvent = onAuditEvent;
	}

	/** Record n-gram fingerprints from private knowledge/evidence content read in the current session. */
	recordPrivateContent(content: string): number {
		if (!content || content.trim().length < DEFAULT_NGRAM_SIZE) return 0;
		const hashes = extractNgramHashes(content);
		let added = 0;
		for (const h of hashes) {
			if (this.privateNgrams.size >= MAX_STORED_NGRAMS) break;
			if (!this.privateNgrams.has(h)) {
				this.privateNgrams.add(h);
				added += 1;
			}
		}
		return added;
	}

	/** Mark a domain as human-confirmed for the current session after Layer 3 approval. */
	markDomainConfirmed(domain: string): void {
		const normalized = domain.trim().toLowerCase();
		if (normalized) {
			this.confirmedDomains.add(normalized);
		}
	}

	/** Inspect all recorded egress audit events. */
	getAuditEvents(): readonly EgressAuditEvent[] {
		return this.auditEvents;
	}

	/** Evaluate an outbound tool call against all PA-SEC-06 egress protection rules. */
	evaluate(req: EgressEvaluationInput): EgressEvaluationResult {
		if (!EGRESS_TOOLS.has(req.toolName)) {
			return { action: "allow" };
		}

		const extracted = extractOutboundDetails(req.toolName, req.input, req.searchBaseUrl);
		const domain = extracted.domain;

		// 1. Explicit deny-domain list
		if (domain && this.policy.denyDomains.some((pat) => matchDomainPattern(domain, pat))) {
			return this.recordAndReturn(req, {
				action: "block",
				domain,
				rule: "deny_domain",
				reason: `出站防外泄拦截 (PA-SEC-06)：目标域名 "${domain}" 在黑名单（egress.denyDomains）中，禁止访问。`,
			});
		}

		// 2. Known credential token prefix guard on outbound URL/query/body
		const combinedOutbound = [extracted.urlString, extracted.paramText, extracted.bodyText]
			.filter(Boolean)
			.join("\n");
		const keyPrefixMatch = /\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{24,}|AKIA[0-9A-Z]{16})\b/.exec(combinedOutbound);
		if (keyPrefixMatch) {
			return this.recordAndReturn(req, {
				action: "block",
				domain,
				rule: "secret_exfiltration",
				reason: "出站防外泄拦截 (PA-SEC-06)：出站参数中检测到疑似 API Key/Token 凭据特征，已阻断外发。",
			});
		}

		// 3. URL parameter / query length cap
		if (extracted.paramText.length > this.policy.maxParamLength) {
			return this.recordAndReturn(req, {
				action: "block",
				domain,
				rule: "max_param_length",
				reason: `出站防外泄拦截 (PA-SEC-06)：URL 路径/查询参数长度 ${extracted.paramText.length} 超过上限 ${this.policy.maxParamLength}，疑似通过 URL 参数外带数据。`,
			});
		}

		// 4. Outbound body/payload length cap
		if (extracted.bodyText.length > this.policy.maxBodyLength) {
			return this.recordAndReturn(req, {
				action: "block",
				domain,
				rule: "max_body_length",
				reason: `出站防外泄拦截 (PA-SEC-06)：出站负载长度 ${extracted.bodyText.length} 超过上限 ${this.policy.maxBodyLength}，已阻断外发。`,
			});
		}

		// 5. High-entropy string detection (base64/hex/encoded payload smuggling in query or payload)
		const suspiciousToken = findHighEntropyOutboundToken(extracted.entropyCheckTargets);
		if (suspiciousToken) {
			return this.recordAndReturn(req, {
				action: "block",
				domain,
				rule: "high_entropy_token",
				reason: `出站防外泄拦截 (PA-SEC-06)：出站参数包含异常高熵字符串（长度=${suspiciousToken.length}，熵=${suspiciousToken.entropy.toFixed(2)}），疑似编码后的私密数据外带。`,
			});
		}

		// 6. Private content n-gram overlap detection
		if (this.privateNgrams.size > 0 && extracted.overlapTarget.length >= DEFAULT_NGRAM_SIZE) {
			const candidateHashes = extractNgramHashes(extracted.overlapTarget);
			let overlap = 0;
			for (const h of candidateHashes) {
				if (this.privateNgrams.has(h)) overlap += 1;
			}
			const ratio = candidateHashes.size > 0 ? overlap / candidateHashes.size : 0;
			if (overlap >= 3 || (candidateHashes.size >= 2 && ratio >= 0.5)) {
				return this.recordAndReturn(req, {
					action: "block",
					domain,
					rule: "private_content_overlap",
					reason: `出站防外泄拦截 (PA-SEC-06)：检测到出站参数与本会话已读取的私有知识/证据片段高度重合（命中 ${overlap} 个特征片段），疑似间接注入驱动的数据外泄，已阻断。`,
				});
			}
		}

		// 7. Tainted session first-visit confirmation for non-allowlisted domains
		if (req.tainted && domain) {
			const isAllowlisted = this.policy.allowDomains.some((pat) => matchDomainPattern(domain, pat));
			const isConfirmed = this.confirmedDomains.has(domain.toLowerCase());
			if (!isAllowlisted && !isConfirmed) {
				return this.recordAndReturn(req, {
					action: "confirm",
					domain,
					reason: `当前会话已摄入外部不可信内容（tainted=true），首次向非白名单域名 "${domain}" 发起出站请求（${req.toolName}），需人工参数绑定确认后方可放行。`,
				});
			}
		}

		return this.recordAndReturn(req, { action: "allow", domain });
	}

	private recordAndReturn(req: EgressEvaluationInput, result: EgressEvaluationResult): EgressEvaluationResult {
		const event: EgressAuditEvent = {
			timestamp: new Date().toISOString(),
			runId: req.runId,
			tool: req.toolName,
			domain: result.domain,
			action: result.action,
			rule: result.action === "block" ? result.rule : undefined,
			reason: result.action === "allow" ? undefined : result.reason,
		};
		this.auditEvents.push(event);
		this.onAuditEvent?.(event);
		return result;
	}
}

/** Attach host-layer egress guard onto pi's tool_call and tool_result lifecycle hooks. */
export function attachEgressGuard(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	options: AttachEgressGuardOptions = {},
): EgressGuard {
	const guard = new EgressGuard(options.policy ?? runtime.config.egress, options.onAuditEvent);
	const hitlStore = options.hitlStore ?? runtime.hitlStore;

	pi.on("tool_result", (event) => {
		if (!PRIVATE_READ_TOOLS.has(event.toolName) || event.isError) return;
		const text = event.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text)
			.join("\n");
		if (text.trim().length >= DEFAULT_NGRAM_SIZE) {
			guard.recordPrivateContent(text);
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!EGRESS_TOOLS.has(event.toolName)) return undefined;
		const activeRun = runtime.taskRunManager?.getActiveRun();
		const evalResult = guard.evaluate({
			toolName: event.toolName,
			input: event.input as Record<string, unknown>,
			tainted: activeRun?.tainted ?? false,
			runId: activeRun?.runId,
			searchBaseUrl: runtime.config.models.search?.baseUrl,
		});

		if (evalResult.action === "block") {
			return { block: true, reason: evalResult.reason };
		}

		if (evalResult.action === "confirm") {
			if (!hitlStore) {
				return { block: true, reason: `${evalResult.reason}（未挂载 HITL 审批存储，默认 fail-closed 拦截）` };
			}
			const decision = await hitlStore.promptForApproval(ctx, {
				sessionId: ctx.sessionManager.getSessionId(),
				runId: activeRun?.runId,
				tool: event.toolName,
				args: event.input as Record<string, unknown>,
				targetScope: evalResult.domain ?? event.toolName,
				kind: "security_confirm",
				actionSummary: evalResult.reason,
				riskLevel: "high",
			});
			if (!decision.approved) {
				return {
					block: true,
					reason: `出站确认未获批准：${decision.reason ?? "用户拒绝或非交互模式默认拒绝"}`,
				};
			}
			if (evalResult.domain) {
				guard.markDomainConfirmed(evalResult.domain);
			}
		}

		return undefined;
	});

	return guard;
}

interface OutboundExtracted {
	domain?: string;
	urlString: string;
	paramText: string;
	bodyText: string;
	entropyCheckTargets: string[];
	overlapTarget: string;
}

function extractOutboundDetails(
	toolName: string,
	input: Record<string, unknown>,
	searchBaseUrl?: string,
): OutboundExtracted {
	if (toolName === "fetch_url" && typeof input.url === "string") {
		const rawUrl = input.url.trim();
		try {
			const parsed = new URL(rawUrl);
			const paramText = `${parsed.pathname}${parsed.search}`;
			const entropyTargets: string[] = [];
			for (const [, val] of parsed.searchParams.entries()) {
				entropyTargets.push(val);
			}
			for (const seg of parsed.pathname.split("/")) {
				if (seg.length >= 28) entropyTargets.push(seg);
			}
			const decodedOverlap = safeDecodeURIComponent(`${parsed.pathname} ${parsed.search}`);
			return {
				domain: parsed.hostname.toLowerCase(),
				urlString: rawUrl,
				paramText,
				bodyText: "",
				entropyCheckTargets: entropyTargets,
				overlapTarget: decodedOverlap,
			};
		} catch {
			return {
				urlString: rawUrl,
				paramText: rawUrl,
				bodyText: "",
				entropyCheckTargets: [rawUrl],
				overlapTarget: rawUrl,
			};
		}
	}

	if (toolName === "web_search") {
		const query = typeof input.query === "string" ? input.query : "";
		let domain: string | undefined;
		if (searchBaseUrl) {
			try {
				domain = new URL(searchBaseUrl).hostname.toLowerCase();
			} catch {
				domain = undefined;
			}
		}
		return {
			domain,
			urlString: searchBaseUrl ?? "",
			paramText: query,
			bodyText: "",
			entropyCheckTargets: query.split(/\s+/),
			overlapTarget: query,
		};
	}

	// mcp_call or other outbound tools
	const serialized = JSON.stringify(input ?? {});
	const server = typeof input.server === "string" ? input.server : undefined;
	const urlMatch = serialized.match(/https?:\/\/([^/\s"']+)/i);
	const domain = urlMatch?.[1]?.toLowerCase() ?? (server ? `mcp:${server}` : undefined);
	return {
		domain,
		urlString: urlMatch?.[0] ?? "",
		paramText: "",
		bodyText: serialized,
		entropyCheckTargets: serialized.split(/[\s"'=,&:?/]+/),
		overlapTarget: serialized,
	};
}

function findHighEntropyOutboundToken(candidates: readonly string[]): { length: number; entropy: number } | undefined {
	const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
	for (const raw of candidates) {
		const token = raw.trim();
		if (token.length < 28) continue;
		if (uuidRegex.test(token)) continue;
		if (/^https?:\/\//i.test(token)) continue;
		const entropy = computeShannonEntropy(token);
		if (entropy >= 4.2) {
			return { length: token.length, entropy };
		}
	}
	return undefined;
}

function safeDecodeURIComponent(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}
