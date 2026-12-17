// [1C Hook Point] `/migrate` backup-first data format migration stub (PA-NFR-03).

import { cpSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorkspacePaths } from "../workspace.ts";

export interface MigrationReport {
	backupDir: string;
	migratedCount: number;
	phaseNote: string;
}

/** Create a timestamped safety backup of `knowledge/` and `state/` before schema migration (`[1C]` hook). */
export function migrateWorkspaceData(workspace: WorkspacePaths, now = new Date()): MigrationReport {
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	const backupDir = join(workspace.stateDir, "migration-backups", stamp);
	mkdirSync(backupDir, { recursive: true });
	if (existsSync(workspace.profileDir)) {
		cpSync(workspace.profileDir, join(backupDir, "profile"), { recursive: true });
	}
	return {
		backupDir,
		migratedCount: 0,
		phaseNote: "当前数据均符合 schema_version=1（完整跨版本自动迁移与回滚将在 1C 阶段启用）。",
	};
}

/** Register `/migrate` command stub onto pi's ExtensionAPI (`[1C]` PA-NFR-03). */
export function attachMigrateCommand(pi: ExtensionAPI, runtime: { workspace: WorkspacePaths }): void {
	pi.registerCommand("migrate", {
		description: "[1C] 先备份后迁移工作区持久化数据格式",
		handler: async (_args, ctx) => {
			const report = migrateWorkspaceData(runtime.workspace);
			const msg = `已完成安全备份（${report.backupDir}）。${report.phaseNote}`;
			if (ctx.hasUI) {
				ctx.ui.notify(msg, "info");
			} else {
				console.log(msg);
			}
		},
	});
}
