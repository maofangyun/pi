// Sync barrier (`<= 1200ms` LLM + `<= 300ms` subscribers, total `<= 1500ms`) with deterministic `appendStatusFragment`
// and `reason === "quit"`-scoped async bypass events (`intent:async:memory_write`, `intent:async:all`) (PA-RUN-07).

import type { EventBus } from "@earendil-works/pi-coding-agent";
import type { ShutdownReason } from "../runtime/writer-lock.ts";
import type { IntentEnvelope } from "./schema.ts";

export const INTENT_EVENT_SYNC = "intent:sync:evaluated";
export const INTENT_EVENT_ASYNC_MEMORY_WRITE = "intent:async:memory_write";
export const INTENT_EVENT_ASYNC_ALL = "intent:async:all";

export interface OrderedStatusFragment {
	order: number;
	key: string;
	text: string;
}

/**
 * Context passed to synchronous subscribers inside the `<= 1500ms` `before_agent_start` barrier:
 * Subscribers may register promises via `waitUntil` (bounded by `subscriberWaitMs <= 300ms`) and
 * contribute deterministic status fragments via `appendStatusFragment` (NEVER mutating static `systemPrompt`!).
 */
export class SyncDispatchContext {
	readonly envelope: IntentEnvelope;
	private readonly tasks: Promise<unknown>[] = [];
	private readonly fragments: OrderedStatusFragment[] = [];

	constructor(envelope: IntentEnvelope) {
		this.envelope = envelope;
	}

	waitUntil(promise: Promise<unknown>): void {
		this.tasks.push(promise);
	}

	appendStatusFragment(key: string, text: string, order = 50): void {
		const trimmed = text.trim();
		if (!trimmed) return;
		this.fragments.push({ order, key, text: trimmed });
	}

	async drainWithin(timeoutMs: number): Promise<{ timedOut: boolean; fragments: string[] }> {
		let timedOut = false;
		if (this.tasks.length > 0) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.allSettled(this.tasks),
					new Promise<void>((resolvePromise) => {
						timer = setTimeout(
							() => {
								timedOut = true;
								resolvePromise();
							},
							Math.max(10, timeoutMs),
						);
					}),
				]);
			} finally {
				if (timer) clearTimeout(timer);
			}
		}

		const sorted = [...this.fragments]
			.sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
			.map((f) => f.text);
		return { timedOut, fragments: sorted };
	}
}

export type SyncIntentSubscriber = (ctx: SyncDispatchContext) => void;
export type AsyncIntentSubscriber = (envelope: IntentEnvelope, quitSignal: AbortSignal) => Promise<void> | void;

/**
 * Dispatcher managing both the `<= 1500ms` synchronous barrier and the quit-scoped asynchronous bypass lanes.
 * Session switches (`new`, `resume`, `fork`, `reload`) NEVER abort already-dispatched async tasks; ONLY `reason === "quit"` aborts!
 */
export class IntentDispatcher {
	private readonly syncSubscribers = new Set<SyncIntentSubscriber>();
	private readonly asyncMemorySubscribers = new Set<AsyncIntentSubscriber>();
	private readonly asyncAllSubscribers = new Set<AsyncIntentSubscriber>();
	private quitController = new AbortController();
	private readonly eventBus?: EventBus;

	constructor(eventBus?: EventBus) {
		this.eventBus = eventBus;
	}

	onSync(fn: SyncIntentSubscriber): () => void {
		this.syncSubscribers.add(fn);
		return () => this.syncSubscribers.delete(fn);
	}

	onAsyncMemoryWrite(fn: AsyncIntentSubscriber): () => void {
		this.asyncMemorySubscribers.add(fn);
		return () => this.asyncMemorySubscribers.delete(fn);
	}

	onAsyncAll(fn: AsyncIntentSubscriber): () => void {
		this.asyncAllSubscribers.add(fn);
		return () => this.asyncAllSubscribers.delete(fn);
	}

	/** Run synchronous subscribers within `remainingBarrierMs` (`<= 300ms`) and return sorted `<agent_status>` fragments. */
	async dispatchSyncBarrier(envelope: IntentEnvelope, subscriberWaitMs: number): Promise<string[]> {
		const ctx = new SyncDispatchContext(envelope);
		for (const sub of this.syncSubscribers) {
			try {
				sub(ctx);
			} catch {
				// Subscriber exceptions must not crash foreground turn
			}
		}
		this.eventBus?.emit(INTENT_EVENT_SYNC, { envelope, syncContext: ctx });
		const res = await ctx.drainWithin(subscriberWaitMs);
		return res.fragments;
	}

	/** Fire-and-forget asynchronous bypass lanes (`intent:async:memory_write` gated on `hasProfileWriteSignal && !untrustedExternalInput`). */
	dispatchAsyncLanes(envelope: IntentEnvelope): void {
		if (this.quitController.signal.aborted) return;

		if (envelope.memorySignal.hasProfileWriteSignal && !envelope.untrustedExternalInput) {
			this.eventBus?.emit(INTENT_EVENT_ASYNC_MEMORY_WRITE, envelope);
			for (const sub of this.asyncMemorySubscribers) {
				void Promise.resolve(sub(envelope, this.quitController.signal)).catch(() => undefined);
			}
		}

		this.eventBus?.emit(INTENT_EVENT_ASYNC_ALL, envelope);
		for (const sub of this.asyncAllSubscribers) {
			void Promise.resolve(sub(envelope, this.quitController.signal)).catch(() => undefined);
		}
	}

	/** Abort in-flight async bypass tasks ONLY on true process exit (`reason === "quit"` or `"signal"`). */
	handleShutdown(reason: ShutdownReason): boolean {
		if (reason !== "quit" && reason !== "signal") {
			return false;
		}
		this.quitController.abort();
		return true;
	}
}
