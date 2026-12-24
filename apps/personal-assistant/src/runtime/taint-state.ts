// Branch-sticky taint state and branch-scoped confirmed outbound domains (Sections 4.4.1 & 4.4.3).
// Strictly decoupled from single-turn `hasExternalSource` (M1 cross-turn confirmation).

import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

export const TAINT_STATE_CUSTOM_TYPE = "taint_state";
export const EGRESS_DOMAIN_ALLOW_CUSTOM_TYPE = "egress_domain_allow";

export interface TaintStateEntryData {
	action: "taint" | "untaint";
	source?: string;
	reason?: string;
	actor?: "system" | "user";
	timestamp: string;
}

export interface EgressDomainAllowEntryData {
	action: "allow_branch";
	hostname: string;
	timestamp: string;
}

export interface TaintSnapshot {
	tainted: boolean;
	sources: string[];
	lastUpdatedAt?: string;
}

/**
 * Active-branch taint & branch-scoped domain allowlist state tracker:
 * - Persists via `pi.appendEntry("taint_state", ...)` and `pi.appendEntry("egress_domain_allow", ...)`
 * - Replays from `ctx.sessionManager.getBranch()` on `session_start` & `session_tree`
 * - Switching back to a branch node before taint automatically restores clean state!
 */
export class BranchTaintTracker {
	private tainted = false;
	private sources: string[] = [];
	private lastUpdatedAt: string | undefined;
	private readonly branchAllowedDomains = new Set<string>();

	/** Replay `taint_state` and `egress_domain_allow` custom entries along the active branch. */
	replayFromBranch(branchEntries: readonly SessionEntry[]): TaintSnapshot {
		let tainted = false;
		const sources: string[] = [];
		let lastUpdatedAt: string | undefined;
		this.branchAllowedDomains.clear();

		for (const entry of branchEntries) {
			if (entry.type !== "custom") continue;
			if (entry.customType === TAINT_STATE_CUSTOM_TYPE) {
				const data = entry.data as Partial<TaintStateEntryData> | undefined;
				if (!data) continue;
				if (data.action === "untaint" && data.actor === "user") {
					tainted = false;
					sources.length = 0;
					lastUpdatedAt = data.timestamp;
				} else if (data.action === "taint") {
					tainted = true;
					if (typeof data.source === "string" && data.source && !sources.includes(data.source)) {
						sources.push(data.source);
					}
					lastUpdatedAt = data.timestamp;
				}
			} else if (entry.customType === EGRESS_DOMAIN_ALLOW_CUSTOM_TYPE) {
				const data = entry.data as Partial<EgressDomainAllowEntryData> | undefined;
				if (data?.action === "allow_branch" && typeof data.hostname === "string" && data.hostname.trim()) {
					this.branchAllowedDomains.add(data.hostname.trim().toLowerCase().replace(/\.$/, ""));
				}
			}
		}

		this.tainted = tainted;
		this.sources = sources;
		this.lastUpdatedAt = lastUpdatedAt;
		return this.getSnapshot();
	}

	isTainted(): boolean {
		return this.tainted;
	}

	getSources(): string[] {
		return [...this.sources];
	}

	getSnapshot(): TaintSnapshot {
		return {
			tainted: this.tainted,
			sources: [...this.sources],
			lastUpdatedAt: this.lastUpdatedAt,
		};
	}

	/** Mark the active branch tainted and append a `taint_state` entry onto session JSONL. */
	markTainted(pi: Pick<ExtensionAPI, "appendEntry"> | undefined, source: string, reason?: string): TaintSnapshot {
		const timestamp = new Date().toISOString();
		this.tainted = true;
		if (source && !this.sources.includes(source)) {
			this.sources.push(source);
		}
		this.lastUpdatedAt = timestamp;
		const payload: TaintStateEntryData = {
			action: "taint",
			source,
			reason,
			actor: "system",
			timestamp,
		};
		pi?.appendEntry(TAINT_STATE_CUSTOM_TYPE, payload);
		return this.getSnapshot();
	}

	/** Clear taint state ONLY after explicit user `/security untaint` confirmation. */
	clearTaintedByUser(pi: Pick<ExtensionAPI, "appendEntry"> | undefined, reason: string): TaintSnapshot {
		const timestamp = new Date().toISOString();
		this.tainted = false;
		this.sources = [];
		this.lastUpdatedAt = timestamp;
		const payload: TaintStateEntryData = {
			action: "untaint",
			reason,
			actor: "user",
			timestamp,
		};
		pi?.appendEntry(TAINT_STATE_CUSTOM_TYPE, payload);
		return this.getSnapshot();
	}

	/** Allow an exact hostname for the active branch (`[S]` choice in Layer 3 tainted egress dialog). */
	allowDomainForBranch(pi: Pick<ExtensionAPI, "appendEntry"> | undefined, hostname: string): void {
		const norm = hostname.trim().toLowerCase().replace(/\.$/, "");
		if (!norm) return;
		this.branchAllowedDomains.add(norm);
		const payload: EgressDomainAllowEntryData = {
			action: "allow_branch",
			hostname: norm,
			timestamp: new Date().toISOString(),
		};
		pi?.appendEntry(EGRESS_DOMAIN_ALLOW_CUSTOM_TYPE, payload);
	}

	isDomainAllowedForBranch(hostname: string): boolean {
		const norm = hostname.trim().toLowerCase().replace(/\.$/, "");
		return this.branchAllowedDomains.has(norm);
	}

	getBranchAllowedDomains(): string[] {
		return [...this.branchAllowedDomains];
	}

	reset(): void {
		this.tainted = false;
		this.sources = [];
		this.lastUpdatedAt = undefined;
		this.branchAllowedDomains.clear();
	}
}
