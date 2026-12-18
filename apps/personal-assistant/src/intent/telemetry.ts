// Telemetry counters, latency percentiles, and implicit Bad Case collector (linked with `/memory undo`) for [1B] intent-router.

import { join } from "node:path";
import { appendJsonlWithProperLockSync } from "../runtime/writer-lock.ts";
import type { IntentEnvelope } from "./schema.ts";

export interface IntentStatsSnapshot {
	totalTurns: number;
	llmEvaluatedCount: number;
	fastPathCount: number;
	warmingFallbackCount: number;
	degradedFallbackCount: number;
	profileSignalTrueCount: number;
	untrustedInputTrueCount: number;
	badCaseCount: number;
	p50LatencyMs: number;
	p95LatencyMs: number;
}

export interface IntentBadCaseRecord {
	ts: string;
	reason: "memory_undo_implicit_correction" | "manual_report";
	mutationId?: string;
	sessionId: string;
	envelope?: IntentEnvelope;
	note?: string;
}

/** In-memory telemetry & implicit correction Bad Case logger for `intent-router`. */
export class IntentTelemetry {
	private readonly history: IntentEnvelope[] = [];
	private readonly latencies: number[] = [];
	private totalTurns = 0;
	private llmEvaluatedCount = 0;
	private fastPathCount = 0;
	private warmingFallbackCount = 0;
	private degradedFallbackCount = 0;
	private profileSignalTrueCount = 0;
	private untrustedInputTrueCount = 0;
	private badCaseCount = 0;
	private readonly tracesDir?: string;

	constructor(tracesDir?: string) {
		this.tracesDir = tracesDir;
	}

	recordEnvelope(envelope: IntentEnvelope): void {
		this.totalTurns += 1;
		switch (envelope.routeMode) {
			case "llm_evaluated":
				this.llmEvaluatedCount += 1;
				this.latencies.push(envelope.latencyMs);
				if (this.latencies.length > 500) this.latencies.shift();
				break;
			case "fast_path":
				this.fastPathCount += 1;
				break;
			case "fallback_warming":
				this.warmingFallbackCount += 1;
				break;
			case "fallback_degraded":
				this.degradedFallbackCount += 1;
				break;
			case "disabled":
				break;
		}
		if (envelope.memorySignal.hasProfileWriteSignal) this.profileSignalTrueCount += 1;
		if (envelope.untrustedExternalInput) this.untrustedInputTrueCount += 1;

		this.history.push(envelope);
		if (this.history.length > 50) {
			this.history.shift();
		}
	}

	getLastEnvelope(): IntentEnvelope | undefined {
		return this.history[this.history.length - 1];
	}

	/** Record an implicit Bad Case (e.g. when user runs `/memory undo` on an AI-extracted preference). */
	recordBadCase(input: Omit<IntentBadCaseRecord, "ts">): void {
		this.badCaseCount += 1;
		const matchedEnv =
			input.envelope ??
			[...this.history]
				.reverse()
				.find((e) => e.sessionId === input.sessionId && e.memorySignal.hasProfileWriteSignal);
		const record: IntentBadCaseRecord = {
			ts: new Date().toISOString(),
			...input,
			...(matchedEnv ? { envelope: matchedEnv } : {}),
		};
		if (this.tracesDir) {
			const file = join(this.tracesDir, "intent-bad-cases.jsonl");
			try {
				appendJsonlWithProperLockSync(file, record);
			} catch {
				// Best-effort diagnostic logging
			}
		}
	}

	getStats(): IntentStatsSnapshot {
		const sorted = [...this.latencies].sort((a, b) => a - b);
		const p50 = sorted.length > 0 ? (sorted[Math.floor(sorted.length * 0.5)] ?? 0) : 0;
		const p95 = sorted.length > 0 ? (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0) : 0;
		return {
			totalTurns: this.totalTurns,
			llmEvaluatedCount: this.llmEvaluatedCount,
			fastPathCount: this.fastPathCount,
			warmingFallbackCount: this.warmingFallbackCount,
			degradedFallbackCount: this.degradedFallbackCount,
			profileSignalTrueCount: this.profileSignalTrueCount,
			untrustedInputTrueCount: this.untrustedInputTrueCount,
			badCaseCount: this.badCaseCount,
			p50LatencyMs: Math.round(p50),
			p95LatencyMs: Math.round(p95),
		};
	}
}
