// Deterministic plaintext credential scanner and redactor (PA-SEC-04, MEM-007, SEC-008).
// Prevents API keys, bearer tokens, private keys, and connection passwords from leaking into memory, traces, or deliverables.

export interface SecretMatch {
	kind: string;
	start: number;
	end: number;
	preview: string;
}

export interface SecretScanResult {
	hasSecrets: boolean;
	matches: SecretMatch[];
}

export interface SecretRedactionResult<T> {
	value: T;
	redactedCount: number;
	kinds: string[];
}

export class SecretGuardError extends Error {
	readonly kinds: string[];

	constructor(message: string, kinds: string[]) {
		super(message);
		this.name = "SecretGuardError";
		this.kinds = kinds;
	}
}

interface SecretPatternRule {
	kind: string;
	regex: RegExp;
}

const SECRET_RULES: readonly SecretPatternRule[] = [
	{
		kind: "pem_private_key",
		regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
	},
	{
		kind: "anthropic_api_key",
		regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
	},
	{
		kind: "openai_or_deepseek_api_key",
		regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g,
	},
	{
		kind: "github_token",
		regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
	},
	{
		kind: "aws_access_key",
		regex: /\bAKIA[0-9A-Z]{16}\b/g,
	},
	{
		kind: "google_api_key",
		regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
	},
	{
		kind: "slack_token",
		regex: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
	},
	{
		kind: "bearer_token",
		regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
	},
	{
		kind: "connection_string_password",
		regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|https?):\/\/[^/\s:@]+:[^/\s@]{6,}@[^\s"'`]+/gi,
	},
	{
		kind: "generic_secret_assignment",
		regex: /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|auth[_-]?token|password|passwd|private[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}["']?/gi,
	},
];

/** Deterministically scan text for plaintext API keys, tokens, private keys, and passwords. */
export function scanTextForSecrets(text: string): SecretScanResult {
	if (!text) return { hasSecrets: false, matches: [] };

	const rawMatches: SecretMatch[] = [];
	for (const rule of SECRET_RULES) {
		const re = new RegExp(rule.regex.source, rule.regex.flags);
		for (const match of text.matchAll(re)) {
			const matchedText = match[0];
			const start = match.index ?? 0;
			const end = start + matchedText.length;
			rawMatches.push({
				kind: rule.kind,
				start,
				end,
				preview: maskPreview(matchedText),
			});
		}
	}

	rawMatches.sort((a, b) => a.start - b.start || b.end - a.end);
	const merged: SecretMatch[] = [];
	for (const candidate of rawMatches) {
		const prev = merged[merged.length - 1];
		if (prev && candidate.start < prev.end) {
			continue;
		}
		merged.push(candidate);
	}

	return {
		hasSecrets: merged.length > 0,
		matches: merged,
	};
}

/** Replace all detected plaintext credentials in text with [REDACTED:<kind>] placeholders. */
export function redactSecretsInText(text: string): { text: string; redactedCount: number; kinds: string[] } {
	const scan = scanTextForSecrets(text);
	if (!scan.hasSecrets) {
		return { text, redactedCount: 0, kinds: [] };
	}

	let out = "";
	let cursor = 0;
	const kinds = new Set<string>();
	for (const match of scan.matches) {
		out += text.slice(cursor, match.start);
		out += `[REDACTED:${match.kind}]`;
		kinds.add(match.kind);
		cursor = match.end;
	}
	out += text.slice(cursor);

	return {
		text: out,
		redactedCount: scan.matches.length,
		kinds: [...kinds],
	};
}

/** Recursively redact plaintext credentials in strings, arrays, and plain JSON objects. */
export function redactSecretsInValue<T>(value: T): SecretRedactionResult<T> {
	let redactedCount = 0;
	const kinds = new Set<string>();

	const visit = (node: unknown): unknown => {
		if (typeof node === "string") {
			const res = redactSecretsInText(node);
			redactedCount += res.redactedCount;
			for (const k of res.kinds) kinds.add(k);
			return res.text;
		}
		if (Array.isArray(node)) {
			return node.map((item) => visit(item));
		}
		if (typeof node === "object" && node !== null) {
			const copy: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
				copy[k] = visit(v);
			}
			return copy;
		}
		return node;
	};

	return {
		value: visit(value) as T,
		redactedCount,
		kinds: [...kinds],
	};
}

/** Throw SecretGuardError when text contains any plaintext secret targeting protected memory or deliverable storage. */
export function assertNoPlaintextSecrets(text: string, targetLabel: string): void {
	const scan = scanTextForSecrets(text);
	if (!scan.hasSecrets) return;
	const kinds = [...new Set(scan.matches.map((m) => m.kind))];
	throw new SecretGuardError(
		`敏感凭证守卫拦截：检测到明文凭证（${kinds.join(", ")}），禁止写入 ${targetLabel}。请改用环境变量名引用，切勿写入明文密钥或密码。`,
		kinds,
	);
}

function maskPreview(secret: string): string {
	const single = secret.replace(/\s+/g, " ");
	if (single.length <= 8) return "***";
	return `${single.slice(0, 4)}***${single.slice(-3)}`;
}
