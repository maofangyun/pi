// M1 Stateful Profile Merger (`concurrency = 1` serial queue + `state/writer.lock` guard):
// - Optimistic disk `sha256` concurrency control (1x reload-and-retry on manual edit collision)
// - User authority (`user_manual` & `locked`), `suppressed.yaml` + `bge-m3 >= 0.85` anti-resurrection (and explicit auto-unsuppress)
// - 4-tier `> 1,500 Token` budget eviction to `archive/YYYY.yaml`
// - Per-item `mutation_id` (`profile_mutations`, max 20) & true multi-step reverse `/memory undo [mutation_id]` (PA-MEM-06).

import { estimateTextTokens } from "../context/token-estimator.ts";
import { AssistantError } from "../errors.ts";
import type { ProfileCandidateRow, ProfileMutationRow, StateDatabase } from "../runtime/state-db.ts";
import { generateUlid } from "../runtime/ulid.ts";
import type { WorkspaceWriterLock } from "../runtime/writer-lock.ts";
import { commitKnowledgePaths } from "../workspace.ts";
import type { ProfileCandidatePool } from "./candidate-pool.ts";
import { computeTextOverlapScore } from "./candidate-pool.ts";
import type { VerifiedProfileSignal } from "./profile-extractor.ts";
import {
	cloneProfileItem,
	DEFAULT_M1_PROFILE_BUDGET_TOKENS,
	defaultMemoryTypeForSlot,
	formatInjectedProfileLine,
	normalizeProfileComparisonText,
	PROFILE_SLOT_KEYS,
	type ProfileInferenceLevel,
	type ProfileItem,
	type ProfileSlotKey,
	type ProfileStore,
	type SuppressedItem,
	validateProfileItemTokenLengths,
} from "./profile-store.ts";

export interface SuppressedVectorBackend {
	/** Check if incoming text matches any suppressed item in `slotKey` with `bge-m3` cosine `>= threshold` (`0.85`). Returns `offline: true` if Ollama is unreachable. */
	checkSemanticSuppressed(
		slotKey: ProfileSlotKey,
		content: string,
		threshold: number,
	): Promise<{ matchedSupId: string | null; cosine: number; offline: boolean }>;
	/** Upsert suppressed item vector in `index/memory_index.sqlite`. */
	upsertSuppressedVector(item: SuppressedItem): Promise<void>;
	/** Remove suppressed item vector from `index/memory_index.sqlite`. */
	deleteSuppressedVector(supId: string): void;
}

export interface ProfileMergerOptions {
	profileStore: ProfileStore;
	stateDb: StateDatabase;
	candidatePool: ProfileCandidatePool;
	writerLock: WorkspaceWriterLock;
	knowledgeDir: string;
	suppressedVectorBackend?: SuppressedVectorBackend;
	suppressedCosineThreshold?: number;
	maxProfileBudgetTokens?: number;
	defaultTemporaryTtlDays?: number;
	onImplicitCorrectionUndo?: (mutation: ProfileMutationRow) => void;
	enableGitCommit?: boolean;
}

export interface MergeOperationSummary {
	appliedMutations: ProfileMutationRow[];
	heldInCandidatePool: ProfileCandidateRow[];
	skippedSuppressedCount: number;
	evictedToArchiveCount: number;
	warnings: string[];
}

export interface UndoMutationResult {
	mutation: ProfileMutationRow;
	restoredOrRemovedItemId: string;
	addedSuppressed?: SuppressedItem;
	cleanedArchivePath?: string | null;
}

/**
 * M1 Serial Stateful Merger (`concurrency = 1`) enforcing writer lock, optimistic `sha256` YAML updates,
 * `suppressed.yaml` anti-resurrection, 4-tier 1,500T budget eviction, and per-item reverse `/memory undo`.
 */
export class ProfileMerger {
	private readonly profileStore: ProfileStore;
	private readonly stateDb: StateDatabase;
	private readonly candidatePool: ProfileCandidatePool;
	private readonly writerLock: WorkspaceWriterLock;
	private readonly knowledgeDir: string;
	private readonly suppressedVec?: SuppressedVectorBackend;
	private readonly suppressedThreshold: number;
	private readonly maxBudgetTokens: number;
	private readonly defaultTtlDays: number;
	private readonly onImplicitCorrectionUndo?: (mutation: ProfileMutationRow) => void;
	private readonly enableGitCommit: boolean;
	private serialChain: Promise<unknown> = Promise.resolve();

	constructor(options: ProfileMergerOptions) {
		this.profileStore = options.profileStore;
		this.stateDb = options.stateDb;
		this.candidatePool = options.candidatePool;
		this.writerLock = options.writerLock;
		this.knowledgeDir = options.knowledgeDir;
		this.suppressedVec = options.suppressedVectorBackend;
		this.suppressedThreshold = options.suppressedCosineThreshold ?? 0.85;
		this.maxBudgetTokens = options.maxProfileBudgetTokens ?? DEFAULT_M1_PROFILE_BUDGET_TOKENS;
		this.defaultTtlDays = options.defaultTemporaryTtlDays ?? 30;
		this.onImplicitCorrectionUndo = options.onImplicitCorrectionUndo;
		this.enableGitCommit = options.enableGitCommit ?? true;
	}

	/** Enqueue work onto the in-process `concurrency = 1` serial queue. */
	private enqueueSerial<T>(fn: () => Promise<T> | T): Promise<T> {
		const next = this.serialChain.then(
			() => fn(),
			() => fn(),
		);
		this.serialChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/**
	 * Process verified extractor signals (`OBSERVE_FACT`, `CLOSURE_EVENT`):
	 * - `inferred` facts go to `ProfileCandidatePool` first and ONLY merge into YAML after passing `3 sessions + >= 2 days`!
	 * - `explicit` facts merge directly (and auto-unsuppress matching `suppressed.yaml` entries!).
	 * - `CLOSURE_EVENT` archives active goal items and closes pending candidates in `profile_candidates`!
	 */
	processExtractedSignals(
		signals: readonly VerifiedProfileSignal[],
		now = new Date(),
	): Promise<MergeOperationSummary> {
		return this.enqueueSerial(async () => {
			const lockRes = this.writerLock.acquireOrPassiveTakeover();
			if (lockRes.kind !== "writer") {
				throw new AssistantError("LOCK_TIMEOUT", lockRes.statusBanner);
			}

			const summary: MergeOperationSummary = {
				appliedMutations: [],
				heldInCandidatePool: [],
				skippedSuppressedCount: 0,
				evictedToArchiveCount: 0,
				warnings: [],
			};
			const gitTouchedPaths = new Set<string>();

			// Sweep TTL-expired `temporary` items first
			const expiredPaths = this.sweepExpiredTemporaryItems(now);
			for (const p of expiredPaths) gitTouchedPaths.add(p);

			for (const sig of signals) {
				if (sig.action === "CLOSURE_EVENT") {
					this.candidatePool.closeMatchingCandidates(sig.content, { slotKey: sig.slotKey, status: "closed" });
					const closedRes = this.closeActiveGoalInYaml(sig, now);
					for (const m of closedRes.mutations) summary.appliedMutations.push(m);
					for (const p of closedRes.touchedPaths) gitTouchedPaths.add(p);
					continue;
				}

				if (sig.action === "REVOKE_INTENT") {
					continue;
				}

				if (sig.inferenceLevel === "inferred") {
					// Check suppression BEFORE candidate pool / promotion
					const supCheck = await this.checkSuppression(sig.slotKey, sig.content);
					if (supCheck.suppressed) {
						summary.skippedSuppressedCount += 1;
						continue;
					}

					const observed = await this.candidatePool.observeInferred({
						slotKey: sig.slotKey,
						content: sig.content,
						scope: sig.scope,
						backstory: sig.backstory,
						evidenceQuote: sig.evidenceQuote,
						sessionId: sig.sessionId,
						now,
					});

					// If Ollama was offline during suppression check, hold `inferred` in candidate pool without writing profile!
					if (!observed.promoted || supCheck.ollamaOffline) {
						if (observed.promoted && supCheck.ollamaOffline) {
							this.stateDb.updateCandidateStatus(observed.candidate.candidateId, "pending");
						}
						summary.heldInCandidatePool.push(observed.candidate);
						continue;
					}

					const merged = await this.applyFactToSlotWithRetry({
						slotKey: sig.slotKey,
						content: observed.candidate.content,
						scope: observed.candidate.scope ?? sig.scope,
						backstory: observed.candidate.backstory ?? sig.backstory,
						inferenceLevel: "inferred",
						source: "ai_extracted",
						evidenceQuotes: observed.candidate.evidenceQuotes,
						distinctSessions: observed.candidate.distinctSessions,
						sourceCandidateId: observed.candidate.candidateId,
						sourceSessionId: sig.sessionId,
						now,
					});
					if (merged.warning) summary.warnings.push(merged.warning);
					if (merged.mutation) summary.appliedMutations.push(merged.mutation);
					for (const p of merged.touchedPaths) gitTouchedPaths.add(p);
					continue;
				}

				// `explicit` fact: if previously suppressed, user's explicit re-declaration lifts suppression automatically!
				const lifted = this.profileStore.removeSuppressedMatchingContent(sig.slotKey, sig.content);
				if (lifted.length > 0) {
					gitTouchedPaths.add(this.profileStore.getSuppressedFilePath());
					for (const s of lifted) {
						this.suppressedVec?.deleteSuppressedVector(s.id);
					}
				}

				const merged = await this.applyFactToSlotWithRetry({
					slotKey: sig.slotKey,
					content: sig.content,
					scope: sig.scope,
					backstory: sig.backstory,
					inferenceLevel: "explicit",
					source: "ai_extracted",
					evidenceQuotes: [{ quote: sig.evidenceQuote, session_id: sig.sessionId }],
					distinctSessions: 1,
					sourceSessionId: sig.sessionId,
					now,
				});
				if (merged.warning) summary.warnings.push(merged.warning);
				if (merged.mutation) summary.appliedMutations.push(merged.mutation);
				for (const p of merged.touchedPaths) gitTouchedPaths.add(p);
			}

			// Enforce 1,500 Token 4-tier eviction order across slots
			const evictRes = this.enforceFourTierBudgetEviction(now);
			summary.evictedToArchiveCount = evictRes.evictedCount;
			if (evictRes.warning) summary.warnings.push(evictRes.warning);
			for (const p of evictRes.touchedPaths) gitTouchedPaths.add(p);

			if (this.enableGitCommit && gitTouchedPaths.size > 0) {
				commitKnowledgePaths(this.knowledgeDir, [...gitTouchedPaths], "chore(memory): update M1 user profile");
			}

			return summary;
		});
	}

	/**
	 * User manual `/memory add` or `/memory edit` (`source: "user_manual"` authority promotion, light token warning without truncation).
	 */
	manualUpsertItem(input: {
		itemId?: string;
		slotKey: ProfileSlotKey;
		content: string;
		scope?: string;
		locked?: boolean;
		now?: Date;
	}): Promise<{ item: ProfileItem; mutation: ProfileMutationRow; warnings: string[] }> {
		return this.enqueueSerial(() => {
			this.writerLock.assertWriterOrThrow();
			const now = input.now ?? new Date();
			const nowIso = now.toISOString();
			const scope = input.scope?.trim() || "全局默认";
			const { warnings } = validateProfileItemTokenLengths(input.content, scope, "user_manual");

			// Explicit manual add/edit lifts any prior suppression on the same content
			const lifted = this.profileStore.removeSuppressedMatchingContent(input.slotKey, input.content);
			const touchedPaths = new Set<string>();
			if (lifted.length > 0) {
				touchedPaths.add(this.profileStore.getSuppressedFilePath());
				for (const s of lifted) this.suppressedVec?.deleteSuppressedVector(s.id);
			}

			const { items, diskSha256 } = this.profileStore.readSlotWithSha256(input.slotKey);
			const existingIdx = input.itemId ? items.findIndex((x) => x.item_id === input.itemId) : -1;
			const mutationId = generateUlid("mut", now.getTime());

			let finalItem: ProfileItem;
			let mutation: ProfileMutationRow;

			if (existingIdx >= 0) {
				const before = cloneProfileItem(items[existingIdx]!);
				const arch = this.profileStore.appendArchive({
					item: before,
					reason: "conflict_overwritten",
					mutationId,
					now,
				});
				touchedPaths.add(arch.archiveFilePath);

				finalItem = {
					...before,
					slot_key: input.slotKey,
					content: input.content.trim(),
					scope,
					source: "user_manual",
					inference_level: "explicit",
					locked: input.locked !== undefined ? input.locked : before.locked,
					last_active_at: nowIso,
				};
				items[existingIdx] = finalItem;
				mutation = {
					mutationId,
					slotKey: input.slotKey,
					itemId: finalItem.item_id,
					op: "UPDATE",
					beforeJson: JSON.stringify(before),
					afterJson: JSON.stringify(finalItem),
					archiveId: arch.archiveId,
					sourceCandidateId: null,
					sourceSessionId: null,
					implicitCorrection: false,
					undoneAt: null,
					createdAt: nowIso,
				};
			} else {
				const memType = defaultMemoryTypeForSlot(input.slotKey);
				finalItem = {
					item_id: input.itemId?.trim() || generateUlid("pref", now.getTime()),
					slot_key: input.slotKey,
					content: input.content.trim(),
					scope,
					memory_type: memType,
					inference_level: "explicit",
					source: "user_manual",
					locked: input.locked ?? false,
					evidence_quotes: [],
					distinct_sessions: 1,
					first_seen_at: nowIso,
					last_active_at: nowIso,
					ttl_days: memType === "temporary" ? this.defaultTtlDays : null,
				};
				items.push(finalItem);
				mutation = {
					mutationId,
					slotKey: input.slotKey,
					itemId: finalItem.item_id,
					op: "ADD",
					beforeJson: null,
					afterJson: JSON.stringify(finalItem),
					archiveId: null,
					sourceCandidateId: null,
					sourceSessionId: null,
					implicitCorrection: false,
					undoneAt: null,
					createdAt: nowIso,
				};
			}

			const w = this.profileStore.writeSlotOptimistic(input.slotKey, items, diskSha256);
			if (!w.written) {
				throw new AssistantError(
					"LOCK_TIMEOUT",
					`写入画像槽位 ${input.slotKey} 发生并发冲突（${w.reason}），请重试。`,
				);
			}
			touchedPaths.add(w.filePath);
			this.stateDb.recordProfileMutation(mutation);

			const evict = this.enforceFourTierBudgetEviction(now);
			if (evict.warning) warnings.push(evict.warning);
			for (const p of evict.touchedPaths) touchedPaths.add(p);

			if (this.enableGitCommit && touchedPaths.size > 0) {
				commitKnowledgePaths(
					this.knowledgeDir,
					[...touchedPaths],
					`chore(memory): manual ${mutation.op} ${finalItem.item_id}`,
				);
			}

			return { item: finalItem, mutation, warnings };
		});
	}

	/** Set `locked: true | false` on an existing item (`/memory lock|unlock <item_id>`). */
	setItemLocked(itemId: string, locked: boolean): Promise<ProfileItem> {
		return this.enqueueSerial(() => {
			this.writerLock.assertWriterOrThrow();
			const existing = this.profileStore.getItemById(itemId);
			if (!existing) {
				throw new AssistantError("CONFIG_INVALID", `未找到画像条目 "${itemId}"。`);
			}
			const { items, diskSha256 } = this.profileStore.readSlotWithSha256(existing.slot_key);
			const target = items.find((x) => x.item_id === itemId);
			if (!target) {
				throw new AssistantError("CONFIG_INVALID", `未找到画像条目 "${itemId}"。`);
			}
			target.locked = locked;
			target.last_active_at = new Date().toISOString();
			const w = this.profileStore.writeSlotOptimistic(existing.slot_key, items, diskSha256);
			if (!w.written) {
				throw new AssistantError("LOCK_TIMEOUT", `锁定画像条目冲突（${w.reason}）。`);
			}
			if (this.enableGitCommit) {
				commitKnowledgePaths(
					this.knowledgeDir,
					[w.filePath],
					`chore(memory): ${locked ? "lock" : "unlock"} ${itemId}`,
				);
			}
			return cloneProfileItem(target);
		});
	}

	/** Delete an item by `item_id` (used by `/memory delete` and 1A `profile_revoke`), adding to `suppressed.yaml` and recording `profile_mutations`. */
	deleteItemWithSuppression(
		itemId: string,
		reason: "user_deleted" | "user_revoked",
		now = new Date(),
	): Promise<{ deleted: ProfileItem; suppressed: SuppressedItem; mutation: ProfileMutationRow }> {
		return this.enqueueSerial(async () => {
			this.writerLock.assertWriterOrThrow();
			const found = this.profileStore.getItemById(itemId);
			if (!found) {
				throw new AssistantError("CONFIG_INVALID", `未找到画像条目 "${itemId}"。`);
			}
			const { items, diskSha256 } = this.profileStore.readSlotWithSha256(found.slot_key);
			const nextItems = items.filter((x) => x.item_id !== itemId);
			const w = this.profileStore.writeSlotOptimistic(found.slot_key, nextItems, diskSha256);
			if (!w.written) {
				throw new AssistantError("LOCK_TIMEOUT", `删除画像条目并发冲突（${w.reason}）。`);
			}

			const suppressed = this.profileStore.addSuppressed({
				slot_key: found.slot_key,
				content: found.content,
				reason,
				now,
			});
			await this.suppressedVec?.upsertSuppressedVector(suppressed).catch(() => undefined);
			this.candidatePool.closeMatchingCandidates(found.content, { slotKey: found.slot_key, status: "suppressed" });

			const mutation: ProfileMutationRow = {
				mutationId: generateUlid("mut", now.getTime()),
				slotKey: found.slot_key,
				itemId: found.item_id,
				op: "DELETE",
				beforeJson: JSON.stringify(found),
				afterJson: null,
				archiveId: null,
				sourceCandidateId: null,
				sourceSessionId: null,
				implicitCorrection: reason === "user_revoked",
				undoneAt: null,
				createdAt: now.toISOString(),
			};
			this.stateDb.recordProfileMutation(mutation);

			if (this.enableGitCommit) {
				commitKnowledgePaths(
					this.knowledgeDir,
					[w.filePath, this.profileStore.getSuppressedFilePath()],
					`chore(memory): ${reason} ${found.item_id}`,
				);
			}

			return { deleted: found, suppressed, mutation };
		});
	}

	/**
	 * True multi-step reverse `/memory undo [mutation_id]` (Section 3.2.1):
	 * - Validates current item in `{slot_key}.yaml` still matches `mutation.afterJson` before reverting!
	 * - Undo `ADD`: deletes item, adds `suppressed.yaml (user_undone)`, suppresses `sourceCandidateId`.
	 * - Undo `UPDATE`: restores `beforeJson`, adds undone new content to `suppressed.yaml (user_undone)`,
	 *   removes duplicate `archiveId` from `archive/YYYY.yaml`, suppresses `sourceCandidateId`.
	 * - Undo `DELETE`: restores `beforeJson`, does NOT add to `suppressed.yaml`, removes matching entry if in `suppressed.yaml`.
	 */
	undoMutation(mutationId?: string, now = new Date()): Promise<UndoMutationResult> {
		return this.enqueueSerial(async () => {
			this.writerLock.assertWriterOrThrow();
			const targetMut = this.stateDb.getProfileMutation(mutationId);
			if (!targetMut) {
				throw new AssistantError(
					"CONFIG_INVALID",
					mutationId ? `未找到变更记录 "${mutationId}"。` : "当前没有可撤销的画像变更记录。",
				);
			}
			if (targetMut.undoneAt) {
				throw new AssistantError("CONFIG_INVALID", `变更记录 "${targetMut.mutationId}" 已经被撤销过了。`);
			}

			const slotKey = targetMut.slotKey as ProfileSlotKey;
			const { items, diskSha256 } = this.profileStore.readSlotWithSha256(slotKey);
			const currentIdx = items.findIndex((x) => x.item_id === targetMut.itemId);
			const currentItem = currentIdx >= 0 ? items[currentIdx] : undefined;
			const touchedPaths = new Set<string>();
			let addedSuppressed: SuppressedItem | undefined;
			let cleanedArchivePath: string | null = null;

			if (targetMut.op === "ADD") {
				const expectedAfter = targetMut.afterJson ? (JSON.parse(targetMut.afterJson) as ProfileItem) : undefined;
				if (
					!currentItem ||
					!expectedAfter ||
					currentItem.content !== expectedAfter.content ||
					currentItem.scope !== expectedAfter.scope
				) {
					throw new AssistantError(
						"FILE_STALE_READ",
						`一致性校验拦截：条目 "${targetMut.itemId}" 在记录 ${targetMut.mutationId} 之后已被后续操作修改或删除，请先撤销更新的变更或改用 /memory edit|delete。`,
					);
				}
				items.splice(currentIdx, 1);
				const w = this.profileStore.writeSlotOptimistic(slotKey, items, diskSha256);
				if (!w.written) throw new AssistantError("LOCK_TIMEOUT", `撤销写入冲突（${w.reason}）。`);
				touchedPaths.add(w.filePath);

				addedSuppressed = this.profileStore.addSuppressed({
					slot_key: slotKey,
					content: expectedAfter.content,
					reason: "user_undone",
					now,
				});
				touchedPaths.add(this.profileStore.getSuppressedFilePath());
				await this.suppressedVec?.upsertSuppressedVector(addedSuppressed).catch(() => undefined);

				if (targetMut.sourceCandidateId) {
					this.stateDb.updateCandidateStatus(targetMut.sourceCandidateId, "suppressed");
				}
			} else if (targetMut.op === "UPDATE") {
				const expectedAfter = targetMut.afterJson ? (JSON.parse(targetMut.afterJson) as ProfileItem) : undefined;
				const beforeItem = targetMut.beforeJson ? (JSON.parse(targetMut.beforeJson) as ProfileItem) : undefined;
				if (
					!currentItem ||
					!expectedAfter ||
					!beforeItem ||
					currentItem.content !== expectedAfter.content ||
					currentItem.scope !== expectedAfter.scope
				) {
					throw new AssistantError(
						"FILE_STALE_READ",
						`一致性校验拦截：条目 "${targetMut.itemId}" 当前值与 ${targetMut.mutationId} 的 after 快照不一致，已拒绝覆盖。请先撤销后续变更或使用 /memory edit。`,
					);
				}
				items[currentIdx] = beforeItem;
				const w = this.profileStore.writeSlotOptimistic(slotKey, items, diskSha256);
				if (!w.written) throw new AssistantError("LOCK_TIMEOUT", `撤销写入冲突（${w.reason}）。`);
				touchedPaths.add(w.filePath);

				addedSuppressed = this.profileStore.addSuppressed({
					slot_key: slotKey,
					content: expectedAfter.content,
					reason: "user_undone",
					now,
				});
				touchedPaths.add(this.profileStore.getSuppressedFilePath());
				await this.suppressedVec?.upsertSuppressedVector(addedSuppressed).catch(() => undefined);

				if (targetMut.archiveId) {
					cleanedArchivePath = this.profileStore.removeArchiveById(targetMut.archiveId);
					if (cleanedArchivePath) touchedPaths.add(cleanedArchivePath);
				}
				if (targetMut.sourceCandidateId) {
					this.stateDb.updateCandidateStatus(targetMut.sourceCandidateId, "suppressed");
				}
			} else if (targetMut.op === "DELETE") {
				const beforeItem = targetMut.beforeJson ? (JSON.parse(targetMut.beforeJson) as ProfileItem) : undefined;
				if (!beforeItem || currentItem) {
					throw new AssistantError(
						"FILE_STALE_READ",
						`一致性校验拦截：无法恢复已存在或快照缺失的条目 "${targetMut.itemId}"。`,
					);
				}
				items.push(beforeItem);
				const w = this.profileStore.writeSlotOptimistic(slotKey, items, diskSha256);
				if (!w.written) throw new AssistantError("LOCK_TIMEOUT", `撤销恢复写入冲突（${w.reason}）。`);
				touchedPaths.add(w.filePath);

				// Undo DELETE does NOT blacklist; remove from suppressed.yaml if present!
				const removedSups = this.profileStore.removeSuppressedMatchingContent(slotKey, beforeItem.content);
				if (removedSups.length > 0) {
					touchedPaths.add(this.profileStore.getSuppressedFilePath());
					for (const s of removedSups) this.suppressedVec?.deleteSuppressedVector(s.id);
				}
			}

			this.stateDb.markProfileMutationUndone(targetMut.mutationId, now.toISOString());
			const updatedMut = this.stateDb.getProfileMutation(targetMut.mutationId) ?? targetMut;
			this.onImplicitCorrectionUndo?.(updatedMut);

			if (this.enableGitCommit && touchedPaths.size > 0) {
				commitKnowledgePaths(this.knowledgeDir, [...touchedPaths], `chore(memory): undo ${targetMut.mutationId}`);
			}

			return {
				mutation: updatedMut,
				restoredOrRemovedItemId: targetMut.itemId,
				addedSuppressed,
				cleanedArchivePath,
			};
		});
	}

	private async checkSuppression(
		slotKey: ProfileSlotKey,
		content: string,
	): Promise<{ suppressed: boolean; ollamaOffline: boolean }> {
		const norm = normalizeProfileComparisonText(content);
		const textHit = this.profileStore
			.listSuppressed()
			.some((s) => s.slot_key === slotKey && normalizeProfileComparisonText(s.content) === norm);
		if (textHit) {
			return { suppressed: true, ollamaOffline: false };
		}
		if (!this.suppressedVec) {
			return { suppressed: false, ollamaOffline: false };
		}
		const sem = await this.suppressedVec.checkSemanticSuppressed(slotKey, content, this.suppressedThreshold);
		return {
			suppressed: sem.matchedSupId !== null,
			ollamaOffline: sem.offline,
		};
	}

	/** Apply an `ADD` or conflict-overwriting `UPDATE` to `{slot_key}.yaml` with 1x optimistic `sha256` retry! */
	private async applyFactToSlotWithRetry(params: {
		slotKey: ProfileSlotKey;
		content: string;
		scope: string;
		backstory?: string;
		inferenceLevel: ProfileInferenceLevel;
		source: "ai_extracted";
		evidenceQuotes: Array<{ quote: string; session_id: string | null }>;
		distinctSessions: number;
		sourceCandidateId?: string;
		sourceSessionId: string;
		now: Date;
	}): Promise<{ mutation?: ProfileMutationRow; touchedPaths: string[]; warning?: string }> {
		if (this.profileStore.isSlotCorrupted(params.slotKey)) {
			return {
				touchedPaths: [],
				warning: `跳过写入损坏槽位 ${params.slotKey}.yaml（防止覆盖用户未修好的手工编辑）。`,
			};
		}

		for (let attempt = 0; attempt < 2; attempt++) {
			const { items, diskSha256 } = this.profileStore.readSlotWithSha256(params.slotKey);
			const nowIso = params.now.toISOString();
			const normIncoming = normalizeProfileComparisonText(params.content);
			const normScope = normalizeProfileComparisonText(params.scope);

			// Find matching / conflicting item in the same slot + scope
			const matchIdx = items.findIndex((it) => {
				const sameText = normalizeProfileComparisonText(it.content) === normIncoming;
				const highOverlap =
					computeTextOverlapScore(normIncoming, normalizeProfileComparisonText(it.content)) >= 0.65;
				const sameScope = normalizeProfileComparisonText(it.scope) === normScope;
				return sameText || (highOverlap && sameScope);
			});

			const touchedPaths: string[] = [];
			let mutation: ProfileMutationRow | undefined;

			if (matchIdx >= 0) {
				const existing = items[matchIdx]!;
				// Authority protection: `locked === true` forbids any automatic update; `user_manual` forbids overwrite by `inferred`!
				if (existing.locked) {
					return { touchedPaths: [] };
				}
				if (existing.source === "user_manual" && params.inferenceLevel === "inferred") {
					return { touchedPaths: [] };
				}
				// Exact same content & scope -> refresh last_active_at & append quote without noisy mutation
				if (
					normalizeProfileComparisonText(existing.content) === normIncoming &&
					normalizeProfileComparisonText(existing.scope) === normScope
				) {
					const updated = cloneProfileItem(existing);
					updated.last_active_at = nowIso;
					for (const q of params.evidenceQuotes) {
						if (!updated.evidence_quotes.some((eq) => eq.quote === q.quote)) {
							updated.evidence_quotes.push({ ...q });
						}
					}
					items[matchIdx] = updated;
					const w = this.profileStore.writeSlotOptimistic(params.slotKey, items, diskSha256);
					if (!w.written) {
						if (w.reason === "sha256_conflict" && attempt === 0) continue;
						return { touchedPaths: [], warning: `写入 ${params.slotKey}.yaml 并发哈希冲突，已延后合并。` };
					}
					touchedPaths.push(w.filePath);
					return { touchedPaths };
				}

				const mutationId = generateUlid("mut", params.now.getTime());
				const beforeSnap = cloneProfileItem(existing);
				const arch = this.profileStore.appendArchive({
					item: beforeSnap,
					reason: "conflict_overwritten",
					mutationId,
					now: params.now,
				});
				touchedPaths.push(arch.archiveFilePath);

				const updated: ProfileItem = {
					...beforeSnap,
					content: params.content,
					scope: params.scope,
					...(params.backstory ? { backstory: params.backstory } : {}),
					inference_level: params.inferenceLevel,
					evidence_quotes: [...beforeSnap.evidence_quotes, ...params.evidenceQuotes].slice(-8),
					distinct_sessions: Math.max(beforeSnap.distinct_sessions, params.distinctSessions),
					last_active_at: nowIso,
				};
				items[matchIdx] = updated;

				const w = this.profileStore.writeSlotOptimistic(params.slotKey, items, diskSha256);
				if (!w.written) {
					// Roll back optimistic archive copy if disk sha256 raced!
					this.profileStore.removeArchiveById(arch.archiveId, params.now.getFullYear());
					if (w.reason === "sha256_conflict" && attempt === 0) continue;
					return { touchedPaths: [], warning: `写入 ${params.slotKey}.yaml 连续哈希冲突，已放弃本次覆写。` };
				}
				touchedPaths.push(w.filePath);

				mutation = {
					mutationId,
					slotKey: params.slotKey,
					itemId: updated.item_id,
					op: "UPDATE",
					beforeJson: JSON.stringify(beforeSnap),
					afterJson: JSON.stringify(updated),
					archiveId: arch.archiveId,
					sourceCandidateId: params.sourceCandidateId ?? null,
					sourceSessionId: params.sourceSessionId,
					implicitCorrection: false,
					undoneAt: null,
					createdAt: nowIso,
				};
				this.stateDb.recordProfileMutation(mutation);
				return { mutation, touchedPaths };
			}

			// New `ADD`
			const memType = defaultMemoryTypeForSlot(params.slotKey);
			const created: ProfileItem = {
				item_id: generateUlid("pref", params.now.getTime()),
				slot_key: params.slotKey,
				content: params.content,
				scope: params.scope,
				...(params.backstory ? { backstory: params.backstory } : {}),
				memory_type: memType,
				inference_level: params.inferenceLevel,
				source: "ai_extracted",
				locked: false,
				evidence_quotes: params.evidenceQuotes.map((q) => ({ ...q })),
				distinct_sessions: params.distinctSessions,
				first_seen_at: nowIso,
				last_active_at: nowIso,
				ttl_days: memType === "temporary" ? this.defaultTtlDays : null,
			};
			items.push(created);

			const w = this.profileStore.writeSlotOptimistic(params.slotKey, items, diskSha256);
			if (!w.written) {
				if (w.reason === "sha256_conflict" && attempt === 0) continue;
				return { touchedPaths: [], warning: `新增写入 ${params.slotKey}.yaml 连续哈希冲突，已延后合并。` };
			}
			touchedPaths.push(w.filePath);

			mutation = {
				mutationId: generateUlid("mut", params.now.getTime()),
				slotKey: params.slotKey,
				itemId: created.item_id,
				op: "ADD",
				beforeJson: null,
				afterJson: JSON.stringify(created),
				archiveId: null,
				sourceCandidateId: params.sourceCandidateId ?? null,
				sourceSessionId: params.sourceSessionId,
				implicitCorrection: false,
				undoneAt: null,
				createdAt: nowIso,
			};
			this.stateDb.recordProfileMutation(mutation);
			return { mutation, touchedPaths };
		}

		return { touchedPaths: [] };
	}

	private closeActiveGoalInYaml(
		sig: VerifiedProfileSignal,
		now: Date,
	): { mutations: ProfileMutationRow[]; touchedPaths: string[] } {
		const slotKey: ProfileSlotKey = "active_goals";
		if (this.profileStore.isSlotCorrupted(slotKey)) return { mutations: [], touchedPaths: [] };
		const { items, diskSha256 } = this.profileStore.readSlotWithSha256(slotKey);
		const normTarget = normalizeProfileComparisonText(sig.content);
		const kept: ProfileItem[] = [];
		const closedItems: ProfileItem[] = [];

		for (const it of items) {
			if (it.locked) {
				kept.push(it);
				continue;
			}
			const normIt = normalizeProfileComparisonText(it.content);
			if (computeTextOverlapScore(normTarget, normIt) >= 0.45 || normIt.includes(normTarget)) {
				closedItems.push(it);
			} else {
				kept.push(it);
			}
		}
		if (closedItems.length === 0) return { mutations: [], touchedPaths: [] };

		const w = this.profileStore.writeSlotOptimistic(slotKey, kept, diskSha256);
		if (!w.written) return { mutations: [], touchedPaths: [] };

		const touchedPaths = [w.filePath];
		const mutations: ProfileMutationRow[] = [];
		for (const closed of closedItems) {
			const mutId = generateUlid("mut", now.getTime());
			const arch = this.profileStore.appendArchive({
				item: closed,
				reason: "closure_event",
				mutationId: mutId,
				now,
			});
			touchedPaths.push(arch.archiveFilePath);
			const mut: ProfileMutationRow = {
				mutationId: mutId,
				slotKey,
				itemId: closed.item_id,
				op: "DELETE",
				beforeJson: JSON.stringify(closed),
				afterJson: null,
				archiveId: arch.archiveId,
				sourceCandidateId: null,
				sourceSessionId: sig.sessionId,
				implicitCorrection: false,
				undoneAt: null,
				createdAt: now.toISOString(),
			};
			this.stateDb.recordProfileMutation(mut);
			mutations.push(mut);
		}
		return { mutations, touchedPaths };
	}

	private sweepExpiredTemporaryItems(now: Date): string[] {
		const touched: string[] = [];
		for (const slotKey of PROFILE_SLOT_KEYS) {
			if (this.profileStore.isSlotCorrupted(slotKey)) continue;
			const { items, diskSha256 } = this.profileStore.readSlotWithSha256(slotKey);
			const kept: ProfileItem[] = [];
			const expired: ProfileItem[] = [];

			for (const it of items) {
				if (it.locked || it.memory_type !== "temporary") {
					kept.push(it);
					continue;
				}
				const ttlDays = it.ttl_days ?? this.defaultTtlDays;
				const lastMs = Date.parse(it.last_active_at);
				if (!Number.isNaN(lastMs) && now.getTime() - lastMs > ttlDays * 24 * 3600 * 1000) {
					expired.push(it);
				} else {
					kept.push(it);
				}
			}

			if (expired.length > 0) {
				const w = this.profileStore.writeSlotOptimistic(slotKey, kept, diskSha256);
				if (w.written) {
					touched.push(w.filePath);
					for (const ex of expired) {
						const arch = this.profileStore.appendArchive({ item: ex, reason: "ttl_expired", now });
						touched.push(arch.archiveFilePath);
					}
				}
			}
		}
		return touched;
	}

	/**
	 * Four-tier budget eviction (`> 1,500 Tokens` -> `archive/YYYY.yaml`, Section 3.2.1):
	 * Tier 1: Expiring `temporary` (remaining TTL <= 5 days)
	 * Tier 2: Remaining `temporary` (oldest `last_active_at` LRU)
	 * Tier 3: `unclassified_facts` (LRU)
	 * Tier 4: `permanent` `inferred` items (LRU)
	 * NEVER evicts: `source === "user_manual"`, `locked === true`, or `slot_key === "hard_constraints"`!
	 */
	enforceFourTierBudgetEviction(now = new Date()): {
		evictedCount: number;
		touchedPaths: string[];
		warning?: string;
	} {
		const allItems = this.profileStore.listItems();
		let totalTokens = allItems.reduce((sum, it) => sum + estimateTextTokens(formatInjectedProfileLine(it)) + 1, 0);
		if (totalTokens <= this.maxBudgetTokens) {
			return { evictedCount: 0, touchedPaths: [] };
		}

		const isProtected = (it: ProfileItem): boolean =>
			it.source === "user_manual" ||
			it.locked ||
			it.slot_key === "hard_constraints" ||
			this.profileStore.isSlotCorrupted(it.slot_key);

		const evictTier = (it: ProfileItem): number => {
			if (it.memory_type === "temporary") {
				const ttlDays = it.ttl_days ?? this.defaultTtlDays;
				const ageDays = (now.getTime() - (Date.parse(it.last_active_at) || now.getTime())) / (24 * 3600 * 1000);
				return ttlDays - ageDays <= 5 ? 1 : 2;
			}
			if (it.slot_key === "unclassified_facts") return 3;
			if (it.inference_level === "inferred") return 4;
			// Non-hard_constraints AI explicit permanent items only as fallback tier 5 if needed, wait:
			// Spec says tier 1..4; AI explicit permanent items outside hard_constraints stay unless tier 1..4 insufficient
			return 99;
		};

		const candidates = allItems
			.filter((it) => !isProtected(it) && evictTier(it) <= 4)
			.sort((a, b) => evictTier(a) - evictTier(b) || a.last_active_at.localeCompare(b.last_active_at));

		const evictedIdsBySlot = new Map<ProfileSlotKey, Set<string>>();
		const evictedItems: ProfileItem[] = [];

		for (const cand of candidates) {
			if (totalTokens <= this.maxBudgetTokens) break;
			const set = evictedIdsBySlot.get(cand.slot_key) ?? new Set<string>();
			set.add(cand.item_id);
			evictedIdsBySlot.set(cand.slot_key, set);
			evictedItems.push(cand);
			totalTokens -= estimateTextTokens(formatInjectedProfileLine(cand)) + 1;
		}

		const touchedPaths: string[] = [];
		for (const [slotKey, idSet] of evictedIdsBySlot.entries()) {
			const { items, diskSha256 } = this.profileStore.readSlotWithSha256(slotKey);
			const remaining = items.filter((x) => !idSet.has(x.item_id));
			const w = this.profileStore.writeSlotOptimistic(slotKey, remaining, diskSha256);
			if (w.written) {
				touchedPaths.push(w.filePath);
			}
		}

		for (const ev of evictedItems) {
			const arch = this.profileStore.appendArchive({ item: ev, reason: "budget_evicted", now });
			if (!touchedPaths.includes(arch.archiveFilePath)) {
				touchedPaths.push(arch.archiveFilePath);
			}
		}

		const warning =
			totalTokens > this.maxBudgetTokens
				? `核心画像受保护条目（user_manual / locked / hard_constraints）自身已超过 ${this.maxBudgetTokens} Tokens（当前 ${totalTokens} Tokens），未自动淘汰保护项，请通过 /memory list 手动精简。`
				: undefined;

		return {
			evictedCount: evictedItems.length,
			touchedPaths,
			...(warning ? { warning } : {}),
		};
	}
}
