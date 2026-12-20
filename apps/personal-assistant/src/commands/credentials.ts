// /credentials set|list|remove command for DPAPI batch-encrypted API key management (PA-SEC-08).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CredentialStore, CredentialStoreError, validateCredentialRef } from "../secrets/credential-store.ts";

/** Register `/credentials set|list|remove|prune-leaked` onto pi's ExtensionAPI (Hot-Reload immediate, list never echoes values). */
export function attachCredentialsCommand(
	pi: ExtensionAPI,
	store?: CredentialStore,
	options: { onCredentialUpdated?: (ref: string, secret: string) => void } = {},
): CredentialStore {
	const credStore = store ?? new CredentialStore();

	pi.registerCommand("credentials", {
		description: "DPAPI 加密凭证管理：/credentials set <ref> | list | remove <ref>（list 不回显值，变更即时生效）",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "list").toLowerCase();

			if (sub === "list") {
				const list = credStore.list();
				const text =
					list.length === 0
						? `当前未在 DPAPI 凭据库中录入任何凭据（路径：${credStore.getFilePath()}）。使用 /credentials set pi-assistant/deepseek 录入。`
						: [
								`已加密存储的凭据列表（路径：${credStore.getFilePath()}，不回显明文值）：`,
								...list.map((item) => `- ${item.ref} (updatedAt=${item.updatedAt})`),
							].join("\n");
				notifyOrLog(ctx, text, "info");
				return;
			}

			if (sub === "set") {
				const rawRef = parts[1];
				if (!rawRef) {
					notifyOrLog(
						ctx,
						"用法：/credentials set <凭据名称>（例如：/credentials set pi-assistant/deepseek）",
						"warning",
					);
					return;
				}
				let ref: string;
				try {
					ref = validateCredentialRef(rawRef);
				} catch (error) {
					const msg = error instanceof CredentialStoreError ? error.message : String(error);
					notifyOrLog(ctx, msg, "error");
					return;
				}
				let secret = parts.slice(2).join(" ").trim();
				if (!secret) {
					if (!ctx.hasUI) {
						notifyOrLog(ctx, "非交互模式下必须提供凭据值，请在交互终端中录入。", "warning");
						return;
					}
					const entered = await ctx.ui.input(
						`请输入 "${ref}" 对应的 API Key（将经 Windows DPAPI 批量加密保存，不落明文）`,
						"",
					);
					secret = entered?.trim() ?? "";
				}
				if (!secret) {
					notifyOrLog(ctx, "未输入有效密钥，已取消保存。", "warning");
					return;
				}
				try {
					const meta = credStore.set(ref, secret);
					options.onCredentialUpdated?.(meta.ref, secret);
					const backupHint = meta.backedUpCorruptFile
						? `（原无法解密的旧凭据文件已自动备份至 ${meta.backedUpCorruptFile} 并重建）`
						: "";
					notifyOrLog(
						ctx,
						`已将凭据 "${meta.ref}" 经 DPAPI 加密存入 ${credStore.getFilePath()}（Hot-Reload 即时生效）。${backupHint}`,
						"info",
					);
				} catch (error) {
					const msg = error instanceof CredentialStoreError ? error.message : String(error);
					notifyOrLog(ctx, `保存凭据失败：${msg}`, "error");
				}
				return;
			}

			if (sub === "prune-leaked") {
				const count = credStore.pruneSecretLikeRefs();
				notifyOrLog(ctx, count > 0 ? `已清理 ${count} 条疑似明文键名的异常条目。` : "未发现异常条目。", "info");
				return;
			}

			if (sub === "remove") {
				const ref = parts[1];
				if (!ref) {
					notifyOrLog(ctx, "用法：/credentials remove <credentialRef>", "warning");
					return;
				}
				const removed = credStore.remove(ref);
				notifyOrLog(
					ctx,
					removed ? `已移除凭据 "${ref}"（即时生效）。` : `未找到凭据 "${ref}"。`,
					removed ? "info" : "warning",
				);
				return;
			}

			notifyOrLog(ctx, "未知子命令。可用：/credentials set <ref> | list | remove <ref>", "warning");
		},
	});

	return credStore;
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
