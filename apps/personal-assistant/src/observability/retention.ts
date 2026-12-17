// Configurable retention & cleanup for temporary runtime data (PA-NFR-01, SEC-011, NFR-008).
// Hard-protected: NEVER deletes knowledge/, confirmed profile cards, or user-archived files.

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_RETENTION_CONFIG, type RetentionConfig } from "../config.ts";
import type { AssistantRuntime } from "../extension.ts";
import { isPathWithin } from "../security/path-guard.ts";
import type { WorkspacePaths } from "../workspace.ts";

export interface CleanupOptions {
	retention?: Partial<RetentionConfig>;
	dryRun?: boolean;
	now?: Date;
}

export interface CleanupReport {
	dryRun: boolean;
	deletedFiles: string[];
	skippedProtected: string[];
	reclaimedBytes: number;
	summary: string;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ARCHIVE_MARKER_REGEX = /(?:^|[\\/])(?:archive|archived|exports|pinned)(?:[\\/]|$)|\.keep$/i;

/**
 * Clean expired files from evidence/artifacts/, .pi/backups/, and evidence/traces/ according to retention days.
 * Hard-coded guard ensures knowledge/ and explicitly archived files are never removed.
 */
export function cleanupExpiredRuntimeData(workspace: WorkspacePaths, options: CleanupOptions = {}): CleanupReport {
	const retention: RetentionConfig = {
		artifactsDays: options.retention?.artifactsDays ?? DEFAULT_RETENTION_CONFIG.artifactsDays,
		backupsDays: options.retention?.backupsDays ?? DEFAULT_RETENTION_CONFIG.backupsDays,
		tracesDays: options.retention?.tracesDays ?? DEFAULT_RETENTION_CONFIG.tracesDays,
		diskFreeWarnGb: options.retention?.diskFreeWarnGb ?? DEFAULT_RETENTION_CONFIG.diskFreeWarnGb,
	};
	const dryRun = Boolean(options.dryRun);
	const nowMs = (options.now ?? new Date()).getTime();
	const knowledgeRoot = resolve(workspace.knowledgeDir);

	const targets: Array<{ dir: string; maxAgeDays: number }> = [
		{ dir: workspace.artifactsDir, maxAgeDays: retention.artifactsDays },
		{ dir: workspace.backupsDir, maxAgeDays: retention.backupsDays },
		{ dir: workspace.tracesDir, maxAgeDays: retention.tracesDays },
	];

	const deletedFiles: string[] = [];
	const skippedProtected: string[] = [];
	let reclaimedBytes = 0;

	const walkAndClean = (dir: string, cutoffMs: number) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const fullPath = resolve(join(dir, entry.name));

			// Hard boundary: never delete anything inside knowledge/ or profile/.
			if (isPathWithin(fullPath, knowledgeRoot)) {
				skippedProtected.push(fullPath);
				continue;
			}

			// Protect explicitly archived or pinned files/directories.
			if (ARCHIVE_MARKER_REGEX.test(fullPath)) {
				skippedProtected.push(fullPath);
				continue;
			}

			if (entry.isDirectory()) {
				walkAndClean(fullPath, cutoffMs);
				// Prune empty expired subdirectories (except the top-level target root).
				if (!dryRun && existsSync(fullPath) && readdirSync(fullPath).length === 0) {
					rmSync(fullPath, { recursive: true, force: true });
				}
				continue;
			}

			if (!entry.isFile()) continue;
			const st = statSync(fullPath);
			if (st.mtimeMs < cutoffMs) {
				reclaimedBytes += st.size;
				deletedFiles.push(fullPath);
				if (!dryRun) {
					rmSync(fullPath, { force: true });
				}
			}
		}
	};

	for (const target of targets) {
		const cutoffMs = nowMs - target.maxAgeDays * MS_PER_DAY;
		walkAndClean(target.dir, cutoffMs);
	}

	const actionWord = dryRun ? "预计清理" : "已清理";
	const summary = `${actionWord} ${deletedFiles.length} 个过期临时运行文件（释放 ${reclaimedBytes} bytes），已跳过 ${skippedProtected.length} 个受保护/归档路径，未触碰 knowledge/。`;

	return {
		dryRun,
		deletedFiles,
		skippedProtected,
		reclaimedBytes,
		summary,
	};
}

/** Register the /cleanup [--dry-run] slash command onto pi's ExtensionAPI. */
export function attachRetentionCommand(pi: ExtensionAPI, runtime: AssistantRuntime): void {
	pi.registerCommand("cleanup", {
		description: "按留存期清理过期临时运行数据（artifacts/backups/traces），严禁触碰 knowledge/（支持 --dry-run）",
		handler: async (args, ctx) => {
			const dryRun = args.includes("--dry-run");
			const report = cleanupExpiredRuntimeData(runtime.workspace, {
				retention: runtime.config.retention,
				dryRun,
			});
			if (ctx.hasUI) {
				ctx.ui.notify(report.summary, "info");
			} else {
				console.log(report.summary);
			}
		},
	});
}
