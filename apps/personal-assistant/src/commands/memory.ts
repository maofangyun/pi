// Full M1 + M2 `/memory` user control command suite (PA-MEM-02, MEM-005):
// - M1: `/memory list [--suppressed]`, `show|add|edit|delete|lock|unlock`, `undo [mutation_id]`, `unsuppress <sup_id>`
// - M2: `/memory events [query]`, `forget <evt_id>`, `flush`, `retry-failed [--clear]`
// - Global persistent `/memory off|on` (`state.sqlite` `runtime_flags` cross-instance shared, monotonic `skipped_memory_off` watermark, no destructive `/memory purge`).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AssistantError } from "../errors.ts";
import type { EventStore } from "../memory/event-store.ts";
import type { MemoryDistillCoordinator } from "../memory/m2-distill.ts";
import type { MemoryIndexDatabase } from "../memory/memory-index-db.ts";
import type { ProfileMerger } from "../memory/profile-merger.ts";
import { isProfileSlotKey, PROFILE_SLOT_KEYS, type ProfileStore } from "../memory/profile-store.ts";
import type { StateDatabase } from "../runtime/state-db.ts";
import type { WorkspaceWriterLock } from "../runtime/writer-lock.ts";
import { commitKnowledgePaths } from "../workspace.ts";

/** Thin wrapper over `state.sqlite` `runtime_flags` keeping `MemoryControlStore` ergonomic across instances. */
export class MemoryControlStore {
	private readonly stateDb: StateDatabase;

	constructor(stateDb: StateDatabase) {
		this.stateDb = stateDb;
	}

	isEnabled(): boolean {
		return this.stateDb.isMemoryEnabled();
	}

	setGlobalEnabled(enabled: boolean): void {
		this.stateDb.setMemoryEnabled(enabled);
	}
}

export interface AttachMemoryCommandOptions {
	stateDb: StateDatabase;
	writerLock: WorkspaceWriterLock;
	profileStore: ProfileStore;
	profileMerger: ProfileMerger;
	eventStore: EventStore;
	memoryIndexDb: MemoryIndexDatabase;
	distillCoordinator: MemoryDistillCoordinator;
	knowledgeDir: string;
	enableGitCommit?: boolean;
}

/**
 * Register the complete `/memory` command suite onto pi's ExtensionAPI.
 */
export function attachMemoryCommand(pi: ExtensionAPI, options: AttachMemoryCommandOptions): MemoryControlStore {
	const control = new MemoryControlStore(options.stateDb);
	const enableGit = options.enableGitCommit ?? true;

	pi.registerCommand("memory", {
		description:
			"长期记忆管理：/memory list [--suppressed] | show/add/edit/delete/lock/unlock | undo [mut_id] | unsuppress <sup_id> | events [q] | forget <evt_id> | flush | retry-failed | off | on",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const tokens = trimmed.split(/\s+/).filter(Boolean);
			const sub = (tokens[0] ?? "list").toLowerCase();

			try {
				// 1. Global persistent `/memory off | on`
				if (sub === "off") {
					control.setGlobalEnabled(false);
					const sessionId = ctx.sessionManager.getSessionId();
					options.distillCoordinator.advanceSkippedWatermarkWhenOff(sessionId, ctx.sessionManager.getBranch());
					notifyOrLog(
						ctx,
						"全局记忆已关闭（/memory off，已持久化至 state.sqlite 跨实例生效）：即时停止入队与后台蒸馏消费，关闭期间轮次标记为 skipped_memory_off 绝不翻旧账；静态前缀将在下个会话停止注入以保护当前 Prompt Cache。",
						"info",
					);
					return;
				}

				if (sub === "on") {
					// Record skipped watermark up to current branch leaf right before turning back on so disabled turns are never retroactively extracted!
					const sessionId = ctx.sessionManager.getSessionId();
					options.distillCoordinator.advanceSkippedWatermarkWhenOff(sessionId, ctx.sessionManager.getBranch());
					control.setGlobalEnabled(true);
					void options.distillCoordinator.drainQueue().catch(() => undefined);
					notifyOrLog(
						ctx,
						"全局记忆已开启（/memory on，跨实例生效）：恢复新轮次蒸馏与既有待处理队列消费；静态前缀注入将在下个会话生效。",
						"info",
					);
					return;
				}

				// 2. M1 `/memory list [--suppressed]`
				if (sub === "list") {
					if (tokens.includes("--suppressed")) {
						const sups = options.profileStore.listSuppressed();
						if (sups.length === 0) {
							notifyOrLog(ctx, "当前抑制表 (suppressed.yaml) 为空。", "info");
							return;
						}
						const lines = [
							`M1 抑制防复生列表（共 ${sups.length} 条，可用 /memory unsuppress <sup_id> 解除）：`,
							...sups.map(
								(s) =>
									`  - [${s.id}] (${s.slot_key}, ${s.reason} @ ${s.suppressed_at.slice(0, 16)}): ${s.content}`,
							),
						];
						notifyOrLog(ctx, lines.join("\n"), "info");
						return;
					}

					const items = options.profileStore.listItems();
					const statusLine = `全局记忆开关: ${control.isEnabled() ? "ON" : "OFF"} | 写锁角色: ${options.writerLock.isWriter() ? "writer" : "read-only"}`;
					if (items.length === 0) {
						notifyOrLog(ctx, `${statusLine}\n当前核心用户画像 (M1) 为空。`, "info");
						return;
					}
					const lines = [
						`${statusLine}\nM1 核心用户画像（共 ${items.length} 条）：`,
						...items.map(
							(it) =>
								`  - [${it.item_id}] (${it.slot_key}${it.locked ? ", LOCKED" : ""}, ${it.source}/${it.inference_level}): ${it.content} (scope: ${it.scope})`,
						),
					];
					notifyOrLog(ctx, lines.join("\n"), "info");
					return;
				}

				// 3. M1 `/memory show <item_id>`
				if (sub === "show") {
					const id = tokens[1];
					if (!id) {
						notifyOrLog(ctx, "用法：/memory show <item_id | evt_id>", "warning");
						return;
					}
					const item = options.profileStore.getItemById(id);
					if (item) {
						notifyOrLog(ctx, JSON.stringify(item, null, 2), "info");
						return;
					}
					const card = options.memoryIndexDb.getCard(id);
					if (card) {
						notifyOrLog(ctx, JSON.stringify(card, null, 2), "info");
						return;
					}
					notifyOrLog(ctx, `未找到记忆条目 "${id}"。`, "warning");
					return;
				}

				// 4. M1 `/memory add <slot_key> <content> [--scope <scope>]`
				if (sub === "add") {
					const slotArg = tokens[1];
					if (!isProfileSlotKey(slotArg)) {
						notifyOrLog(
							ctx,
							`用法：/memory add <slot_key> <偏好内容> [--scope <范围>]\n可用槽位：${PROFILE_SLOT_KEYS.join(" | ")}`,
							"warning",
						);
						return;
					}
					const rest = trimmed.replace(/^add\s+\S+\s*/i, "");
					const { content, scope } = splitContentAndScopeFlag(rest);
					if (!content) {
						notifyOrLog(ctx, "偏好内容不能为空。", "warning");
						return;
					}
					const res = await options.profileMerger.manualUpsertItem({
						slotKey: slotArg,
						content,
						scope,
					});
					const warnSuffix = res.warnings.length > 0 ? `\n提示：${res.warnings.join("；")}` : "";
					notifyOrLog(
						ctx,
						`已手动新增画像条目 [${res.item.item_id}]（source=user_manual 权威保护，下个会话注入静态前缀）。${warnSuffix}`,
						"info",
					);
					return;
				}

				// 5. M1 `/memory edit <item_id> <new_content> [--scope <scope>]`
				if (sub === "edit") {
					const itemId = tokens[1];
					const existing = itemId ? options.profileStore.getItemById(itemId) : undefined;
					if (!itemId || !existing) {
						notifyOrLog(
							ctx,
							`未找到画像条目 "${itemId ?? ""}"。用法：/memory edit <item_id> <新内容> [--scope <范围>]`,
							"warning",
						);
						return;
					}
					const rest = trimmed.replace(/^edit\s+\S+\s*/i, "");
					const { content, scope } = splitContentAndScopeFlag(rest);
					if (!content) {
						notifyOrLog(ctx, "新内容不能为空。", "warning");
						return;
					}
					const res = await options.profileMerger.manualUpsertItem({
						itemId: existing.item_id,
						slotKey: existing.slot_key,
						content,
						scope: scope ?? existing.scope,
						locked: existing.locked,
					});
					const warnSuffix = res.warnings.length > 0 ? `\n提示：${res.warnings.join("；")}` : "";
					notifyOrLog(
						ctx,
						`已更新画像条目 [${res.item.item_id}]（已自动提权为 user_manual）。${warnSuffix}`,
						"info",
					);
					return;
				}

				// 6. M1 `/memory delete <item_id>`
				if (sub === "delete") {
					const itemId = tokens[1];
					if (!itemId) {
						notifyOrLog(ctx, "用法：/memory delete <item_id>", "warning");
						return;
					}
					const res = await options.profileMerger.deleteItemWithSuppression(itemId, "user_deleted");
					notifyOrLog(
						ctx,
						`已删除画像 [${res.deleted.item_id}] 并加入抑制表 [${res.suppressed.id}]（如需恢复可执行 /memory undo ${res.mutation.mutationId} 或 /memory unsuppress ${res.suppressed.id}）。`,
						"info",
					);
					return;
				}

				// 7. M1 `/memory lock | unlock <item_id>`
				if (sub === "lock" || sub === "unlock") {
					const itemId = tokens[1];
					if (!itemId) {
						notifyOrLog(ctx, `用法：/memory ${sub} <item_id>`, "warning");
						return;
					}
					const updated = await options.profileMerger.setItemLocked(itemId, sub === "lock");
					notifyOrLog(
						ctx,
						`已将画像 [${updated.item_id}] 设置为 locked=${updated.locked}（锁定期间禁止自动静默更新与淘汰）。`,
						"info",
					);
					return;
				}

				// 8. M1 `/memory undo [mutation_id]`
				if (sub === "undo") {
					const mutId = tokens[1]?.trim() || undefined;
					if (mutId === "list") {
						const muts = options.stateDb.listProfileMutations(20);
						const lines =
							muts.length === 0
								? ["当前无画像变更历史记录。"]
								: [
										`最近 M1 画像变更记录（最多保留 20 条）：`,
										...muts.map(
											(m) =>
												`  - [${m.mutationId}] ${m.op} ${m.slotKey}/${m.itemId} @ ${m.createdAt.slice(0, 19)}${m.undoneAt ? " (已撤销)" : ""}`,
										),
									];
						notifyOrLog(ctx, lines.join("\n"), "info");
						return;
					}
					const undone = await options.profileMerger.undoMutation(mutId);
					notifyOrLog(
						ctx,
						`已逆向撤销画像变更 [${undone.mutation.mutationId}]（op=${undone.mutation.op}, item=${undone.restoredOrRemovedItemId}${undone.addedSuppressed ? `, 已写入抑制表 ${undone.addedSuppressed.id}` : ""}）。`,
						"info",
					);
					return;
				}

				// 9. M1 `/memory unsuppress <sup_id>`
				if (sub === "unsuppress") {
					const supId = tokens[1]?.trim();
					if (!supId) {
						notifyOrLog(
							ctx,
							"用法：/memory unsuppress <sup_id>（可通过 /memory list --suppressed 查看 ULID）",
							"warning",
						);
						return;
					}
					options.writerLock.assertWriterOrThrow();
					const removed = options.profileStore.removeSuppressedById(supId);
					if (!removed) {
						notifyOrLog(ctx, `未在 suppressed.yaml 中找到 ID "${supId}"。`, "warning");
						return;
					}
					options.memoryIndexDb.deleteSuppressedVector(removed.id);
					if (enableGit) {
						commitKnowledgePaths(
							options.knowledgeDir,
							[options.profileStore.getSuppressedFilePath()],
							`chore(memory): unsuppress ${removed.id}`,
						);
					}
					notifyOrLog(ctx, `已从抑制表解除 [${removed.id}] "${removed.content}"。`, "info");
					return;
				}

				// 10. M2 `/memory events [query]`
				if (sub === "events") {
					const q = tokens.slice(1).join(" ").trim();
					if (q) {
						const searchRes = await options.memoryIndexDb.searchEpisodes(q, { limit: 10 });
						if (searchRes.hits.length === 0) {
							notifyOrLog(ctx, `未检索到匹配 "${q}" 的活跃情景卡片。`, "info");
							return;
						}
						const lines = [
							`M2 情景记忆检索结果（共 ${searchRes.hits.length} 条${searchRes.degraded ? ", degraded=fts_only" : ""}）：`,
							...searchRes.hits.map(
								(h) =>
									`  - [${h.id}] ${h.date} (${h.projectLabel ?? "通用"}, score=${h.finalScore}) ${h.topic}: ${h.summary}`,
							),
						];
						notifyOrLog(ctx, lines.join("\n"), "info");
						return;
					}

					const cards = options.memoryIndexDb.listCards({ includeInactive: false }).slice(0, 15);
					if (cards.length === 0) {
						notifyOrLog(ctx, "当前暂无活跃 M2 情景卡片。", "info");
						return;
					}
					const lines = [
						`近期活跃 M2 情景卡片（显示前 ${cards.length} 条）：`,
						...cards.map(
							(c) =>
								`  - [${c.rootId}] ${c.updatedAt.slice(0, 10)} (${c.projectLabel ?? "通用"}, 待办:${c.openLoops.length}) ${c.topic}: ${c.summary}`,
						),
					];
					notifyOrLog(ctx, lines.join("\n"), "info");
					return;
				}

				// 11. M2 `/memory forget <evt_id>`
				if (sub === "forget") {
					const evtId = tokens[1]?.trim();
					if (!evtId) {
						notifyOrLog(ctx, "用法：/memory forget <evt_id>", "warning");
						return;
					}
					options.writerLock.assertWriterOrThrow();
					const existing = options.memoryIndexDb.getCard(evtId);
					if (!existing || existing.status !== "active") {
						notifyOrLog(ctx, `未找到活跃的情景卡片根 ID "${evtId}"。`, "warning");
						return;
					}
					const tomb = options.eventStore.appendDeleteTombstone(evtId, "user_forget");
					options.memoryIndexDb.applyEvent(tomb.event);
					if (enableGit) {
						commitKnowledgePaths(options.knowledgeDir, [tomb.filePath], `chore(memory): forget ${evtId}`);
					}
					notifyOrLog(
						ctx,
						`已向当月事件流追加 DELETE 墓碑并即时屏蔽卡片 [${evtId}]（历史 JSONL 保持 Append-Only 不可变；当前会话静态前缀不改写，下个会话自动移出 TOC）。`,
						"info",
					);
					return;
				}

				// 12. M2 `/memory flush`
				if (sub === "flush") {
					if (!control.isEnabled()) {
						notifyOrLog(ctx, "当前处于 /memory off 状态，请先执行 /memory on 后再手动蒸馏。", "warning");
						return;
					}
					const sessionId = ctx.sessionManager.getSessionId();
					const enq = options.distillCoordinator.enqueueSessionBranchSlices(
						sessionId,
						ctx.sessionManager.getBranch(),
					);
					const drained = await options.distillCoordinator.drainQueue();
					notifyOrLog(
						ctx,
						`手动蒸馏完成：新入队 M1=${enq.m1JobsEnqueued}, M2=${enq.m2JobsEnqueued}；已消费成功=${drained.processedDone}, 延迟退避=${drained.deferredRateLimitOrYield}, 失败=${drained.failedBusiness}。`,
						"info",
					);
					return;
				}

				// 13. M1+M2 `/memory retry-failed [--clear]`
				if (sub === "retry-failed") {
					if (tokens.includes("--clear")) {
						const cleared = options.stateDb.clearFailedDistillJobs();
						notifyOrLog(ctx, `已清理 ${cleared} 条 failed 死信蒸馏任务。`, "info");
						return;
					}
					const failedList = options.stateDb.listDistillJobs({ status: "failed" });
					if (failedList.length === 0) {
						notifyOrLog(ctx, "当前 distill_jobs 队列中没有 failed 死信任务。", "info");
						return;
					}
					const resetCount = options.stateDb.retryFailedDistillJobs();
					const drained = await options.distillCoordinator.drainQueue();
					notifyOrLog(
						ctx,
						`已重置 ${resetCount} 条死信任务并触发重跑（本次完成=${drained.processedDone}, 仍失败=${drained.failedBusiness}；传 --clear 可直接清理死信）。`,
						"info",
					);
					return;
				}

				notifyOrLog(
					ctx,
					"未知子命令。可用：/memory list [--suppressed] | show | add | edit | delete | lock | unlock | undo [id|list] | unsuppress <id> | events [query] | forget <evt_id> | flush | retry-failed [--clear] | off | on",
					"warning",
				);
			} catch (error) {
				const msg = error instanceof AssistantError ? `[${error.code}] ${error.message}` : String(error);
				notifyOrLog(ctx, msg, "error");
			}
		},
	});

	return control;
}

function splitContentAndScopeFlag(raw: string): { content: string; scope?: string } {
	const idx = raw.indexOf("--scope ");
	if (idx < 0) {
		return { content: raw.trim() };
	}
	return {
		content: raw.slice(0, idx).trim(),
		scope: raw.slice(idx + "--scope ".length).trim() || undefined,
	};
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
