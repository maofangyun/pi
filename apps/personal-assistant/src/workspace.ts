// Four-zone workspace directory architecture (evidence / knowledge[Git main] / state / index)
// and path-scoped Git commit helper with .git/index.lock retry (Sections 3.1, 3.4, 3.5).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { WorkspaceConfig } from "./config.ts";
import { AssistantError } from "./errors.ts";
import { stripCredentialsFromEnv } from "./secrets/credential-store.ts";

export interface WorkspacePaths {
	root: string;
	workspaceConfigFile: string;
	// 1. evidence/ (outside Git; append-only / read-only raw evidence)
	evidenceDir: string;
	sessionsDir: string;
	rawDocsDir: string;
	/** Legacy alias pointing to rawDocsDir for downstream M4-M9 files */
	rawPdfsDir: string;
	parsedCacheDir: string;
	artifactsDir: string;
	tracesDir: string;
	feedbackDir: string;
	// 2. knowledge/ (single Git repo on `main` branch)
	knowledgeDir: string;
	memoryDir: string;
	profileDir: string;
	profileArchiveDir: string;
	suppressedFile: string;
	eventsDir: string;
	experienceDir: string;
	promptsDir: string;
	skillsDir: string;
	notesDir: string;
	notesIndexFile: string;
	// 3. state/ (outside Git; multi-instance coordination, WAL state.sqlite, cwd backups)
	stateDir: string;
	writerLockFile: string;
	stateDbPath: string;
	backupsDir: string;
	backupBlobsDir: string;
	// 4. index/ (outside Git; 100% pure derived SQLite + sqlite-vec indexes)
	indexDir: string;
	knowledgeDbPath: string;
	memoryIndexDbPath: string;
}

export interface InitWorkspaceResult {
	paths: WorkspacePaths;
	createdDirs: string[];
	gitInitialized: boolean;
	gitBranch: string | undefined;
	gitAvailable: boolean;
	localIdentityConfigured: boolean;
}

export const AUTO_INDEX_START_MARKER = "<!-- auto-index:start -->";
export const AUTO_INDEX_END_MARKER = "<!-- auto-index:end -->";

const KNOWLEDGE_GITIGNORE_CONTENT = [
	"# Personal assistant knowledge repository standard ignore list",
	".obsidian/",
	".DS_Store",
	"Thumbs.db",
	"*.lock",
	"*.swp",
	"*.swo",
	"~$*",
	"*.tmp",
	"",
].join("\n");

const INITIAL_SUPPRESSED_YAML = ["schema_version: 1", "suppressed_items: []", ""].join("\n");

const INITIAL_NOTES_INDEX_CONTENT = [
	"# 个人知识库目录说明",
	"",
	"> 本区为手写说明，自动维护不会覆盖。",
	"",
	AUTO_INDEX_START_MARKER,
	"<!-- 暂无已索引笔记 -->",
	AUTO_INDEX_END_MARKER,
	"",
].join("\n");

/** Resolve canonical four-zone paths for a given workspace root path or WorkspaceConfig. */
export function resolveWorkspacePaths(workspaceInput: string | WorkspaceConfig): WorkspacePaths {
	const rootDir = typeof workspaceInput === "string" ? workspaceInput : workspaceInput.workspaceDir;
	const root = resolve(rootDir);

	const evidenceDir = join(root, "evidence");
	const rawDocsDir = join(evidenceDir, "raw_docs");

	const knowledgeDir = join(root, "knowledge");
	const memoryDir = join(knowledgeDir, "memory");
	const profileDir = join(memoryDir, "profile");
	const notesDir = join(knowledgeDir, "notes");

	const stateDir = join(root, "state");
	const backupsDir = join(stateDir, "backups");

	const indexDir = join(root, "index");

	return {
		root,
		workspaceConfigFile: join(root, "assistant.config.json"),
		evidenceDir,
		sessionsDir: join(evidenceDir, "sessions"),
		rawDocsDir,
		rawPdfsDir: rawDocsDir,
		parsedCacheDir: join(evidenceDir, "parsed_cache"),
		artifactsDir: join(evidenceDir, "artifacts"),
		tracesDir: join(evidenceDir, "traces"),
		feedbackDir: join(evidenceDir, "feedback"),
		knowledgeDir,
		memoryDir,
		profileDir,
		profileArchiveDir: join(profileDir, "archive"),
		suppressedFile: join(profileDir, "suppressed.yaml"),
		eventsDir: join(memoryDir, "events"),
		experienceDir: join(knowledgeDir, "experience"),
		promptsDir: join(knowledgeDir, "prompts"),
		skillsDir: join(knowledgeDir, "skills"),
		notesDir,
		notesIndexFile: join(notesDir, "_index.md"),
		stateDir,
		writerLockFile: join(stateDir, "writer.lock"),
		stateDbPath: join(stateDir, "state.sqlite"),
		backupsDir,
		backupBlobsDir: join(backupsDir, "blobs"),
		indexDir,
		knowledgeDbPath: join(indexDir, "knowledge.sqlite"),
		memoryIndexDbPath: join(indexDir, "memory_index.sqlite"),
	};
}

/** Idempotently initialize the four-zone directory structure and knowledge/ Git repository on `main`. */
export function initWorkspace(workspaceInput: string | WorkspaceConfig): InitWorkspaceResult {
	const paths = resolveWorkspacePaths(workspaceInput);
	const requiredDirs = [
		paths.root,
		paths.evidenceDir,
		paths.sessionsDir,
		paths.rawDocsDir,
		paths.parsedCacheDir,
		paths.artifactsDir,
		paths.tracesDir,
		paths.feedbackDir,
		paths.knowledgeDir,
		paths.memoryDir,
		paths.profileDir,
		paths.profileArchiveDir,
		paths.eventsDir,
		paths.experienceDir,
		paths.promptsDir,
		paths.skillsDir,
		paths.notesDir,
		paths.stateDir,
		paths.backupsDir,
		paths.backupBlobsDir,
		paths.indexDir,
	];

	const createdDirs: string[] = [];
	for (const dir of requiredDirs) {
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
			createdDirs.push(dir);
		}
	}

	writeFileIfMissing(join(paths.knowledgeDir, ".gitignore"), KNOWLEDGE_GITIGNORE_CONTENT);
	writeFileIfMissing(paths.suppressedFile, INITIAL_SUPPRESSED_YAML);
	writeFileIfMissing(paths.notesIndexFile, INITIAL_NOTES_INDEX_CONTENT);

	const gitInfo = ensureKnowledgeGitRepo(paths.knowledgeDir);

	return {
		paths,
		createdDirs,
		gitInitialized: gitInfo.gitInitialized,
		gitBranch: gitInfo.gitBranch,
		gitAvailable: gitInfo.gitAvailable,
		localIdentityConfigured: gitInfo.localIdentityConfigured,
	};
}

/**
 * Commit exact relative or absolute paths inside `knowledge/` on `main` without `git add -A`.
 * Retries up to 3 times on `.git/index.lock` contention before throwing `LOCK_TIMEOUT`.
 */
export function commitKnowledgePaths(
	knowledgeDir: string,
	targetPaths: readonly string[],
	commitMessage: string,
): { committed: boolean; commitSha?: string } {
	if (targetPaths.length === 0) {
		return { committed: false };
	}
	const gitDir = join(knowledgeDir, ".git");
	if (!existsSync(gitDir)) {
		return { committed: false };
	}

	const relPaths: string[] = [];
	for (const p of targetPaths) {
		const abs = resolve(knowledgeDir, p);
		const rel = relative(knowledgeDir, abs).replace(/\\/g, "/");
		if (rel.startsWith("..") || rel.includes(":")) {
			throw new AssistantError("PATH_OUT_OF_BOUNDS", `Git 提交路径越出 knowledge/ 仓库边界：${p}`);
		}
		if (rel.length > 0 && !relPaths.includes(rel)) {
			relPaths.push(rel);
		}
	}
	if (relPaths.length === 0) {
		return { committed: false };
	}

	const maxAttempts = 3;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			ensureLocalGitIdentityIfMissing(knowledgeDir);
			runGit(knowledgeDir, ["add", "--", ...relPaths]);
			const staged = runGit(knowledgeDir, ["diff", "--cached", "--name-only", "--", ...relPaths]).trim();
			if (!staged) {
				return { committed: false };
			}
			runGit(knowledgeDir, ["commit", "-m", commitMessage, "--", ...relPaths]);
			const sha = runGit(knowledgeDir, ["rev-parse", "HEAD"]).trim();
			return { committed: true, commitSha: sha };
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			const isIndexLock = /index\.lock|Unable to create.*lock/i.test(msg);
			if (isIndexLock) {
				if (attempt < maxAttempts) {
					sleepSync(80 * attempt);
					continue;
				}
				throw new AssistantError(
					"LOCK_TIMEOUT",
					`knowledge/ Git 索引锁 (.git/index.lock) 连续 ${maxAttempts} 次退避重试后仍被占用，本次提交已延后。`,
					{ cause: error },
				);
			}
			throw new AssistantError("GIT_ERROR", `knowledge/ Git 提交失败：${msg}`, { cause: error });
		}
	}

	return { committed: false };
}

function writeFileIfMissing(filePath: string, content: string): void {
	if (!existsSync(filePath)) {
		writeFileSync(filePath, content, "utf8");
	}
}

function ensureKnowledgeGitRepo(knowledgeDir: string): {
	gitInitialized: boolean;
	gitBranch: string | undefined;
	gitAvailable: boolean;
	localIdentityConfigured: boolean;
} {
	try {
		runGit(knowledgeDir, ["--version"]);
	} catch {
		return {
			gitInitialized: false,
			gitBranch: undefined,
			gitAvailable: false,
			localIdentityConfigured: false,
		};
	}

	const gitDir = join(knowledgeDir, ".git");
	let gitInitialized = false;

	if (!existsSync(gitDir)) {
		try {
			runGit(knowledgeDir, ["init", "-b", "main"]);
		} catch {
			runGit(knowledgeDir, ["init"]);
			try {
				runGit(knowledgeDir, ["symbolic-ref", "HEAD", "refs/heads/main"]);
			} catch {
				// Ignore on older git binaries
			}
		}
		gitInitialized = true;
	}

	const localIdentityConfigured = ensureLocalGitIdentityIfMissing(knowledgeDir);

	if (!hasGitHead(knowledgeDir)) {
		const initialPaths = [".gitignore", "memory/profile/suppressed.yaml", "notes/_index.md"].filter((rel) =>
			existsSync(join(knowledgeDir, rel)),
		);
		if (initialPaths.length > 0) {
			runGit(knowledgeDir, ["add", "--", ...initialPaths]);
		}
		runGit(knowledgeDir, ["commit", "--allow-empty", "-m", "chore: initialize knowledge repository"]);
	}

	return {
		gitInitialized,
		gitBranch: readGitBranch(knowledgeDir),
		gitAvailable: true,
		localIdentityConfigured,
	};
}

/** Configure repository-local default Git identity ONLY when no global/local identity exists. */
export function ensureLocalGitIdentityIfMissing(knowledgeDir: string): boolean {
	let configured = false;
	const existingName = readGitConfigValue(knowledgeDir, "user.name");
	if (!existingName) {
		runGit(knowledgeDir, ["config", "--local", "user.name", "pi-assistant"]);
		configured = true;
	}
	const existingEmail = readGitConfigValue(knowledgeDir, "user.email");
	if (!existingEmail) {
		runGit(knowledgeDir, ["config", "--local", "user.email", "assistant@local"]);
		configured = true;
	}
	return configured;
}

function readGitConfigValue(cwd: string, key: string): string | undefined {
	try {
		const out = runGit(cwd, ["config", "--get", key]).trim();
		return out.length > 0 ? out : undefined;
	} catch {
		return undefined;
	}
}

function hasGitHead(cwd: string): boolean {
	try {
		runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
		return true;
	} catch {
		return false;
	}
}

function readGitBranch(cwd: string): string | undefined {
	try {
		const output = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
		return output.length > 0 ? output : undefined;
	} catch {
		return undefined;
	}
}

function runGit(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: stripCredentialsFromEnv(process.env),
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function sleepSync(ms: number): void {
	if (ms <= 0) return;
	const sab = new SharedArrayBuffer(4);
	const arr = new Int32Array(sab);
	Atomics.wait(arr, 0, 0, ms);
}
