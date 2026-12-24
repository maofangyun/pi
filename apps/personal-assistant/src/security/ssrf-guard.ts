// DNS/IP-level SSRF defense for `fetch_url` with deformed-IP blocking and IP pinning (Section 4.4.4).
// Supports injectable `dnsLookup` so unit tests run 100% offline.

import { lookup as nodeDnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface DnsResolvedAddress {
	address: string;
	family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsResolvedAddress[]>;

export type SsrfValidationResult =
	| { allowed: true; hostname: string; pinnedIp?: string; pinnedFamily?: 4 | 6 }
	| { allowed: false; code: "SECURITY_BLOCKED" | "DOMAIN_BLOCKED"; reason: string };

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
	const results = await nodeDnsLookup(hostname, { all: true, verbatim: true });
	return results.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
};

/** Parse deformed IPv4 representations (decimal int, hex, octal) into dotted-quad or return null. */
export function parseDeformedIpv4(rawHost: string): string | null {
	const host = rawHost.trim().toLowerCase().replace(/\.$/, "");
	if (!host) return null;

	// Single integer IP (e.g. 2130706433) or hex integer (0x7f000001)
	if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
		const num = Number(host);
		if (Number.isInteger(num) && num >= 0 && num <= 0xffffffff) {
			return [(num >>> 24) & 0xff, (num >>> 16) & 0xff, (num >>> 8) & 0xff, num & 0xff].join(".");
		}
		return null;
	}

	// Dotted parts with hex (0x7f.0.0.1) or octal (0177.0.0.1) or abbreviated (127.1)
	const parts = host.split(".");
	if (parts.length < 2 || parts.length > 4) return null;
	const parsedParts: number[] = [];
	for (const p of parts) {
		if (!/^(?:0x[0-9a-f]+|0[0-7]*|\d+)$/i.test(p)) return null;
		const val = p.startsWith("0x")
			? Number.parseInt(p, 16)
			: p.length > 1 && p.startsWith("0")
				? Number.parseInt(p, 8)
				: Number.parseInt(p, 10);
		if (!Number.isFinite(val) || val < 0) return null;
		parsedParts.push(val);
	}

	if (parts.length === 4) {
		if (parsedParts.some((v) => v > 255)) return null;
		return parsedParts.join(".");
	}
	if (parts.length === 2) {
		if (parsedParts[0]! > 255 || parsedParts[1]! > 0xffffff) return null;
		const n = parsedParts[1]!;
		return `${parsedParts[0]}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
	}
	if (parts.length === 3) {
		if (parsedParts[0]! > 255 || parsedParts[1]! > 255 || parsedParts[2]! > 0xffff) return null;
		const n = parsedParts[2]!;
		return `${parsedParts[0]}.${parsedParts[1]}.${(n >>> 8) & 0xff}.${n & 0xff}`;
	}
	return null;
}

/** Check whether an IPv4 dotted-quad belongs to any private, loopback, link-local, CGNAT, or unspecified range. */
export function isBlockedIpv4(ip: string): string | null {
	const octets = ip.split(".").map((x) => Number.parseInt(x, 10));
	if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
		return `非法 IPv4 地址 "${ip}"`;
	}
	const [a, b] = octets as [number, number, number, number];
	if (a === 0) return `未指定地址段 0.0.0.0/8 (${ip})`;
	if (a === 127) return `回环地址段 127.0.0.0/8 (${ip})`;
	if (a === 10) return `私网地址段 10.0.0.0/8 (${ip})`;
	if (a === 172 && b >= 16 && b <= 31) return `私网地址段 172.16.0.0/12 (${ip})`;
	if (a === 192 && b === 168) return `私网地址段 192.168.0.0/16 (${ip})`;
	if (a === 169 && b === 254) return `链路本地/云元数据地址段 169.254.0.0/16 (${ip})`;
	if (a === 100 && b >= 64 && b <= 127) return `CGNAT 地址段 100.64.0.0/10 (${ip})`;
	return null;
}

/** Check whether an IPv6 address is loopback, unspecified, ULA, link-local, or IPv4-mapped blocked IPv4. */
export function isBlockedIpv6(rawIp: string): string | null {
	const ip = rawIp
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	if (ip === "::" || ip === "0:0:0:0:0:0:0:0") return `IPv6 未指定地址 (${ip})`;
	if (ip === "::1" || ip === "0:0:0:0:0:0:0:1") return `IPv6 回环地址 (${ip})`;
	if (/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.test(ip)) {
		const v4 = RegExp.$1;
		return `IPv4 映射 IPv6 地址 (${ip}) -> ${isBlockedIpv4(v4) ?? "禁止直接映射访问"}`;
	}
	if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/i.test(ip)) {
		return `IPv4 映射 IPv6 十六进制地址 (${ip})`;
	}
	if (/^f[cd][0-9a-f]{2}:/i.test(ip)) return `IPv6 唯一本地私网 fc00::/7 (${ip})`;
	if (/^fe[89ab][0-9a-f]:/i.test(ip)) return `IPv6 链路本地 fe80::/10 (${ip})`;
	return null;
}

/** Check any IPv4 or IPv6 literal against SSRF block ranges. */
export function checkIpBlocked(ip: string): string | null {
	const clean = ip.trim().replace(/^\[|\]$/g, "");
	const ver = isIP(clean);
	if (ver === 4) return isBlockedIpv4(clean);
	if (ver === 6) return isBlockedIpv6(clean);
	return null;
}

/**
 * Validate a `fetch_url` target URL against SSRF rules (Section 4.4.4):
 * - Strictly `http:` or `https:` with zero embedded `user:pass@` credentials
 * - Blocks deformed IPs (`2130706433`, `0x7f000001`, `0177.0.0.1`), IPv4-mapped IPv6, `localhost`, `.local`, `.internal`, single-label hosts
 * - Resolves DNS and validates EVERY returned IP, returning `pinnedIp` in direct mode to defeat DNS Rebinding!
 */
export async function validateFetchUrlSsrf(
	url: URL,
	options: { dnsLookup?: DnsLookupFn; usingProxy?: boolean } = {},
): Promise<SsrfValidationResult> {
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return {
			allowed: false,
			code: "SECURITY_BLOCKED",
			reason: `fetch_url 仅允许 http:// 或 https:// 协议，拒绝 "${url.protocol}"。`,
		};
	}
	if (url.username || url.password) {
		return {
			allowed: false,
			code: "SECURITY_BLOCKED",
			reason: "fetch_url 禁止在 URL 中内嵌 user:pass@ 凭据。",
		};
	}

	const rawHost = url.hostname.trim().toLowerCase().replace(/\.$/, "");
	const bareHost = rawHost.replace(/^\[|\]$/g, "");
	if (!bareHost) {
		return { allowed: false, code: "SECURITY_BLOCKED", reason: "目标 URL 缺少合法主机名。" };
	}

	if (
		bareHost === "localhost" ||
		bareHost.endsWith(".localhost") ||
		bareHost.endsWith(".local") ||
		bareHost.endsWith(".internal")
	) {
		return {
			allowed: false,
			code: "SECURITY_BLOCKED",
			reason: `SSRF 防护拦截：禁止访问本地或内网域名 "${bareHost}"。`,
		};
	}

	// Literal IP check
	const literalBlock = checkIpBlocked(bareHost);
	if (literalBlock) {
		return {
			allowed: false,
			code: "SECURITY_BLOCKED",
			reason: `SSRF 防护拦截：${literalBlock}`,
		};
	}

	// Deformed IPv4 check (integer / hex / octal / short form)
	if (isIP(bareHost) === 0) {
		const deformed = parseDeformedIpv4(bareHost);
		if (deformed) {
			const defBlock = isBlockedIpv4(deformed);
			if (defBlock) {
				return {
					allowed: false,
					code: "SECURITY_BLOCKED",
					reason: `SSRF 防护拦截变形 IP "${bareHost}" -> ${defBlock}`,
				};
			}
			return {
				allowed: false,
				code: "SECURITY_BLOCKED",
				reason: `SSRF 防护拦截非常规变形 IP 表示 "${bareHost}"。`,
			};
		}
		if (options.usingProxy && !bareHost.includes(".")) {
			return {
				allowed: false,
				code: "SECURITY_BLOCKED",
				reason: `SSRF 防护（代理模式）拦截单段内网主机名 "${bareHost}"。`,
			};
		}
	}

	// If already an allowed public IP literal, pin directly
	const literalVer = isIP(bareHost);
	if (literalVer === 4 || literalVer === 6) {
		return {
			allowed: true,
			hostname: bareHost,
			pinnedIp: bareHost,
			pinnedFamily: literalVer,
		};
	}

	// Resolve DNS and inspect ALL addresses
	const lookupFn = options.dnsLookup ?? defaultDnsLookup;
	try {
		const addrs = await lookupFn(bareHost);
		if (addrs.length === 0) {
			return {
				allowed: false,
				code: "SECURITY_BLOCKED",
				reason: `SSRF DNS 校验失败：主机 "${bareHost}" 未解析到任何 IP 地址。`,
			};
		}
		for (const entry of addrs) {
			const blocked = checkIpBlocked(entry.address);
			if (blocked) {
				return {
					allowed: false,
					code: "SECURITY_BLOCKED",
					reason: `SSRF DNS 校验拦截：主机 "${bareHost}" 解析命中受阻内网/回环 IP（${blocked}）。`,
				};
			}
		}
		// Direct mode pins first verified IP to defeat DNS Rebinding.
		const first = addrs[0]!;
		return {
			allowed: true,
			hostname: bareHost,
			pinnedIp: options.usingProxy ? undefined : first.address,
			pinnedFamily: options.usingProxy ? undefined : first.family,
		};
	} catch (error) {
		if (options.usingProxy) {
			// Proxy mode may intentionally resolve external hosts only at the proxy side.
			return { allowed: true, hostname: bareHost };
		}
		return {
			allowed: false,
			code: "SECURITY_BLOCKED",
			reason: `SSRF DNS 预解析失败（fail-closed）：${error instanceof Error ? error.message : String(error)}`,
		};
	}
}
