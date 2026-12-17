// Monotonic ULID generator for collision-free cross-instance identifiers.

import { randomBytes } from "node:crypto";

const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_BODY_REGEX = /^[0-9A-HJKMNP-TV-Z]{26}$/;

let lastTimeMs = -1;
let lastRandomBytes = new Uint8Array(10);

function encodeTime48(timeMs: number): string {
	let rem = Math.max(0, Math.floor(timeMs));
	const chars = new Array<string>(10);
	for (let i = 9; i >= 0; i--) {
		const mod = rem % 32;
		chars[i] = CROCKFORD_BASE32[mod] ?? "0";
		rem = Math.floor(rem / 32);
	}
	return chars.join("");
}

function encodeRandom80(bytes: Uint8Array): string {
	// 10 bytes = 80 bits = 16 Base32 characters (5 bits each)
	const chars = new Array<string>(16);
	let bitBuffer = 0;
	let bitCount = 0;
	let outIdx = 0;
	for (let i = 0; i < 10; i++) {
		bitBuffer = (bitBuffer << 8) | (bytes[i] ?? 0);
		bitCount += 8;
		while (bitCount >= 5) {
			bitCount -= 5;
			const val = (bitBuffer >>> bitCount) & 0x1f;
			chars[outIdx++] = CROCKFORD_BASE32[val] ?? "0";
		}
	}
	return chars.join("");
}

function incrementRandom80(bytes: Uint8Array): boolean {
	for (let i = 9; i >= 0; i--) {
		const next = (bytes[i] ?? 0) + 1;
		if (next <= 0xff) {
			bytes[i] = next;
			return true;
		}
		bytes[i] = 0;
	}
	return false;
}

/** Generate a 26-char monotonic Crockford-Base32 ULID, optionally prefixed (e.g. "run-01J..."). */
export function generateUlid(prefix?: string, nowMs: number = Date.now()): string {
	let ts = Math.floor(nowMs);
	let rand: Uint8Array<ArrayBuffer>;
	if (ts === lastTimeMs) {
		const next = new Uint8Array(lastRandomBytes);
		if (incrementRandom80(next)) {
			rand = next;
		} else {
			ts += 1;
			rand = Uint8Array.from(randomBytes(10));
		}
	} else {
		rand = Uint8Array.from(randomBytes(10));
	}
	lastTimeMs = ts;
	lastRandomBytes = rand;
	const body = `${encodeTime48(ts)}${encodeRandom80(rand)}`;
	return prefix ? `${prefix}-${body}` : body;
}

/** Check whether an ID is a valid raw or prefixed ULID (e.g. "sup-01JFQ8A0..."). */
export function isValidUlid(id: string, expectedPrefix?: string): boolean {
	const trimmed = id.trim();
	if (expectedPrefix) {
		const prefixWithDash = `${expectedPrefix}-`;
		if (!trimmed.startsWith(prefixWithDash)) return false;
		return ULID_BODY_REGEX.test(trimmed.slice(prefixWithDash.length));
	}
	const dashIdx = trimmed.indexOf("-");
	const body = dashIdx >= 0 ? trimmed.slice(dashIdx + 1) : trimmed;
	return ULID_BODY_REGEX.test(body);
}
