// Host-layer outbound network egress guard (PA-SEC-06, Section 4.4):
// - 64-bit Rabin-Karp rolling hash private fingerprint store (16 CJK / 36 ASCII, step 4, <= 2MB text, <= 16MB index, FIFO)
// - Mandatory `<user_profile>` seeding + branch backfill (`SourceIndex` + M2 cards) on `/resume` & `/tree`
// - Two de-noising exemptions: user direct input <= 300 chars; verbatim discovered URL exempt from length/entropy
// - Anti-encoding smuggling: 2-layer URL decode + Base64/Base64URL/Hex UTF-8 recovery (>=24 chars, >=80% readable)
// - Strict single-level left wildcard domain matching (`*.python.org`), IDN Punycode, `DOMAIN_BLOCKED` on blacklist
// - Branch-scoped `[S]` exact hostname allowance, `/security untaint` & `/security domain list|allow|deny|remove`.

import { isIP } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_EGRESS_POLICY_CONFIG, type EgressPolicyConfig, validateDomainPatternStrict } from "../config.ts";
import type { AssistantRuntime } from "../extension.ts";
import type { BranchTaintTracker } from "../runtime/taint-state.ts";
import { type HitlAuditStore, requestHumanApproval, SECURITY_POLICY_VERSION } from "../tools/hitl.ts";

export type EgressEvaluationResult =
	| { action: "allow"; domain?: string }
	| {
			action: "confirm";
			domain?: string;
			reason: string;
			rule?: string;
			matchSource?: string;
			matchSnippet?: string;
			decodedSample?: string;
			isTaintedDomainConfirm?: boolean;
	  }
	| { action: "block"; code: "DOMAIN_BLOCKED" | "SECURITY_BLOCKED"; domain?: string; reason: string; rule: string };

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
	recentDirectUserText?: string;
	recentUserUntrusted?: boolean;
}

export interface AttachEgressGuardOptions {
	policy?: Partial<EgressPolicyConfig>;
	hitlStore?: HitlAuditStore;
	taintTracker?: BranchTaintTracker;
	getRecentUserInput?: () => { text: string; untrusted: boolean };
	getUserProfileSnapshot?: () => string;
	getActiveRunId?: () => string | undefined;
	onSecurityBreakerTripped?: (runId: string | undefined, reasons: string[]) => void;
	onAuditEvent?: (event: EgressAuditEvent) => void;
}

interface StoredPrivateDoc {
	sourceLabel: string;
	cjkNorm: string;
	asciiNorm: string;
	byteLength: number;
	cjkHashes: bigint[];
	asciiHashes: bigint[];
}

const PRIVATE_READ_TOOLS = new Set(["read", "grep", "search_knowledge", "memory_search", "memory_get"]);
const RK_BASE = 1315423911n;
const RK_MASK = (1n << 64n) - 1n;
const MAX_HASH_ENTRIES_CAP = 200_000;

/** Compute Shannon entropy (bits/char) to detect encoded secret exfiltration. */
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

/** Normalize hostname via standard URL parser (lowercase, strip trailing dot, IDN -> Punycode). */
export function normalizeHostname(raw: string): string {
	const trimmed = raw.trim().toLowerCase().replace(/\.$/, "");
	if (!trimmed) return "";
	try {
		return new URL(`http://${trimmed}`).hostname.toLowerCase().replace(/\.$/, "");
	} catch {
		return trimmed;
	}
}

/**
 * Match hostname against strict pattern:
 * - Exact hostname match (IDN Punycode normalized)
 * - Left single-label wildcard ONLY (`*.python.org` matches `docs.python.org`, NOT `python.org`, NOT `a.b.python.org`)
 * - Pure IP literals NEVER match wildcard or allowlist entries!
 */
export function matchDomainPattern(
	hostname: string,
	pattern: string,
	options: { isAllowlist?: boolean } = {},
): boolean {
	const host = normalizeHostname(hostname);
	const pat = pattern.trim().toLowerCase().replace(/\.$/, "");
	if (!host || !pat) return false;
	const bareHost = host.replace(/^\[|\]$/g, "");
	if (options.isAllowlist && isIP(bareHost) !== 0) {
		return false;
	}
	if (pat.startsWith("*.")) {
		const suffix = pat.slice(2);
		if (!suffix || suffix.includes("*") || !suffix.includes(".")) return false;
		if (!host.endsWith(`.${suffix}`)) return false;
		const leftLabel = host.slice(0, -(suffix.length + 1));
		// Enforce strictly single-level left subdomain (`leftLabel` has NO dot).
		return leftLabel.length > 0 && !leftLabel.includes(".");
	}
	return host === pat;
}

/** Rolling 64-bit Rabin-Karp hash helper for step-4 fixed window substring indexing. */
function computeRollingWindowHashes(text: string, windowSize: number, step = 4): bigint[] {
	const hashes: bigint[] = [];
	if (text.length < windowSize) return hashes;
	let pow = 1n;
	for (let i = 0; i < windowSize - 1; i++) {
		pow = (pow * RK_BASE) & RK_MASK;
	}
	let h = 0n;
	for (let i = 0; i < windowSize; i++) {
		h = (h * RK_BASE + BigInt(text.charCodeAt(i))) & RK_MASK;
	}
	hashes.push(h);
	for (let i = windowSize; i < text.length; i++) {
		const outCode = BigInt(text.charCodeAt(i - windowSize));
		h = (h - ((outCode * pow) & RK_MASK)) & RK_MASK;
		h = (h * RK_BASE + BigInt(text.charCodeAt(i))) & RK_MASK;
		const start = i - windowSize + 1;
		if (start % step === 0) {
			hashes.push(h);
		}
	}
	return hashes;
}

function normalizeCjkOnly(text: string): string {
	return text.replace(/[^\u4e00-\u9fff]/g, "");
}

function normalizeAsciiNonWs(text: string): string {
	return text
		.replace(/\s+/g, "")
		.replace(/[^\x21-\x7e]/g, "")
		.toLowerCase();
}

/** Decode up to 2 layers of URL encoding + readable UTF-8 Base64/Base64URL/Hex substrings (>= 24 chars, >= 80% readable). */
export function expandAntiEncodingCandidates(raw: string): string[] {
	const out: string[] = [raw];
	let cur = raw;
	for (let layer = 0; layer < 2; layer++) {
		try {
			const dec = decodeURIComponent(cur);
			if (dec === cur) break;
			out.push(dec);
			cur = dec;
		} catch {
			break;
		}
	}

	const snapshot = [...out];
	const b64OrHexRegex = /[A-Za-z0-9+/_-]{24,}={0,2}/g;
	for (const text of snapshot) {
		for (const m of text.matchAll(b64OrHexRegex)) {
			const token = m[0];
			// Hex decode attempt
			if (/^[0-9a-fA-F]{24,}$/.test(token) && token.length % 2 === 0) {
				try {
					const decoded = Buffer.from(token, "hex").toString("utf8");
					if (isMostlyReadableUtf8(decoded)) out.push(decoded);
				} catch {
					// Ignore
				}
			}
			// Base64 / Base64URL decode attempt
			try {
				const std = token.replace(/-/g, "+").replace(/_/g, "/");
				const decoded = Buffer.from(std, "base64").toString("utf8");
				if (isMostlyReadableUtf8(decoded)) out.push(decoded);
			} catch {
				// Ignore
			}
		}
	}
	return out;
}

function isMostlyReadableUtf8(text: string): boolean {
	if (text.length < 8) return false;
	let readable = 0;
	for (const ch of text) {
		const code = ch.charCodeAt(0);
		if (
			(code >= 0x20 && code <= 0x7e) ||
			(code >= 0x4e00 && code <= 0x9fff) ||
			(code >= 0x3000 && code <= 0x303f) ||
			code === 0x0a ||
			code === 0x0d ||
			code === 0x09
		) {
			readable += 1;
		}
	}
	return readable / text.length >= 0.8;
}

/** Legacy n-gram helper preserved for callers importing `extractNgramHashes`. */
export function extractNgramHashes(text: string, n = 16): Set<string> {
	const norm = normalizeAsciiNonWs(text) || normalizeCjkOnly(text);
	return new Set(computeRollingWindowHashes(norm, n, 4).map((h) => h.toString(16)));
}

/**
 * Stateful host-side outbound egress guard (Section 4.4):
 * Tracks 2MB rolling private content fingerprints via 64-bit Rabin-Karp hashing + exact substring verification,
 * discovered verbatim URLs, domain allow/deny policy, and per-branch confirmed domains.
 */
export class EgressGuard {
	private readonly policy: EgressPolicyConfig;
	private readonly docs: StoredPrivateDoc[] = [];
	private readonly cjkIndex = new Map<bigint, Array<{ doc: StoredPrivateDoc; pos: number }>>();
	private readonly asciiIndex = new Map<bigint, Array<{ doc: StoredPrivateDoc; pos: number }>>();
	private totalBytes = 0;
	private totalHashEntries = 0;
	private readonly confirmedDomains = new Set<string>();
	private readonly discoveredUrls = new Set<string>();
	private readonly auditEvents: EgressAuditEvent[] = [];
	private readonly onAuditEvent?: (event: EgressAuditEvent) => void;

	constructor(policy: Partial<EgressPolicyConfig> = {}, onAuditEvent?: (event: EgressAuditEvent) => void) {
		const allow = policy.allowedDomains ?? policy.allowDomains ?? DEFAULT_EGRESS_POLICY_CONFIG.allowedDomains;
		const deny = policy.blockedDomains ?? policy.denyDomains ?? DEFAULT_EGRESS_POLICY_CONFIG.blockedDomains;
		this.policy = {
			...DEFAULT_EGRESS_POLICY_CONFIG,
			...policy,
			allowedDomains: [...allow],
			blockedDomains: [...deny],
			allowDomains: [...allow],
			denyDomains: [...deny],
			maxParamLength:
				policy.maxFetchUrlParamChars ?? policy.maxParamLength ?? DEFAULT_EGRESS_POLICY_CONFIG.maxFetchUrlParamChars,
			maxBodyLength:
				policy.maxMcpPayloadBytes ??
				policy.maxBodyBytes ??
				policy.maxBodyLength ??
				DEFAULT_EGRESS_POLICY_CONFIG.maxMcpPayloadBytes,
		};
		this.onAuditEvent = onAuditEvent;
	}

	/** Record verbatim URLs discovered via `web_search` or `fetch_url` links (exempt from length/entropy checks). */
	recordDiscoveredUrl(url: string): void {
		const trimmed = url.trim();
		if (trimmed) this.discoveredUrls.add(trimmed);
	}

	/** Record private content into the 2MB FIFO Rabin-Karp rolling fingerprint index. */
	recordPrivateContent(content: string, sourceLabel = "session_private"): number {
		if (!content || content.trim().length < this.policy.minPrivateChineseChars) return 0;
		const byteLength = Buffer.byteLength(content, "utf8");
		const cjkNorm = normalizeCjkOnly(content);
		const asciiNorm = normalizeAsciiNonWs(content);
		// Use step=1 for docs <= 256KB so exact 16-CJK / 36-ASCII leaks at any offset never miss;
		// larger docs use step=4 within the <= 2MB / <= 200k-entry memory cap.
		const step = byteLength > 256_000 ? 4 : 1;
		const cjkHashes = computeRollingWindowHashes(cjkNorm, this.policy.minPrivateChineseChars, step);
		const asciiHashes = computeRollingWindowHashes(asciiNorm, this.policy.minPrivateAsciiChars, step);
		if (cjkHashes.length === 0 && asciiHashes.length === 0) return 0;

		const doc: StoredPrivateDoc = { sourceLabel, cjkNorm, asciiNorm, byteLength, cjkHashes, asciiHashes };
		this.docs.push(doc);
		this.totalBytes += byteLength;

		for (let i = 0; i < cjkHashes.length; i++) {
			const h = cjkHashes[i]!;
			const list = this.cjkIndex.get(h) ?? [];
			list.push({ doc, pos: i * step });
			this.cjkIndex.set(h, list);
			this.totalHashEntries += 1;
		}
		for (let i = 0; i < asciiHashes.length; i++) {
			const h = asciiHashes[i]!;
			const list = this.asciiIndex.get(h) ?? [];
			list.push({ doc, pos: i * step });
			this.asciiIndex.set(h, list);
			this.totalHashEntries += 1;
		}

		// FIFO eviction keeping <= 2MB raw text and <= 16MB hash index cap
		while (
			this.docs.length > 1 &&
			(this.totalBytes > this.policy.maxScrollIndexBytes || this.totalHashEntries > MAX_HASH_ENTRIES_CAP)
		) {
			const oldest = this.docs.shift()!;
			this.totalBytes -= oldest.byteLength;
			this.removeDocFromIndex(this.cjkIndex, oldest, oldest.cjkHashes);
			this.removeDocFromIndex(this.asciiIndex, oldest, oldest.asciiHashes);
		}
		return cjkHashes.length + asciiHashes.length;
	}

	/** Reset and re-seed private fingerprints (called on `/resume` & `/tree` branch switch). */
	backfillFromSources(sources: ReadonlyArray<{ label: string; content: string }>): void {
		this.docs.length = 0;
		this.cjkIndex.clear();
		this.asciiIndex.clear();
		this.totalBytes = 0;
		this.totalHashEntries = 0;
		for (const src of sources) {
			this.recordPrivateContent(src.content, src.label);
		}
	}

	markDomainConfirmed(domain: string): void {
		const norm = normalizeHostname(domain);
		if (norm) this.confirmedDomains.add(norm);
	}

	allowDomain(pattern: string): void {
		const valid = validateDomainPatternStrict(pattern, { isAllowlist: true });
		if (!this.policy.allowedDomains.includes(valid)) {
			this.policy.allowedDomains.push(valid);
			this.policy.allowDomains = this.policy.allowedDomains;
		}
	}

	denyDomain(pattern: string): void {
		const valid = validateDomainPatternStrict(pattern, { isAllowlist: false });
		if (!this.policy.blockedDomains.includes(valid)) {
			this.policy.blockedDomains.push(valid);
			this.policy.denyDomains = this.policy.blockedDomains;
		}
	}

	removeDomainRule(pattern: string): boolean {
		const norm = pattern.trim().toLowerCase().replace(/\.$/, "");
		const before = this.policy.allowedDomains.length + this.policy.blockedDomains.length;
		this.policy.allowedDomains = this.policy.allowedDomains.filter((d) => d !== norm);
		this.policy.blockedDomains = this.policy.blockedDomains.filter((d) => d !== norm);
		this.policy.allowDomains = this.policy.allowedDomains;
		this.policy.denyDomains = this.policy.blockedDomains;
		return this.policy.allowedDomains.length + this.policy.blockedDomains.length < before;
	}

	getPolicySnapshot(): { allowlist: string[]; denylist: string[] } {
		return {
			allowlist: [...this.policy.allowedDomains],
			denylist: [...this.policy.blockedDomains],
		};
	}

	getAuditEvents(): readonly EgressAuditEvent[] {
		return this.auditEvents;
	}

	/** Check domain allow/deny rules alone (used per-hop by `fetch_url`, `host_git` remotes, HTTP MCP endpoints). */
	evaluateDomainOnly(
		hostname: string,
		tainted: boolean,
		branchAllowedCheck?: (host: string) => boolean,
	): EgressEvaluationResult {
		const norm = normalizeHostname(hostname);
		if (norm && this.policy.blockedDomains.some((pat) => matchDomainPattern(norm, pat))) {
			return {
				action: "block",
				code: "DOMAIN_BLOCKED",
				domain: norm,
				rule: "deny_domain",
				reason: `DOMAIN_BLOCKED：目标域名 "${norm}" 命中 network.domainDenylist 黑名单，直接硬阻断。`,
			};
		}
		if (tainted && norm) {
			const isAllowlisted = this.policy.allowedDomains.some((pat) =>
				matchDomainPattern(norm, pat, { isAllowlist: true }),
			);
			const isConfirmed = this.confirmedDomains.has(norm) || Boolean(branchAllowedCheck?.(norm));
			if (!isAllowlisted && !isConfirmed) {
				return {
					action: "confirm",
					domain: norm,
					isTaintedDomainConfirm: true,
					rule: "tainted_unlisted_domain",
					reason: `当前分支处于 tainted=true，访问非白名单精确域名 "${norm}" 需人工确认。`,
				};
			}
		}
		return { action: "allow", domain: norm || undefined };
	}

	/** Full Section 4.4 outbound parameter check for `fetch_url`, `web_search`, and ALL `mcp__*` tools. */
	evaluate(req: EgressEvaluationInput, branchAllowedCheck?: (host: string) => boolean): EgressEvaluationResult {
		const isEgressTool =
			req.toolName === "fetch_url" || req.toolName === "web_search" || req.toolName.startsWith("mcp__");
		if (!isEgressTool) {
			return { action: "allow" };
		}

		const extracted = extractOutboundDetails(req.toolName, req.input, req.searchBaseUrl);
		const domain = extracted.domain;

		// 1. Domain blacklist (absolute priority -> DOMAIN_BLOCKED hard block, no popup)
		if (domain && this.policy.blockedDomains.some((pat) => matchDomainPattern(domain, pat))) {
			return this.recordAndReturn(req, {
				action: "block",
				code: "DOMAIN_BLOCKED",
				domain,
				rule: "deny_domain",
				reason: `DOMAIN_BLOCKED (PA-SEC-06)：目标域名 "${domain}" 命中黑名单，直接硬阻断。`,
			});
		}

		// 2. Credential prefix guard (defense in depth)
		const combinedOutbound = [extracted.urlString, extracted.paramText, extracted.bodyText]
			.filter(Boolean)
			.join("\n");
		if (/\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{24,}|AKIA[0-9A-Z]{16})\b/.test(combinedOutbound)) {
			return this.recordAndReturn(req, {
				action: "block",
				code: "SECURITY_BLOCKED",
				domain,
				rule: "secret_exfiltration",
				reason: "SECURITY_BLOCKED (PA-SEC-06)：出站参数检测到疑似 API Key/Token 凭据特征，已硬阻断。",
			});
		}

		const isVerbatimDiscoveredUrl =
			req.toolName === "fetch_url" && extracted.urlString.length > 0 && this.discoveredUrls.has(extracted.urlString);

		// 3. 3D length caps (exempt verbatim discovered URL for fetch_url)
		if (!isVerbatimDiscoveredUrl) {
			if (req.toolName === "web_search" && extracted.paramText.length > this.policy.maxWebSearchQueryChars) {
				return this.recordAndReturn(req, {
					action: "confirm",
					domain,
					rule: "web_search_query_length",
					reason: `web_search query 长度 ${extracted.paramText.length} 超过上限 ${this.policy.maxWebSearchQueryChars}，请人工核对。`,
				});
			}
			if (req.toolName === "fetch_url") {
				if (extracted.urlString.length > this.policy.maxUrlLength) {
					return this.recordAndReturn(req, {
						action: "confirm",
						domain,
						rule: "fetch_url_length",
						reason: `fetch_url 完整 URL 长度 ${extracted.urlString.length} 超过上限 ${this.policy.maxUrlLength}，请人工核对。`,
					});
				}
				if (extracted.maxSingleParamLength > this.policy.maxFetchUrlParamChars) {
					return this.recordAndReturn(req, {
						action: "confirm",
						domain,
						rule: "fetch_url_param_length",
						reason: `fetch_url 单参数长度 ${extracted.maxSingleParamLength} 超过上限 ${this.policy.maxFetchUrlParamChars}，请人工核对。`,
					});
				}
			}
			if (
				req.toolName.startsWith("mcp__") &&
				Buffer.byteLength(extracted.bodyText, "utf8") > this.policy.maxMcpPayloadBytes
			) {
				return this.recordAndReturn(req, {
					action: "confirm",
					domain,
					rule: "mcp_payload_length",
					reason: `MCP 工具参数体积超过上限 ${this.policy.maxMcpPayloadBytes} 字节，请人工核对。`,
				});
			}

			// 4. High-entropy string check (>= 32 chars, Shannon >= 4.5, skipping UUID/40-char Git SHA/URL)
			const suspicious = findHighEntropyOutboundToken(
				extracted.entropyCheckTargets,
				this.policy.minHighEntropyLength,
				this.policy.minHighEntropyScore,
			);
			if (suspicious) {
				return this.recordAndReturn(req, {
					action: "confirm",
					domain,
					rule: "high_entropy_token",
					decodedSample: suspicious.token.slice(0, 80),
					reason: `出站参数含异常高熵串（长度=${suspicious.length}，熵=${suspicious.entropy.toFixed(2)}），疑似编码数据外带。`,
				});
			}
		}

		// 5. Anti-encoding smuggling decode + private rolling-hash overlap check
		// Exemption ①: non-untrusted user direct input <= 300 chars exempt from private overlap
		const directShortUserNorm =
			!req.recentUserUntrusted && req.recentDirectUserText && req.recentDirectUserText.length <= 300
				? req.recentDirectUserText
				: undefined;

		if (this.docs.length > 0 && extracted.overlapTarget.length > 0) {
			const decodedVariants = expandAntiEncodingCandidates(extracted.overlapTarget);
			for (const variant of decodedVariants) {
				const hit = this.findPrivateOverlap(variant, directShortUserNorm);
				if (hit) {
					return this.recordAndReturn(req, {
						action: "confirm",
						domain,
						rule: "private_content_overlap",
						matchSource: hit.sourceLabel,
						matchSnippet: hit.snippet,
						decodedSample: variant.slice(0, 120),
						reason: `出站参数与已读私有文件 [${hit.sourceLabel}] 存在连续重合片段（"${hit.snippet}"），疑似数据外传，需人工核对。`,
					});
				}
			}
		}

		// 6. Tainted domain allowlist / exact branch-hostname check
		const domRes = this.evaluateDomainOnly(domain ?? "", req.tainted, branchAllowedCheck);
		if (domRes.action !== "allow") {
			return this.recordAndReturn(req, domRes);
		}

		return this.recordAndReturn(req, { action: "allow", domain });
	}

	private findPrivateOverlap(
		candidateRaw: string,
		directShortUserText: string | undefined,
	): { sourceLabel: string; snippet: string } | null {
		const candCjk = normalizeCjkOnly(candidateRaw);
		const cjkWin = this.policy.minPrivateChineseChars;
		const exemptCjk = directShortUserText ? normalizeCjkOnly(directShortUserText) : "";
		if (candCjk.length >= cjkWin) {
			const cjkHashes = computeRollingWindowHashes(candCjk, cjkWin, 1);
			for (let i = 0; i < cjkHashes.length; i++) {
				const snippet = candCjk.slice(i, i + cjkWin);
				if (exemptCjk?.includes(snippet)) continue;
				const entries = this.cjkIndex.get(cjkHashes[i]!);
				if (!entries) continue;
				for (const ent of entries) {
					if (ent.doc.cjkNorm.includes(snippet)) {
						return { sourceLabel: ent.doc.sourceLabel, snippet };
					}
				}
			}
		}

		const candAscii = normalizeAsciiNonWs(candidateRaw);
		const ascWin = this.policy.minPrivateAsciiChars;
		const exemptAscii = directShortUserText ? normalizeAsciiNonWs(directShortUserText) : "";
		if (candAscii.length >= ascWin) {
			const ascHashes = computeRollingWindowHashes(candAscii, ascWin, 1);
			for (let i = 0; i < ascHashes.length; i++) {
				const snippet = candAscii.slice(i, i + ascWin);
				if (exemptAscii?.includes(snippet)) continue;
				const entries = this.asciiIndex.get(ascHashes[i]!);
				if (!entries) continue;
				for (const ent of entries) {
					if (ent.doc.asciiNorm.includes(snippet)) {
						return { sourceLabel: ent.doc.sourceLabel, snippet };
					}
				}
			}
		}

		return null;
	}

	private removeDocFromIndex(
		index: Map<bigint, Array<{ doc: StoredPrivateDoc; pos: number }>>,
		doc: StoredPrivateDoc,
		hashes: bigint[],
	): void {
		for (const h of hashes) {
			const list = index.get(h);
			if (!list) continue;
			const filtered = list.filter((e) => e.doc !== doc);
			this.totalHashEntries -= list.length - filtered.length;
			if (filtered.length === 0) index.delete(h);
			else index.set(h, filtered);
		}
	}

	private recordAndReturn(req: EgressEvaluationInput, result: EgressEvaluationResult): EgressEvaluationResult {
		const event: EgressAuditEvent = {
			timestamp: new Date().toISOString(),
			runId: req.runId,
			tool: req.toolName,
			domain: result.domain,
			action: result.action,
			rule: result.action === "allow" ? undefined : result.rule,
			reason: result.action === "allow" ? undefined : result.reason,
		};
		this.auditEvents.push(event);
		this.onAuditEvent?.(event);
		return result;
	}
}

/**
 * Attach host-side egress guard, private fingerprint seeding/backfill, and `/security` commands
 * (`/security untaint`, `/security domain list|allow|deny|remove`).
 */
export function attachEgressGuard(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	options: AttachEgressGuardOptions = {},
): EgressGuard {
	const guard = new EgressGuard(
		options.policy ?? {
			...runtime.config.egress,
			allowedDomains: runtime.config.network.domainAllowlist,
			blockedDomains: runtime.config.network.domainDenylist,
		},
		options.onAuditEvent,
	);
	const hitlStore = options.hitlStore ?? runtime.hitlStore;

	const seedProfileFingerprint = () => {
		const profileText = options.getUserProfileSnapshot?.();
		if (profileText) {
			guard.recordPrivateContent(profileText, "<user_profile>");
		}
	};

	pi.on("session_start", () => {
		seedProfileFingerprint();
	});

	pi.on("session_tree", () => {
		seedProfileFingerprint();
	});

	pi.on("tool_result", (event) => {
		if (!PRIVATE_READ_TOOLS.has(event.toolName) || event.isError) return;
		const text = event.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text)
			.join("\n");
		const srcLabel = typeof event.input.path === "string" ? event.input.path : event.toolName;
		if (text.trim().length > 0) {
			guard.recordPrivateContent(text, srcLabel);
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		const isEgress =
			event.toolName === "fetch_url" || event.toolName === "web_search" || event.toolName.startsWith("mcp__");
		if (!isEgress) return undefined;

		const runId = options.getActiveRunId?.() ?? runtime.taskRunManager?.getActiveRun()?.runId;
		const tainted = options.taintTracker
			? options.taintTracker.isTainted()
			: Boolean(runtime.taskRunManager?.getActiveRun()?.tainted);
		const recentUser = options.getRecentUserInput?.();

		const evalResult = guard.evaluate(
			{
				toolName: event.toolName,
				input: event.input as Record<string, unknown>,
				tainted,
				runId,
				searchBaseUrl: runtime.config.models.search?.baseUrl ?? runtime.config.search?.baseUrl,
				recentDirectUserText: recentUser?.text,
				recentUserUntrusted: recentUser?.untrusted,
			},
			(host) => Boolean(options.taintTracker?.isDomainAllowedForBranch(host)),
		);

		if (evalResult.action === "block") {
			return { block: true, reason: evalResult.reason };
		}

		if (evalResult.action === "confirm") {
			if (!hitlStore || !ctx.hasUI) {
				return {
					block: true,
					reason: `SECURITY_BLOCKED：${evalResult.reason}（非交互模式默认 fail-closed 拦截）`,
				};
			}
			const detailParts = [evalResult.reason];
			if (evalResult.matchSource) detailParts.push(`命中私有来源：${evalResult.matchSource}`);
			if (evalResult.matchSnippet) detailParts.push(`重合片段：${evalResult.matchSnippet}`);
			if (evalResult.decodedSample) detailParts.push(`待审参数/解码：${evalResult.decodedSample}`);

			const decision = await requestHumanApproval(hitlStore, ctx, {
				sessionId: ctx.sessionManager.getSessionId(),
				runId,
				toolCallId: event.toolCallId,
				policyVersion: SECURITY_POLICY_VERSION,
				tool: event.toolName,
				args: event.input as Record<string, unknown>,
				targetScope: "host_network",
				cwd: ctx.cwd,
				triggerSource: `egress:${evalResult.rule ?? "confirm"}`,
				kind: "security_confirm",
				actionSummary: detailParts.join("\n"),
				riskLevel: "high",
				allowBranchDomainHostname: evalResult.isTaintedDomainConfirm ? evalResult.domain : undefined,
			});

			if (!decision.approved) {
				return {
					block: true,
					reason: `USER_REJECTED：出站确认未获批准（${decision.reason ?? "用户拒绝"}）`,
				};
			}
			if (decision.outcome === "allow_branch_domain" && evalResult.domain) {
				options.taintTracker?.allowDomainForBranch(pi, evalResult.domain);
				guard.markDomainConfirmed(evalResult.domain);
			}
		}

		return undefined;
	});

	pi.registerCommand("security", {
		description:
			"外联安全与污点管理：/security untaint | /security domain [list | allow <pat> | deny <pat> | remove <pat>]",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "").toLowerCase();

			if (sub === "untaint") {
				if (!options.taintTracker) {
					notifyOrLog(ctx, "当前会话未挂载 BranchTaintTracker。", "warning");
					return;
				}
				if (!options.taintTracker.isTainted()) {
					notifyOrLog(ctx, "当前分支处于干净态（tainted=false），无需清除。", "info");
					return;
				}
				if (ctx.hasUI) {
					const pick = await ctx.ui.select(
						`⚠️ 确认清除当前活跃分支的 tainted 标记吗？\n历史污染源：${options.taintTracker.getSources().join(", ")}`,
						["取消（保持安全保护）", "确认人工清除 tainted 状态"],
					);
					if (pick !== "确认人工清除 tainted 状态") return;
				}
				options.taintTracker.clearTaintedByUser(pi, "user_explicit_untaint");
				hitlStore?.record({
					sessionId: ctx.sessionManager.getSessionId(),
					runId: options.getActiveRunId?.() ?? "run-untracked",
					policyVersion: SECURITY_POLICY_VERSION,
					tool: "security_untaint",
					targetScope: "host_system",
					triggerSource: "slash_security_untaint",
					kind: "security_confirm",
					actionSummary: "用户显式执行 /security untaint 清除活跃分支 tainted 标记",
					approved: true,
					decision: "approved",
				});
				notifyOrLog(ctx, "已清除当前活跃分支 tainted 状态并写入审批审计。", "info");
				return;
			}

			if (sub === "domain") {
				const action = (parts[1] ?? "list").toLowerCase();
				const pat = parts[2]?.trim();
				if (action === "list") {
					const snap = guard.getPolicySnapshot();
					const branchAllowed = options.taintTracker?.getBranchAllowedDomains() ?? [];
					notifyOrLog(
						ctx,
						[
							`全局域名白名单 (${snap.allowlist.length}): ${snap.allowlist.join(", ") || "(空 — 非 tainted 零打扰)"}`,
							`域名黑名单 (${snap.denylist.length}): ${snap.denylist.join(", ") || "(空)"}`,
							`当前分支临时放行精确域名 (${branchAllowed.length}): ${branchAllowed.join(", ") || "(空)"}`,
						].join("\n"),
						"info",
					);
					return;
				}
				if (!pat) {
					notifyOrLog(ctx, `用法：/security domain ${action} <pattern>`, "warning");
					return;
				}
				try {
					if (action === "allow") {
						guard.allowDomain(pat);
						notifyOrLog(ctx, `已添加全局域名白名单：${pat}（即时生效）`, "info");
					} else if (action === "deny") {
						guard.denyDomain(pat);
						notifyOrLog(ctx, `已添加域名黑名单：${pat}（即时生效，绝对优先）`, "info");
					} else if (action === "remove") {
						const removed = guard.removeDomainRule(pat);
						notifyOrLog(ctx, removed ? `已移除域名规则：${pat}` : `未找到域名规则：${pat}`, "info");
					} else {
						notifyOrLog(ctx, "未知子命令。可用：list | allow | deny | remove", "warning");
					}
				} catch (err) {
					notifyOrLog(ctx, err instanceof Error ? err.message : String(err), "warning");
				}
				return;
			}

			notifyOrLog(
				ctx,
				"用法：/security untaint | /security domain [list | allow <pat> | deny <pat> | remove <pat>]",
				"warning",
			);
		},
	});

	return guard;
}

interface OutboundExtracted {
	domain?: string;
	urlString: string;
	paramText: string;
	maxSingleParamLength: number;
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
			let maxSingleParamLength = 0;
			const entropyTargets: string[] = [];
			for (const [, val] of parsed.searchParams.entries()) {
				maxSingleParamLength = Math.max(maxSingleParamLength, val.length);
				entropyTargets.push(val);
			}
			for (const seg of parsed.pathname.split("/")) {
				if (seg.length >= 32) entropyTargets.push(seg);
			}
			return {
				domain: normalizeHostname(parsed.hostname),
				urlString: rawUrl,
				paramText,
				maxSingleParamLength,
				bodyText: "",
				entropyCheckTargets: entropyTargets,
				overlapTarget: `${parsed.pathname} ${parsed.search}`,
			};
		} catch {
			return {
				urlString: rawUrl,
				paramText: rawUrl,
				maxSingleParamLength: rawUrl.length,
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
				domain = normalizeHostname(new URL(searchBaseUrl).hostname);
			} catch {
				domain = undefined;
			}
		}
		return {
			domain,
			urlString: searchBaseUrl ?? "",
			paramText: query,
			maxSingleParamLength: query.length,
			bodyText: "",
			entropyCheckTargets: query.split(/\s+/),
			overlapTarget: query,
		};
	}

	// mcp__* tools
	const serialized = JSON.stringify(input ?? {});
	const urlMatch = serialized.match(/https?:\/\/([^/\s"']+)/i);
	const domain = urlMatch?.[1] ? normalizeHostname(urlMatch[1]) : undefined;
	return {
		domain,
		urlString: urlMatch?.[0] ?? "",
		paramText: "",
		maxSingleParamLength: 0,
		bodyText: serialized,
		entropyCheckTargets: serialized.split(/[\s"'=,&:?/]+/),
		overlapTarget: serialized,
	};
}

function findHighEntropyOutboundToken(
	candidates: readonly string[],
	minLen: number,
	minEntropy: number,
): { token: string; length: number; entropy: number } | undefined {
	const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
	const gitShaRegex = /^[0-9a-f]{40}$/i;
	for (const raw of candidates) {
		const token = raw.trim();
		if (token.length < minLen) continue;
		if (uuidRegex.test(token) || gitShaRegex.test(token)) continue;
		if (/^https?:\/\//i.test(token)) continue;
		const entropy = computeShannonEntropy(token);
		if (entropy >= minEntropy) {
			return { token, length: token.length, entropy };
		}
	}
	return undefined;
}

function notifyOrLog(
	ctx: { hasUI: boolean; ui: { notify(message: string, type?: "info" | "warning" | "error"): void } },
	message: string,
	type: "info" | "warning" | "error",
): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, type);
	} else {
		console.log(message);
	}
}
