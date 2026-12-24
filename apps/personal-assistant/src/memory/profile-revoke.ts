// 1A Minimal delete-only `profile_revoke` tool for instant in-conversation preference revocation,
// with tainted / untrustedExternalInput Layer-3 confirmation guard against prompt injection (PA-MEM-06).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { AssistantError } from "../errors.ts";
import type { StateDatabase } from "../runtime/state-db.ts";
import type { ProfileMerger } from "./profile-merger.ts";
import {
	isProfileSlotKey,
	normalizeProfileComparisonText,
	PROFILE_SLOT_KEYS,
	type ProfileItem,
	type ProfileStore,
} from "./profile-store.ts";

const ProfileRevokeParams = Type.Object({
	slot_key: Type.Optional(
		Type.Union(
			PROFILE_SLOT_KEYS.map((k) => Type.Literal(k)),
			{
				description:
					"可选限定画像槽位（identity_role | domain_tools | output_preference | hard_constraints | active_goals | unclassified_facts）",
			},
		),
	),
	item_id: Type.Optional(Type.String({ description: "已知精确条目 ID（如 pref-01J...），精准命中时直接删除" })),
	keyword: Type.Optional(
		Type.String({ description: "用户要求撤回的偏好关键词（模糊命中多条时返回候选供用户确认，绝不批量误删）" }),
	),
	reason: Type.String({ description: "用户撤回该偏好的简短原因说明" }),
});

export interface AttachProfileRevokeOptions {
	profileStore: ProfileStore;
	profileMerger: ProfileMerger;
	stateDb: StateDatabase;
	isCurrentTurnTaintedOrUntrusted?: () => boolean;
}

/** Find matching profile items for `profile_revoke` by exact `item_id` or normalized `keyword` + optional `slot_key`. */
export function findRevokeCandidates(
	profileStore: ProfileStore,
	query: { slotKey?: string; itemId?: string; keyword?: string },
): ProfileItem[] {
	if (query.itemId?.trim()) {
		const exact = profileStore.getItemById(query.itemId.trim());
		return exact ? [exact] : [];
	}

	const slotFilter = isProfileSlotKey(query.slotKey) ? query.slotKey : undefined;
	const pool = profileStore.listItems(slotFilter);
	const kw = (query.keyword ?? "").trim();
	if (!kw) return [];

	const normKw = normalizeProfileComparisonText(kw);
	const rawLow = kw.toLowerCase();
	return pool.filter((item) => {
		if (item.content.toLowerCase().includes(rawLow) || item.scope.toLowerCase().includes(rawLow)) {
			return true;
		}
		return normKw.length >= 2 && normalizeProfileComparisonText(item.content).includes(normKw);
	});
}

/**
 * Register the 1A delete-only `profile_revoke` tool onto pi's ExtensionAPI:
 * - Returns disabled message when `/memory off` is active
 * - Escalates to Layer 3 human approval (`ctx.ui.select`) whenever `TaskRun.tainted` or `untrustedExternalInput === true`!
 * - Single hit -> synchronous delete + `suppressed.yaml (user_revoked)` + candidate cleanup + `profile_mutations`
 * - Multiple hits -> returns candidate list asking user to confirm exact `item_id`!
 */
export function attachProfileRevokeTool(pi: ExtensionAPI, options: AttachProfileRevokeOptions): void {
	pi.registerTool({
		name: "profile_revoke",
		label: "Revoke User Profile Item",
		description:
			"只删不写的画像即时撤回工具：当用户明确要求“别记这个 / 删除之前记住的某条偏好”时调用。精准命中单条立即撤回并写入抑制表；命中多条时返回列表供用户确认。",
		promptSnippet: "响应用户“别记这个/删掉某条偏好”指令同步撤回画像条目（只删不写）",
		executionMode: "sequential",
		parameters: ProfileRevokeParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!options.stateDb.isMemoryEnabled()) {
				return {
					content: [
						{
							type: "text",
							text: "记忆功能已关闭（/memory off）；如需手动管理已有画像请执行 /memory list 或 /memory delete。",
						},
					],
					details: { disabled: true },
				};
			}

			if (!params.item_id?.trim() && !params.keyword?.trim()) {
				return {
					content: [{ type: "text", text: "请至少提供 item_id 或 keyword 以定位要撤回的画像条目。" }],
					details: { error: "missing_selector" },
				};
			}

			const matches = findRevokeCandidates(options.profileStore, {
				slotKey: params.slot_key,
				itemId: params.item_id,
				keyword: params.keyword,
			});

			if (matches.length === 0) {
				return {
					content: [{ type: "text", text: "未在核心用户画像中找到匹配的偏好条目（无需删除）。" }],
					details: { count: 0 },
				};
			}

			if (matches.length > 1) {
				const listLines = matches.map(
					(m, i) => `${i + 1}. [${m.item_id}] (${m.slot_key}) ${m.content} (scope: ${m.scope})`,
				);
				return {
					content: [
						{
							type: "text",
							text: `匹配到 ${matches.length} 条相关画像条目，为防误删未直接批量移除。请向用户确认具体条目后传入精确 item_id：\n${listLines.join("\n")}`,
						},
					],
					details: { count: matches.length, ambiguousCandidates: matches.map((m) => m.item_id) },
				};
			}

			const target = matches[0]!;
			const requiresApproval = options.isCurrentTurnTaintedOrUntrusted
				? options.isCurrentTurnTaintedOrUntrusted()
				: false;

			if (requiresApproval) {
				if (!ctx.hasUI) {
					throw new AssistantError(
						"SECURITY_BLOCKED",
						"当前运行包含不可信外部输入（tainted / untrustedExternalInput），非交互模式下已按层 3 Fail-Closed 阻断 profile_revoke。",
					);
				}
				const decision = await ctx.ui.select(
					`[层 3 防注入确认] 当前轮次曾读入外部内容，请确认是否本人要求撤回画像条目：[${target.item_id}] ${target.content}？`,
					["确认撤回并加入抑制表", "拒绝（保留该画像）"],
				);
				if (decision !== "确认撤回并加入抑制表") {
					return {
						content: [{ type: "text", text: "用户已拒绝在涉外上下文中撤回该画像条目。" }],
						details: { rejected: true, itemId: target.item_id },
					};
				}
			}

			const deletedRes = await options.profileMerger.deleteItemWithSuppression(target.item_id, "user_revoked");

			return {
				content: [
					{
						type: "text",
						text: `已同步撤回画像条目 [${deletedRes.deleted.item_id}] "${deletedRes.deleted.content}"，并写入抑制表 [${deletedRes.suppressed.id}] 防止后台再次写回（注：当前会话已冻结的静态前缀不改写，下个会话自动移除）。`,
					},
				],
				details: {
					revokedItemId: deletedRes.deleted.item_id,
					suppressedId: deletedRes.suppressed.id,
					mutationId: deletedRes.mutation.mutationId,
				},
			};
		},
	});
}
