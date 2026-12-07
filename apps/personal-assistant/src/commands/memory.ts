// User memory control command (/memory list|show|edit|delete|off|on) (PA-MEM-02, MEM-005).
// Turning memory off disables both <user_profile> injection and automatic session event appends.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantRuntime } from "../extension.ts";
import type { EventStore } from "../memory/event-store.ts";
import type { ProfileStore } from "../memory/profile-store.ts";
import { SecretGuardError } from "../memory/secret-guard.ts";

export interface MemoryControlState {
	version: 1;
	globalEnabled: boolean;
	sessionOverrides: Record<string, boolean>;
	updatedAt: string;
}

/** Persistent global/session memory toggle store under .pi/memory-control.json. */
export class MemoryControlStore {
	private readonly statePath: string;

	constructor(statePath: string) {
		this.statePath = statePath;
	}

	/** Load current memory control state (defaults to enabled). */
	load(): MemoryControlState {
		if (!existsSync(this.statePath)) {
			return {
				version: 1,
				globalEnabled: true,
				sessionOverrides: {},
				updatedAt: new Date().toISOString(),
			};
		}
		try {
			const parsed = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<MemoryControlState>;
			return {
				version: 1,
				globalEnabled: typeof parsed.globalEnabled === "boolean" ? parsed.globalEnabled : true,
				sessionOverrides:
					parsed.sessionOverrides && typeof parsed.sessionOverrides === "object" ? parsed.sessionOverrides : {},
				updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
			};
		} catch {
			return {
				version: 1,
				globalEnabled: true,
				sessionOverrides: {},
				updatedAt: new Date().toISOString(),
			};
		}
	}

	/** Check whether memory injection and automatic writing are enabled for the given session. */
	isEnabled(sessionId?: string): boolean {
		const state = this.load();
		if (sessionId && typeof state.sessionOverrides[sessionId] === "boolean") {
			return state.sessionOverrides[sessionId];
		}
		return state.globalEnabled;
	}

	/** Enable or disable memory globally. */
	setGlobalEnabled(enabled: boolean): MemoryControlState {
		const state = this.load();
		state.globalEnabled = enabled;
		state.updatedAt = new Date().toISOString();
		this.save(state);
		return state;
	}

	/** Enable or disable memory for a specific session. */
	setSessionEnabled(sessionId: string, enabled: boolean): MemoryControlState {
		const state = this.load();
		state.sessionOverrides[sessionId] = enabled;
		state.updatedAt = new Date().toISOString();
		this.save(state);
		return state;
	}

	private save(state: MemoryControlState): void {
		mkdirSync(dirname(this.statePath), { recursive: true });
		writeFileSync(this.statePath, JSON.stringify(state, null, 2), "utf8");
	}
}

/** Register /memory list|show|edit|delete|off|on command onto pi's ExtensionAPI. */
export function attachMemoryCommand(
	pi: ExtensionAPI,
	runtime: AssistantRuntime,
	profileStore: ProfileStore,
	eventStore: EventStore,
	controlStore?: MemoryControlStore,
): MemoryControlStore {
	const store = controlStore ?? new MemoryControlStore(join(runtime.workspace.root, ".pi", "memory-control.json"));

	pi.registerCommand("memory", {
		description:
			"用户记忆控制：/memory list [profile|events] | show <id> | edit <id> <新值> | delete <id> | off [--session] | on [--session]",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "list").toLowerCase();
			const sessionId = ctx.sessionManager.getSessionId();

			if (sub === "off" || sub === "on") {
				const enabled = sub === "on";
				const sessionOnly = parts.includes("--session");
				if (sessionOnly) {
					store.setSessionEnabled(sessionId, enabled);
					notifyOrLog(
						ctx,
						enabled
							? `已为当前会话 (${sessionId}) 开启记忆功能。`
							: `已为当前会话 (${sessionId}) 关闭记忆功能（不注入 <user_profile>，也不自动追加事件记忆）。`,
						"info",
					);
				} else {
					store.setGlobalEnabled(enabled);
					notifyOrLog(
						ctx,
						enabled
							? "已全局开启记忆功能（后续运行恢复 <user_profile> 注入与会话事件记录）。"
							: "已全局关闭记忆功能（后续运行既不注入 <user_profile>，也不自动追加新事件记忆）。",
						"info",
					);
				}
				return;
			}

			if (sub === "list") {
				const scope = parts[1]?.toLowerCase() ?? "all";
				const lines: string[] = [`记忆状态：${store.isEnabled(sessionId) ? "开启 (ON)" : "关闭 (OFF)"}`];
				if (scope === "all" || scope === "profile") {
					const cards = profileStore.listCards();
					lines.push(`Layer 1 偏好卡片 (${cards.length}):`);
					for (const card of cards) {
						lines.push(`- ${card.id} [${card.status}/${card.confidence}] ${card.key}: ${card.value}`);
					}
				}
				if (scope === "all" || scope === "events") {
					const events = eventStore.loadAnnotated();
					lines.push(`Layer 2 情景事件 (${events.length}):`);
					for (const item of events.slice(-15)) {
						const tag = item.supersededBy ? ` ${item.supersededBy.annotation}` : "";
						lines.push(`- ${item.event.id} (${item.event.timestamp.slice(0, 10)}) ${item.event.topic}${tag}`);
					}
				}
				notifyOrLog(ctx, lines.join("\n"), "info");
				return;
			}

			if (sub === "show") {
				const id = parts[1];
				if (!id) {
					notifyOrLog(ctx, "用法：/memory show <id>", "warning");
					return;
				}
				const card = profileStore.getCard(id);
				if (card) {
					notifyOrLog(ctx, JSON.stringify(card, null, 2), "info");
					return;
				}
				const evt = eventStore.loadAnnotated().find((e) => e.event.id === id);
				if (evt) {
					notifyOrLog(ctx, JSON.stringify(evt, null, 2), "info");
					return;
				}
				notifyOrLog(ctx, `未找到记忆条目 "${id}"。`, "warning");
				return;
			}

			if (sub === "edit") {
				const id = parts[1];
				const newValue = parts.slice(2).join(" ").trim();
				if (!id || !newValue) {
					notifyOrLog(ctx, "用法：/memory edit <profile-id> <新值>", "warning");
					return;
				}
				try {
					const updated = profileStore.updateCardValue(id, newValue);
					if (!updated) {
						notifyOrLog(ctx, `未找到可编辑的偏好卡片 "${id}"。`, "warning");
						return;
					}
					notifyOrLog(ctx, `已更新偏好卡片 ${id} -> ${updated.value}`, "info");
				} catch (error) {
					if (error instanceof SecretGuardError) {
						notifyOrLog(ctx, error.message, "error");
						return;
					}
					throw error;
				}
				return;
			}

			if (sub === "delete") {
				const id = parts[1];
				if (!id) {
					notifyOrLog(ctx, "用法：/memory delete <profile-id>", "warning");
					return;
				}
				const deleted = profileStore.deleteCard(id);
				if (!deleted) {
					notifyOrLog(
						ctx,
						`未找到偏好卡片 "${id}"（注：Layer 2 事件日志为 ADD-only 不可篡改历史，可通过 supersedes 追加覆盖）。`,
						"warning",
					);
					return;
				}
				notifyOrLog(ctx, `已删除偏好卡片 "${id}"。`, "info");
				return;
			}

			notifyOrLog(
				ctx,
				"未知子命令。可用：/memory list [profile|events] | show <id> | edit <id> <新值> | delete <id> | off [--session] | on [--session]",
				"warning",
			);
		},
	});

	return store;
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
