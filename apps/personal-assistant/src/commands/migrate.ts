// /migrate command for backup-first, rollback-capable schema_version migration (PA-NFR-03).

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { AssistantRuntime } from "../extension.ts";
import {
	CURRENT_SCHEMA_VERSIONS,
	checkSchemaVersion,
	type SchemaEntityKind,
	SchemaVersionError,
} from "../runtime/schema-version.ts";
import type { WorkspacePaths } from "../workspace.ts";

export interface MigrationItemResult {
	filePath: string;
	entity: SchemaEntityKind;
	fromVersion: number;
	toVersion: number;
	action: "migrated" | "already_current" | "blocked_future_version";
	message?: string;
}

export interface MigrationReport {
	dryRun: boolean;
	backupDir: string;
	items: MigrationItemResult[];
	migratedCount: number;
	blockedCount: number;
	summary: string;
}

/** Scan workspace persisted files, back up before mutating, and upgrade outdated schema_version records. */
export function migrateWorkspaceData(
	workspace: WorkspacePaths,
	options: { dryRun?: boolean; now?: Date } = {},
): MigrationReport {
	const dryRun = Boolean(options.dryRun);
	const ts = (options.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
	const backupDir = join(workspace.backupsDir, `migrate-${ts}`);
	const items: MigrationItemResult[] = [];

	const backupFile = (absPath: string) => {
		if (dryRun) return;
		const rel = relative(workspace.root, absPath);
		const dest = join(backupDir, rel);
		mkdirSync(dirname(dest), { recursive: true });
		copyFileSync(absPath, dest);
	};

	// 1. Profile YAML cards
	if (existsSync(workspace.profileDir)) {
		for (const name of readdirSync(workspace.profileDir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))) {
			const full = join(workspace.profileDir, name);
			const parsed = parseYaml(readFileSync(full, "utf8")) as Record<string, unknown> | undefined;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
			const found = typeof parsed.schema_version === "number" ? parsed.schema_version : 1;
			try {
				const check = checkSchemaVersion("profile", found);
				if (check.status === "needs_migration") {
					if (!dryRun) {
						backupFile(full);
						parsed.schema_version = CURRENT_SCHEMA_VERSIONS.profile;
						writeFileSync(full, stringifyYaml(parsed), "utf8");
					}
					items.push({
						filePath: full,
						entity: "profile",
						fromVersion: found,
						toVersion: CURRENT_SCHEMA_VERSIONS.profile,
						action: "migrated",
					});
				} else {
					items.push({
						filePath: full,
						entity: "profile",
						fromVersion: found,
						toVersion: found,
						action: "already_current",
					});
				}
			} catch (error) {
				if (error instanceof SchemaVersionError) {
					items.push({
						filePath: full,
						entity: "profile",
						fromVersion: found,
						toVersion: CURRENT_SCHEMA_VERSIONS.profile,
						action: "blocked_future_version",
						message: error.message,
					});
				}
			}
		}
	}

	// 2. JSONL files (events, traces, hitl-audit)
	const jsonlTargets: Array<{ dir: string; entity: SchemaEntityKind; exactFile?: string }> = [
		{ dir: workspace.eventsDir, entity: "events" },
		{ dir: workspace.tracesDir, entity: "trace" },
		{ dir: workspace.feedbackDir, entity: "approval", exactFile: "hitl-audit.jsonl" },
	];
	for (const target of jsonlTargets) {
		if (!existsSync(target.dir)) continue;
		const files = target.exactFile
			? existsSync(join(target.dir, target.exactFile))
				? [target.exactFile]
				: []
			: readdirSync(target.dir).filter((f) => f.endsWith(".jsonl"));

		for (const file of files) {
			const full = join(target.dir, file);
			const rawLines = readFileSync(full, "utf8")
				.split(/\r?\n/)
				.filter((l) => l.trim().length > 0);
			let minVersion = CURRENT_SCHEMA_VERSIONS[target.entity];
			let blockedMsg: string | undefined;
			let needsWrite = false;
			const updatedLines: string[] = [];

			for (const line of rawLines) {
				try {
					const obj = JSON.parse(line) as Record<string, unknown>;
					const found = typeof obj.schema_version === "number" ? obj.schema_version : 1;
					minVersion = Math.min(minVersion, found);
					const check = checkSchemaVersion(target.entity, found);
					if (check.status === "needs_migration") {
						obj.schema_version = CURRENT_SCHEMA_VERSIONS[target.entity];
						needsWrite = true;
					}
					updatedLines.push(JSON.stringify(obj));
				} catch (error) {
					if (error instanceof SchemaVersionError) {
						blockedMsg = error.message;
						break;
					}
					updatedLines.push(line);
				}
			}

			if (blockedMsg) {
				items.push({
					filePath: full,
					entity: target.entity,
					fromVersion: minVersion,
					toVersion: CURRENT_SCHEMA_VERSIONS[target.entity],
					action: "blocked_future_version",
					message: blockedMsg,
				});
			} else if (needsWrite) {
				if (!dryRun) {
					backupFile(full);
					writeFileSync(full, `${updatedLines.join("\n")}\n`, "utf8");
				}
				items.push({
					filePath: full,
					entity: target.entity,
					fromVersion: minVersion,
					toVersion: CURRENT_SCHEMA_VERSIONS[target.entity],
					action: "migrated",
				});
			} else if (rawLines.length > 0) {
				items.push({
					filePath: full,
					entity: target.entity,
					fromVersion: CURRENT_SCHEMA_VERSIONS[target.entity],
					toVersion: CURRENT_SCHEMA_VERSIONS[target.entity],
					action: "already_current",
				});
			}
		}
	}

	// 3. TaskRun Checkpoints & index manifest.json
	const jsonTargets: Array<{ filePath: string; entity: SchemaEntityKind }> = [];
	const checkpointsDir = join(workspace.root, ".pi", "task-checkpoints");
	if (existsSync(checkpointsDir)) {
		for (const file of readdirSync(checkpointsDir).filter((f) => f.endsWith(".json"))) {
			jsonTargets.push({ filePath: join(checkpointsDir, file), entity: "checkpoint" });
		}
	}
	if (existsSync(workspace.manifestPath)) {
		jsonTargets.push({ filePath: workspace.manifestPath, entity: "index_manifest" });
	}

	for (const jt of jsonTargets) {
		const obj = JSON.parse(readFileSync(jt.filePath, "utf8")) as Record<string, unknown>;
		const found =
			typeof obj.schema_version === "number"
				? obj.schema_version
				: typeof obj.version === "number"
					? obj.version
					: 1;
		try {
			const check = checkSchemaVersion(jt.entity, found);
			if (check.status === "needs_migration") {
				if (!dryRun) {
					backupFile(jt.filePath);
					obj.schema_version = CURRENT_SCHEMA_VERSIONS[jt.entity];
					writeFileSync(jt.filePath, JSON.stringify(obj, null, 2), "utf8");
				}
				items.push({
					filePath: jt.filePath,
					entity: jt.entity,
					fromVersion: found,
					toVersion: CURRENT_SCHEMA_VERSIONS[jt.entity],
					action: "migrated",
				});
			} else {
				items.push({
					filePath: jt.filePath,
					entity: jt.entity,
					fromVersion: found,
					toVersion: found,
					action: "already_current",
				});
			}
		} catch (error) {
			if (error instanceof SchemaVersionError) {
				items.push({
					filePath: jt.filePath,
					entity: jt.entity,
					fromVersion: found,
					toVersion: CURRENT_SCHEMA_VERSIONS[jt.entity],
					action: "blocked_future_version",
					message: error.message,
				});
			}
		}
	}

	const migratedCount = items.filter((i) => i.action === "migrated").length;
	const blockedCount = items.filter((i) => i.action === "blocked_future_version").length;
	const summary = dryRun
		? `[Dry-Run] 检测到 ${migratedCount} 个待迁移文件，${blockedCount} 个高于当前版本的受阻文件。`
		: `迁移完成：已升级 ${migratedCount} 个文件（回滚备份位于 ${backupDir}），${blockedCount} 个高于当前版本的受阻文件。`;

	return { dryRun, backupDir, items, migratedCount, blockedCount, summary };
}

/** Register /migrate [--dry-run] command onto pi's ExtensionAPI. */
export function attachMigrateCommand(pi: ExtensionAPI, runtime: AssistantRuntime): void {
	pi.registerCommand("migrate", {
		description: "带自动备份的持久化数据 schema_version 升级迁移（支持 --dry-run）",
		handler: async (args, ctx) => {
			const dryRun = args.includes("--dry-run");
			const report = migrateWorkspaceData(runtime.workspace, { dryRun });
			if (ctx.hasUI) {
				ctx.ui.notify(report.summary, report.blockedCount > 0 ? "warning" : "info");
			} else {
				console.log(report.summary);
			}
		},
	});
}
