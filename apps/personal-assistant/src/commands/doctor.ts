// Deterministic `/doctor` & `pi-assistant doctor` Full Health Check & Self-Healing Repair (Section 3.5):
// - Safe diagnostic mode: runs cleanly even when `assistant.config.json` fails schema validation (`CONFIG_INVALID`)
// - Checks all M1-M3 invariants:
//   1. `assistant.config.json` validity & forbidden workspace overrides (`CONFIG_INVALID`)
//   2. DPAPI `credentials.dat` batch decrypt health (`CREDENTIAL_ERROR`) & leftover plaintext env / `~/.pi/agent/auth.json` migration hints
//   3. DeepSeek primary/async & optional Cloud Rerank / `[1B]` Vision / `[1C]` GLM Judge configuration & optional live probe
//   4. Local Ollama direct loopback proxy bypass, `OLLAMA_MAX_LOADED_MODELS >= 2`, and `qwen3-4b` + `bge-m3` readiness (`OLLAMA_UNAVAILABLE`)
//   5. Runtime toolchain: Node `>= 22.19.0`, `Intl.Segmenter("zh-CN")`, `sqlite-vec` load status, `git.exe`, Git Bash, `python3 + pymupdf`, free disk space (`< 2GB` warn)
//   6. Stale `state/writer.lock` detection & cleanup (`LOCK_TIMEOUT` / PID+startedAt check)
//   7. `state/state.sqlite` `PRAGMA integrity_check` + corrupted DB backup & session recovery (`rebuildCorruptedStateDb`) + `distill_jobs` backlog/dead-letter counts
//   8. `index/knowledge.sqlite` & `index/memory_index.sqlite` integrity & `index_meta` signature compatibility
//   9. Static prompt prefix `> 6,000 Tokens` segment breakdown warning
//  10. M1 corrupted YAML slots, protected-item (`user_manual`/`locked`) token overflow, & `experience/*.md` `> 600` chars bloat check
//  11. `knowledge/` Git repo local identity, `.gitignore`, and dirty status distinguishing `knowledge/memory/` (`warn`) vs `knowledge/notes/` (neutral `ok`)
//  12. Docker sandbox vs host-fallback non-isolated network disclosure (`SANDBOX_UNAVAILABLE`).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type AssistantConfig, assertConfigHasNoPlaintextKeys, getAssistantPiAgentDir } from "../config.ts";
import type { StaticPrefixSegmentBreakdown } from "../context/system-prompt.ts";
import type { AssistantError, AssistantErrorCode } from "../errors.ts";
import { MemoryIndexDatabase } from "../memory/memory-index-db.ts";
import { DEFAULT_M1_PROFILE_BUDGET_TOKENS, PROFILE_SLOT_KEYS, ProfileStore } from "../memory/profile-store.ts";
import { KnowledgeDatabase, listWorkspaceExperienceEntries } from "../rag/knowledge-db.ts";
import { detectPythonPymupdfRuntime } from "../rag/parser.ts";
import { openVectorCapableSqlite } from "../rag/sqlite-vec-engine.ts";
import { SharedOllamaClient } from "../runtime/ollama-client.ts";
import { rebuildCorruptedStateDb, StateDatabase } from "../runtime/state-db.ts";
import { isProcessAlive, type WorkspaceWriterLock } from "../runtime/writer-lock.ts";
import { DEFAULT_SANDBOX_IMAGE } from "../sandbox/docker-executor.ts";
import { BUILTIN_PROVIDER_ENV_BLACKLIST, CredentialStore } from "../secrets/credential-store.ts";
import { detectGitBashPath, type GitBashProbeResult } from "../security/host-exec-policy.ts";
import type { ToolGovernanceRegistry } from "../tools/registry-governance.ts";
import type { WorkspacePaths } from "../workspace.ts";
import { describeOutboundDataFlow } from "./setup.ts";

export type DoctorStatus = "ok" | "warn" | "fail" | "unconfigured";

export interface DoctorCheckItem {
	id: string;
	name: string;
	status: DoctorStatus;
	errorCode?: AssistantErrorCode;
	detail: string;
	fixHint?: string;
}

export interface DoctorReport {
	generatedAt: string;
	overallOk: boolean;
	diagnosticFallbackMode: boolean;
	repairedStateDb?: { backupPath: string; recoveredSessions: number };
	cleanedStaleWriterLock?: boolean;
	items: DoctorCheckItem[];
}

export interface DoctorTargetRuntime {
	config: AssistantConfig;
	workspace: WorkspacePaths;
	configDiagnosticError?: AssistantError;
	credentialStore?: CredentialStore;
	ollamaClient?: SharedOllamaClient;
	writerLock?: WorkspaceWriterLock;
	stateDb?: StateDatabase;
	knowledgeDb?: KnowledgeDatabase;
	memoryIndexDb?: MemoryIndexDatabase;
	profileStore?: ProfileStore;
	toolGovernance?: ToolGovernanceRegistry;
	getStaticPrefixBreakdown?: () => StaticPrefixSegmentBreakdown | undefined;
}

export interface RunDoctorOptions {
	env?: NodeJS.ProcessEnv;
	fetchFn?: typeof fetch;
	checkDeepSeekLive?: boolean;
	/** Automatically clean stale `writer.lock` and rebuild corrupted `state.sqlite` (default `false`, enabled via `/doctor --repair`). */
	autoRepair?: boolean;
	ollamaClient?: SharedOllamaClient;
	dockerProbe?: () => { daemonRunning: boolean; imageExists: boolean; error?: string };
	sandboxImage?: string;
	credentialStore?: CredentialStore;
	authJsonPath?: string;
	gitBashProbe?: () => GitBashProbeResult;
	freeDiskBytesOverride?: number;
	toolGovernance?: ToolGovernanceRegistry;
}

const TWO_GIB_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Execute the full M1-M3 deterministic health check suite across all Personal Assistant subsystems.
 */
export async function runDoctorChecks(
	runtime: DoctorTargetRuntime,
	options: RunDoctorOptions = {},
): Promise<DoctorReport> {
	const env = options.env ?? process.env;
	const { config, workspace } = runtime;
	const items: DoctorCheckItem[] = [];
	let repairedStateDb: { backupPath: string; recoveredSessions: number } | undefined;
	let cleanedStaleWriterLock = false;

	// 1. Config File Validity (`CONFIG_INVALID` safe diagnostic mode support!)
	if (runtime.configDiagnosticError) {
		items.push({
			id: "config",
			name: "分层配置文件校验 (assistant.config.json)",
			status: "fail",
			errorCode: "CONFIG_INVALID",
			detail: runtime.configDiagnosticError.message,
			fixHint: runtime.configDiagnosticError.recoveryHint,
		});
	} else {
		let plaintextErr: string | undefined;
		for (const cfgPath of [config.globalConfigPath, config.workspaceConfigPath, config.configPath]) {
			if (cfgPath && existsSync(cfgPath)) {
				try {
					const parsed: unknown = JSON.parse(readFileSync(cfgPath, "utf8"));
					if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
						assertConfigHasNoPlaintextKeys(parsed as Record<string, unknown>, cfgPath);
					}
				} catch (err) {
					plaintextErr = err instanceof Error ? err.message : String(err);
				}
			}
		}
		if (plaintextErr) {
			items.push({
				id: "config",
				name: "分层配置文件校验 (assistant.config.json)",
				status: "fail",
				errorCode: "CONFIG_INVALID",
				detail: plaintextErr,
				fixHint: "请从 assistant.config.json 中移除明文密钥，改用 /credentials set 加密存储。",
			});
		} else {
			items.push({
				id: "config",
				name: "分层配置文件校验 (assistant.config.json)",
				status: "ok",
				detail: `TypeBox Schema 与安全红线校验通过 (workspace=${workspace.root})`,
			});
		}
	}

	// 2. DPAPI Credential Store Health & Leftover Plaintext Env / `auth.json` Migration Check (`PA-SEC-08`)
	const credentialStore =
		options.credentialStore ?? runtime.credentialStore ?? new CredentialStore({ filePath: config.credentialsPath });
	const credHealth = credentialStore.verifyHealth();
	const activeEnvPlaintextKeys = BUILTIN_PROVIDER_ENV_BLACKLIST.filter((k) => Boolean(env[k]?.trim()));
	const defaultAuthJson = options.authJsonPath ?? join(homedir(), ".pi", "agent", "auth.json");
	const isolatedAuthJson = join(getAssistantPiAgentDir(env), "auth.json");
	const hasLegacyAuthJson = existsSync(defaultAuthJson);
	const hasIsolatedAuthJson = existsSync(isolatedAuthJson);

	if (!credHealth.ok) {
		items.push({
			id: "credentials",
			name: "Windows DPAPI 凭据库 (credentials.dat)",
			status: "fail",
			errorCode: "CREDENTIAL_ERROR",
			detail: `DPAPI 单次批量解密失败（${credHealth.failedRefs.map((r) => `${r.ref}: ${r.error}`).join(", ")}）`,
			fixHint: "使用 /credentials set <名称> 重新录入凭据（跨机器/重装系统后旧 DPAPI 密文无法在新机器解密）。",
		});
	} else if (activeEnvPlaintextKeys.length > 0 || hasLegacyAuthJson || hasIsolatedAuthJson) {
		const migrationNotes: string[] = [];
		if (activeEnvPlaintextKeys.length > 0) {
			migrationNotes.push(`宿主环境变量中存在明文 Key (${activeEnvPlaintextKeys.join(", ")})`);
		}
		if (hasIsolatedAuthJson) {
			migrationNotes.push(`检测到隔离目录明文凭据文件 ${isolatedAuthJson}`);
		}
		if (hasLegacyAuthJson) {
			migrationNotes.push(`检测到旧版全局明文文件 ${defaultAuthJson}`);
		}
		items.push({
			id: "credentials",
			name: "Windows DPAPI 凭据库 (credentials.dat)",
			status: "warn",
			detail: `DPAPI 凭据库正常（${credHealth.total} 条），但${migrationNotes.join("；")}`,
			fixHint:
				"建议通过 /credentials set 迁移至 DPAPI 加密存储后清理宿主明文环境变量与 auth.json（子进程执行时会自动剥离上述环境变量）。",
		});
	} else {
		items.push({
			id: "credentials",
			name: "Windows DPAPI 凭据库 (credentials.dat)",
			status: "ok",
			detail: `DPAPI 凭据库健康（已加密存储 ${credHealth.total} 条，隔离 pi-agent 与全局均无残留明文凭据）`,
		});
	}

	// 3. DeepSeek Primary & Async Cloud API + Optional Cloud Rerank / Vision / Judge
	const primaryCfg = config.models.primary;
	const resolvedMain = credentialStore.resolveWithSource({
		credentialRef: primaryCfg.credentialRef,
		fallbackEnvVar: config.models.main.apiKeyEnv,
		provider: primaryCfg.provider,
		env,
		authJsonPath: options.authJsonPath,
	});

	if (!resolvedMain?.value) {
		items.push({
			id: "deepseek",
			name: `主模型与异步模型 (${primaryCfg.provider}/${primaryCfg.modelId})`,
			status: "fail",
			errorCode: "CREDENTIAL_ERROR",
			detail: `未配置 DeepSeek API Key (credentialRef=${primaryCfg.credentialRef})`,
			fixHint: `运行 /credentials set ${primaryCfg.credentialRef} 或运行 /setup 引导加密录入`,
		});
	} else if (options.checkDeepSeekLive) {
		const live = await probeOpenAiModelsEndpoint(primaryCfg.baseUrl, resolvedMain.value, options.fetchFn ?? fetch);
		items.push({
			id: "deepseek",
			name: `主模型与异步模型 (${primaryCfg.provider}/${primaryCfg.modelId})`,
			status: live.ok ? "ok" : "fail",
			...(live.ok ? {} : { errorCode: "MODEL_TIMEOUT" as const }),
			detail: live.ok ? `连通正常 (${live.detail}，来源=${resolvedMain.detail})` : `在线探活失败 (${live.detail})`,
			fixHint: live.ok ? undefined : "请检查网络连通性、baseUrl 或重新执行 /credentials set 更新 Key",
		});
	} else {
		items.push({
			id: "deepseek",
			name: `主模型与异步模型 (${primaryCfg.provider}/${primaryCfg.modelId})`,
			status: "ok",
			detail: `凭据已就绪（来源=${resolvedMain.detail}，thinking=${primaryCfg.thinking}，后台异步=${config.models.asyncCloud.modelId}）`,
		});
	}

	// Optional Cloud Rerank / Vision / GLM Judge
	items.push(
		checkRerankConfig(config, env, credentialStore),
		checkOptionalModel(
			"vision",
			"[1B] 云端视觉与扫描页 OCR",
			config.models.vision,
			env,
			credentialStore,
			options.authJsonPath,
		),
		checkOptionalModel(
			"judge",
			"[1C] 异源评估裁判 (GLM Judge)",
			config.models.judge,
			env,
			credentialStore,
			options.authJsonPath,
		),
	);

	// 4. Local Ollama (loopback proxy bypass + `OLLAMA_MAX_LOADED_MODELS >= 2` + `qwen3-4b` + `bge-m3`)
	const ollama = options.ollamaClient ?? runtime.ollamaClient ?? new SharedOllamaClient(config.models.ollama);
	const ollamaHealth = await ollama.checkHealth(env);
	const ollamaCfg = ollama.getConfig();
	if (!ollamaHealth.reachable) {
		items.push({
			id: "ollama",
			name: `本地 Ollama (${ollamaCfg.baseUrl})`,
			status: "fail",
			errorCode: "OLLAMA_UNAVAILABLE",
			detail: `无法直连本地 Ollama（绕过代理=${ollamaHealth.BypassedProxy}）：${ollamaHealth.error ?? "connection refused"}`,
			fixHint: `启动 ollama serve，设置 OLLAMA_MAX_LOADED_MODELS=2，并执行 ollama pull ${ollamaCfg.sidecarModel} && ollama pull ${ollamaCfg.embeddingModel}`,
		});
	} else {
		const missing: string[] = [];
		if (!ollamaHealth.hasSidecarModel) missing.push(ollamaCfg.sidecarModel);
		if (!ollamaHealth.hasEmbeddingModel) missing.push(ollamaCfg.embeddingModel);
		if (missing.length > 0 || ollamaHealth.maxLoadedModelsEnvOk === false) {
			const issues: string[] = [];
			if (missing.length > 0) issues.push(`缺少模型: ${missing.join(", ")}`);
			if (ollamaHealth.maxLoadedModelsEnvOk === false)
				issues.push("环境变量 OLLAMA_MAX_LOADED_MODELS < 2（双模型并发易反复换入换出显存）");
			items.push({
				id: "ollama",
				name: `本地 Ollama (${ollamaCfg.baseUrl})`,
				status: "warn",
				errorCode: "OLLAMA_UNAVAILABLE",
				detail: `服务在线（本地直连绕过代理=${ollamaHealth.BypassedProxy}），但${issues.join("；")}`,
				fixHint:
					missing.length > 0
						? `${missing.map((m) => `ollama pull ${m}`).join(" && ")}（并建议设置 OLLAMA_MAX_LOADED_MODELS=2）`
						: "建议在 Windows 用户环境变量中设置 OLLAMA_MAX_LOADED_MODELS=2 并重启 Ollama",
			});
		} else {
			items.push({
				id: "ollama",
				name: `本地 Ollama (${ollamaCfg.baseUrl})`,
				status: "ok",
				detail: `直连正常（绕过代理=${ollamaHealth.BypassedProxy}），双模型就绪 (${ollamaCfg.sidecarModel}, ${ollamaCfg.embeddingModel})，OLLAMA_MAX_LOADED_MODELS=${ollamaHealth.maxLoadedModelsEnvOk === true ? ">=2" : "默认(建议显式设>=2)"}`,
			});
		}
	}

	// 5. Runtime Environment: Node >= 22.19.0, Intl.Segmenter("zh-CN"), sqlite-vec, Git, Git Bash, python3+pymupdf, Disk Space >= 2GB
	items.push(checkNodeAndSqliteVec());
	items.push(checkPythonAndGitBash(env, options.gitBashProbe));
	items.push(checkWorkspaceDiskSpace(workspace.root, options.freeDiskBytesOverride));

	// 6. Stale `state/writer.lock` Inspection & Optional Cleanup
	if (existsSync(workspace.writerLockFile)) {
		try {
			const rawLock = JSON.parse(readFileSync(workspace.writerLockFile, "utf8")) as {
				pid?: number;
				startedAt?: string;
			};
			const alive = typeof rawLock.pid === "number" ? isProcessAlive(rawLock.pid, rawLock.startedAt) : false;
			if (!alive) {
				if (options.autoRepair) {
					rmSync(workspace.writerLockFile, { force: true });
					cleanedStaleWriterLock = true;
					items.push({
						id: "writer_lock",
						name: "单写者文件锁 (state/writer.lock)",
						status: "ok",
						detail: `检测到已退出进程残留锁 (pid=${rawLock.pid ?? "unknown"})，已自动清理释放。`,
					});
				} else {
					items.push({
						id: "writer_lock",
						name: "单写者文件锁 (state/writer.lock)",
						status: "warn",
						errorCode: "LOCK_TIMEOUT",
						detail: `检测到僵尸残留锁 (pid=${rawLock.pid ?? "unknown"} 已不存活)，下次启动将自动被动接管或可运行 /doctor --repair 立即清理`,
						fixHint: "运行 /doctor --repair 立即清理失效锁文件",
					});
				}
			} else {
				const isSelf = rawLock.pid === process.pid;
				items.push({
					id: "writer_lock",
					name: "单写者文件锁 (state/writer.lock)",
					status: isSelf ? "ok" : "warn",
					detail: isSelf
						? `当前进程持有写锁 (pid=${rawLock.pid})`
						: `另一存活实例正持有写锁 (pid=${rawLock.pid})，本实例处于只读模式`,
				});
			}
		} catch {
			items.push({
				id: "writer_lock",
				name: "单写者文件锁 (state/writer.lock)",
				status: "warn",
				errorCode: "LOCK_TIMEOUT",
				detail: "writer.lock 文件内容损坏",
				fixHint: "运行 /doctor --repair 清理损坏的 writer.lock",
			});
		}
	} else {
		items.push({
			id: "writer_lock",
			name: "单写者文件锁 (state/writer.lock)",
			status: "ok",
			detail: "无残留锁冲突",
		});
	}

	// 7. `state/state.sqlite` Integrity Check, Self-Healing Rebuild, & `distill_jobs` Backlog / Dead-Letter Count
	if (existsSync(workspace.stateDbPath) || runtime.stateDb) {
		let tempDb: StateDatabase | undefined;
		try {
			if (!runtime.stateDb) {
				tempDb = new StateDatabase(workspace.stateDbPath);
			}
			const db = runtime.stateDb ?? tempDb!;
			const integrity = db.checkIntegrity();
			if (!integrity.ok) {
				if (tempDb) {
					tempDb.close();
					tempDb = undefined;
				}
				if (options.autoRepair && !runtime.stateDb) {
					const rebuilt = rebuildCorruptedStateDb({
						stateDbPath: workspace.stateDbPath,
						sessionsDir: workspace.sessionsDir,
						workspaceRoot: workspace.root,
					});
					repairedStateDb = {
						backupPath: rebuilt.backupPath ?? workspace.stateDbPath,
						recoveredSessions: rebuilt.restoredSessions,
					};
					rebuilt.db.close();
					items.push({
						id: "state_db",
						name: "运行协调库 (state/state.sqlite)",
						status: "warn",
						detail: `检测到 state.sqlite 损坏，已备份至 ${rebuilt.backupPath ?? "n/a"} 并从 evidence/sessions/ 恢复 ${rebuilt.restoredSessions} 个会话索引（注：隐式候选池与历史 profile_mutations 已重置，knowledge/ 长期记忆零损失）`,
					});
				} else {
					items.push({
						id: "state_db",
						name: "运行协调库 (state/state.sqlite)",
						status: "fail",
						errorCode: "IO_ERROR",
						detail: `PRAGMA integrity_check 失败：${integrity.details.join("; ")}`,
						fixHint: "运行 pi-assistant doctor --repair 自动备份坏库并从会话日志无损重建会话索引",
					});
				}
			} else {
				const stats = db.getDistillQueueStats();
				const hasDead = stats.failed > 0;
				const heavyBacklog = stats.pending > 20;
				items.push({
					id: "state_db",
					name: "运行协调库与后台蒸馏队列 (state/state.sqlite)",
					status: hasDead || heavyBacklog ? "warn" : "ok",
					detail: `WAL 完整性正常；distill_jobs 队列: pending=${stats.pending}, running=${stats.running}, done=${stats.done}, dead_letter(failed)=${stats.failed}`,
					fixHint: hasDead
						? "存在重试超 3 次进入死信 (failed) 的后台蒸馏任务，请检查 DeepSeek 网络/额度或运行日志"
						: heavyBacklog
							? "待处理蒸馏任务积压较多，空闲时持锁实例将自动后台消费"
							: undefined,
				});
			}
		} catch (error) {
			if (tempDb) {
				tempDb.close();
				tempDb = undefined;
			}
			if (options.autoRepair && !runtime.stateDb) {
				const rebuilt = rebuildCorruptedStateDb({
					stateDbPath: workspace.stateDbPath,
					sessionsDir: workspace.sessionsDir,
					workspaceRoot: workspace.root,
				});
				repairedStateDb = {
					backupPath: rebuilt.backupPath ?? workspace.stateDbPath,
					recoveredSessions: rebuilt.restoredSessions,
				};
				rebuilt.db.close();
				items.push({
					id: "state_db",
					name: "运行协调库 (state/state.sqlite)",
					status: "warn",
					detail: `坏库已自动备份至 ${rebuilt.backupPath ?? "n/a"} 并重建（恢复 ${rebuilt.restoredSessions} 个会话登记；候选池与撤销历史已重置）`,
				});
			} else {
				items.push({
					id: "state_db",
					name: "运行协调库 (state/state.sqlite)",
					status: "fail",
					errorCode: "IO_ERROR",
					detail: `打开 state.sqlite 失败：${error instanceof Error ? error.message : String(error)}`,
					fixHint: "运行 pi-assistant doctor --repair 自动备份坏库并重建",
				});
			}
		} finally {
			tempDb?.close();
		}
	} else {
		items.push({
			id: "state_db",
			name: "运行协调库 (state/state.sqlite)",
			status: "warn",
			detail: "state.sqlite 尚未初始化",
			fixHint: "运行 /setup 或启动一次会话即可自动创建",
		});
	}

	// 8. Pure Derived Indexes (`index/knowledge.sqlite` & `index/memory_index.sqlite`)
	items.push(checkDerivedIndexes(workspace, runtime, config));

	// 9. Static Prefix Soft Budget (`<= 6,000 Tokens`) Segment Breakdown
	const breakdown = runtime.getStaticPrefixBreakdown?.();
	if (breakdown) {
		if (breakdown.overBudget) {
			items.push({
				id: "static_prefix",
				name: "静态系统提示词前缀预算 (<= 6,000 Tokens)",
				status: "warn",
				detail: `当前静态前缀共 ${breakdown.totalTokens} Tokens 超出软上限 ${breakdown.softBudgetTokens}（未静默截断）— 明细: 核心指令=${breakdown.coreInstructionsTokens}T, <user_profile>=${breakdown.userProfileTokens}T, <memory_toc>=${breakdown.memoryTocTokens}T, AGENTS.md=${breakdown.agentsMdTokens}T, Skills目录=${breakdown.skillsCatalogTokens}T`,
				fixHint: "请精简超长的项目 AGENTS.md、减少安装的 Skills 描述体积或清理 <user_profile> 手工锁定超长项",
			});
		} else {
			items.push({
				id: "static_prefix",
				name: "静态系统提示词前缀预算 (<= 6,000 Tokens)",
				status: "ok",
				detail: `共 ${breakdown.totalTokens}/${breakdown.softBudgetTokens} Tokens (核心=${breakdown.coreInstructionsTokens}T, 画像=${breakdown.userProfileTokens}T, TOC=${breakdown.memoryTocTokens}T, AGENTS.md=${breakdown.agentsMdTokens}T, Skills=${breakdown.skillsCatalogTokens}T)`,
			});
		}
	}

	// 10. M1 Profile YAML Health, Protected Overflow & `experience/*.md` > 600 Chars Check
	items.push(checkMemoryAndExperienceHealth(workspace, runtime.profileStore));

	// 11. `knowledge/` Single Git Repo (`main`, local identity, `.gitignore`, `memory/` vs `notes/` dirty distinction!)
	items.push(checkKnowledgeGitRepo(workspace.knowledgeDir));

	// 12. Docker Sandbox vs Host-Fallback Network Disclosure (`PA-SEC-05`, `PA-SEC-07`)
	const sandboxImage = options.sandboxImage ?? DEFAULT_SANDBOX_IMAGE;
	const dockerStatus = options.dockerProbe ? options.dockerProbe() : probeLocalDocker(sandboxImage);
	const channels = describeOutboundDataFlow(config);
	const enabledChannelsSummary = channels
		.filter((c) => c.enabled)
		.map((c) => c.channel)
		.join(", ");

	if (!dockerStatus.daemonRunning) {
		items.push({
			id: "docker_sandbox",
			name: `执行沙箱与网络边界 (${sandboxImage})`,
			status: config.flags.dockerSandbox ? "fail" : "warn",
			errorCode: "SANDBOX_UNAVAILABLE",
			detail: `Docker 引擎未运行 — ⚠️ 降级至宿主机 Git Bash 受控执行的命令/脚本【具备网络与当前 Windows 用户本地文件系统读写权限，无容器隔离】；仅严格只读单命令白名单免审，按脚本豁免绑定 (run_id, normalized_cwd, script_file_sha256)（已启用云端外发通道: ${enabledChannelsSummary}）`,
			fixHint: "安装并启动 Windows Docker Desktop 并构建镜像以获得 --network=none 与 .git:ro 强隔离",
		});
	} else if (!dockerStatus.imageExists) {
		items.push({
			id: "docker_sandbox",
			name: `执行沙箱与网络边界 (${sandboxImage})`,
			status: "warn",
			errorCode: "SANDBOX_UNAVAILABLE",
			detail: `Docker 在线，但缺少沙箱镜像 ${sandboxImage}（当前活跃云通道: ${enabledChannelsSummary}）`,
			fixHint: `docker build -t ${sandboxImage} apps/personal-assistant/docker/sandbox`,
		});
	} else {
		items.push({
			id: "docker_sandbox",
			name: `执行沙箱与网络边界 (${sandboxImage})`,
			status: "ok",
			detail: `Docker 引擎与禁网镜像已就绪 (--network=none, .git:ro)；活跃云通道: ${enabledChannelsSummary}`,
		});
	}

	const gov = options.toolGovernance ?? runtime.toolGovernance;
	if (gov) {
		const health = gov.getHealthSummary();
		const schemaStats = gov.estimateSchemaTokens();
		const schemaDetail = `活跃 Schema 估算=${schemaStats.totalTokens} Tokens (Top: ${[...schemaStats.byTool]
			.sort((a, b) => b.tokens - a.tokens)
			.slice(0, 5)
			.map((item) => `${item.name}=${item.tokens}T`)
			.join(", ")})`;
		if (health.unhealthy.length > 0) {
			items.push({
				id: "tools_health",
				name: "工具注册与运行健康度 (ToolGovernance)",
				status: "fail",
				errorCode: "TOOL_DISABLED",
				detail: `检测到连续失败的不健康工具: ${health.unhealthy.join(", ")}；${schemaDetail}`,
				fixHint: "检查对应外部后端连通性或使用 /tools disable 临时隔离故障工具",
			});
		} else if (health.degraded.length > 0) {
			items.push({
				id: "tools_health",
				name: "工具注册与运行健康度 (ToolGovernance)",
				status: "warn",
				detail: `部分工具近期出现失败 (degraded): ${health.degraded.join(", ")}；${schemaDetail}`,
			});
		} else {
			items.push({
				id: "tools_health",
				name: "工具注册与运行健康度 (ToolGovernance)",
				status: "ok",
				detail: `已注册 ${health.total} 个工具（启用=${health.enabled}，禁用=${health.disabled}，健康=${health.healthy}）；${schemaDetail}`,
			});
		}
	}

	const overallOk = !items.some((i) => i.status === "fail");
	return {
		generatedAt: new Date().toISOString(),
		overallOk,
		diagnosticFallbackMode: Boolean(runtime.configDiagnosticError),
		...(repairedStateDb ? { repairedStateDb } : {}),
		...(cleanedStaleWriterLock ? { cleanedStaleWriterLock: true } : {}),
		items,
	};
}

/** Format `DoctorReport` as a clean terminal / TUI diagnostic report including standard `AssistantErrorCode` tags. */
export function formatDoctorReport(report: DoctorReport): string {
	const modeTag = report.diagnosticFallbackMode ? " [SAFE DIAGNOSTIC MODE]" : "";
	const header = `Personal Assistant Doctor (${report.overallOk ? "PASS" : "ISSUES FOUND"})${modeTag}`;
	const lines = [header, ""];

	for (const item of report.items) {
		const badge =
			item.status === "ok"
				? "[OK]"
				: item.status === "warn"
					? "[WARN]"
					: item.status === "unconfigured"
						? "[OPT]"
						: "[FAIL]";
		const codeTag = item.errorCode ? ` (${item.errorCode})` : "";
		lines.push(`${badge}${codeTag} ${item.name}: ${item.detail}`);
		if (item.fixHint) {
			lines.push(`      修复建议: ${item.fixHint}`);
		}
	}
	return lines.join("\n");
}

/** Register `/doctor [--live] [--repair]` slash command onto pi's ExtensionAPI. */
export function attachDoctorCommand(
	pi: ExtensionAPI,
	getRuntime: () => DoctorTargetRuntime,
	options: RunDoctorOptions = {},
): void {
	pi.registerCommand("doctor", {
		description:
			"全系统确定性体检与坏库自愈（支持 --live 在线探活 API，--repair 自动清理僵尸锁与备份重建损坏的 state.sqlite）",
		handler: async (args, ctx) => {
			const checkDeepSeekLive = args.includes("--live");
			const autoRepair = args.includes("--repair");
			const report = await runDoctorChecks(getRuntime(), {
				...options,
				checkDeepSeekLive,
				autoRepair,
			});
			const formatted = formatDoctorReport(report);
			if (ctx.hasUI) {
				ctx.ui.notify(formatted, report.overallOk ? "info" : "warning");
			} else {
				console.log(formatted);
			}
		},
	});
}

function checkRerankConfig(
	config: AssistantConfig,
	env: NodeJS.ProcessEnv,
	credentialStore: CredentialStore,
): DoctorCheckItem {
	const r = config.models.rerank;
	if (!config.flags.reranker || !r.enabled) {
		return {
			id: "rerank",
			name: "国内三方云端 Rerank (精排)",
			status: "unconfigured",
			detail: "未启用（检索默认使用本地 RRF 融合排序）",
		};
	}
	const resolved = credentialStore.resolveWithSource({
		credentialRef: r.credentialRef,
		fallbackEnvVar: "PI_RERANK_API_KEY",
		provider: r.provider,
		env,
	});
	if (!r.baseUrl || !resolved?.value) {
		return {
			id: "rerank",
			name: "国内三方云端 Rerank (精排)",
			status: "warn",
			errorCode: "CREDENTIAL_ERROR",
			detail: `已开启 rerank.enabled，但缺少 baseUrl 或凭据 (credentialRef=${r.credentialRef ?? "pi-assistant/rerank"})，检索将自动回退本地 RRF`,
			fixHint: `配置 models.rerank.baseUrl 并运行 /credentials set ${r.credentialRef ?? "pi-assistant/rerank"}`,
		};
	}
	return {
		id: "rerank",
		name: "国内三方云端 Rerank (精排)",
		status: "ok",
		detail: `已配置 ${r.provider ?? "cloud"}/${r.modelId ?? "bge-reranker-v2-m3"} (硬超时=${r.timeoutMs}ms，凭据=${resolved.detail})`,
	};
}

function checkOptionalModel(
	id: string,
	name: string,
	cfg:
		| {
				provider?: string;
				baseUrl?: string;
				apiKeyEnv?: string;
				credentialRef?: string;
				modelId?: string;
				model?: string;
		  }
		| undefined,
	env: NodeJS.ProcessEnv,
	credentialStore: CredentialStore,
	authJsonPath?: string,
): DoctorCheckItem {
	const modelName = cfg?.modelId ?? cfg?.model;
	if (!cfg || (!cfg.baseUrl && !modelName)) {
		return {
			id,
			name,
			status: "unconfigured",
			detail: "未配置（可选扩展能力）",
		};
	}
	const resolved = credentialStore.resolveWithSource({
		credentialRef: cfg.credentialRef,
		fallbackEnvVar: cfg.apiKeyEnv,
		provider: cfg.provider,
		env,
		authJsonPath,
	});
	if ((cfg.credentialRef || cfg.apiKeyEnv) && !resolved?.value) {
		return {
			id,
			name,
			status: "warn",
			errorCode: "CREDENTIAL_ERROR",
			detail: `已配置模型 ${modelName ?? "(default)"}，但缺少凭据 (${cfg.credentialRef ?? cfg.apiKeyEnv})`,
			fixHint: cfg.credentialRef ? `运行 /credentials set ${cfg.credentialRef}` : `配置凭据后重试`,
		};
	}
	return {
		id,
		name,
		status: "ok",
		detail: `已配置 ${cfg.provider ?? "cloud"}/${modelName ?? "(default)"}`,
	};
}

function checkNodeAndSqliteVec(): DoctorCheckItem {
	const verParts = process.versions.node.split(".").map((n) => Number.parseInt(n, 10));
	const major = verParts[0] ?? 0;
	const minor = verParts[1] ?? 0;
	const nodeOk = major > 22 || (major === 22 && minor >= 19);

	let zhSegOk = false;
	try {
		const segs = [...new Intl.Segmenter("zh-CN", { granularity: "word" }).segment("中文分词测试")];
		zhSegOk = segs.length >= 2;
	} catch {
		zhSegOk = false;
	}

	const vecHandle = openVectorCapableSqlite(":memory:");
	const vecOk = vecHandle.vecAvailable;
	const vecVer = vecHandle.vecVersion;
	vecHandle.db.close();

	if (!nodeOk || !zhSegOk) {
		return {
			id: "runtime_node",
			name: "Node.js / ICU 中文分词 / sqlite-vec 引擎",
			status: "fail",
			errorCode: "CONFIG_INVALID",
			detail: `Node=${process.versions.node} (要求 >=22.19.0), Intl.Segmenter(zh-CN)=${zhSegOk}, sqlite-vec=${vecOk ? vecVer : "fallback"}`,
			fixHint: "请升级至完整 ICU 构建的 Node.js >= 22.19.0 (Windows x64)",
		};
	}

	return {
		id: "runtime_node",
		name: "Node.js / ICU 中文分词 / sqlite-vec 引擎",
		status: vecOk ? "ok" : "warn",
		detail: `Node v${process.versions.node}，Intl.Segmenter("zh-CN") 正常，sqlite-vec=${vecOk ? `已加载 (${vecVer})` : "未加载原生扩展（已自动切换 Float32 BLOB 兼容引擎）"}`,
	};
}

function checkPythonAndGitBash(env: NodeJS.ProcessEnv, gitBashProbe?: () => GitBashProbeResult): DoctorCheckItem {
	const py = detectPythonPymupdfRuntime();
	const gitBash = gitBashProbe ? gitBashProbe() : detectGitBashPath({ env });

	if (!py.available || !gitBash.available) {
		const parts: string[] = [];
		if (!py.available)
			parts.push("缺少真实 Python 3 + pymupdf（已排除 WindowsApps 商店空桩，优先探测 py -3；PDF 解析将降级跳过）");
		if (!gitBash.available) parts.push(`未检测到 Git Bash (${gitBash.reason ?? "宿主机 bash 受限"})`);
		return {
			id: "host_toolchain",
			name: "本机辅助工具链 (Git Bash + Python 3/PyMuPDF)",
			status: "warn",
			detail: parts.join("；"),
			fixHint: `${!py.available ? "安装真实 Python 3 后执行 py -3 -m pip install pymupdf；" : ""}${!gitBash.available ? "安装 Git for Windows 或配置 PI_GIT_BASH_PATH" : ""}`,
		};
	}

	return {
		id: "host_toolchain",
		name: "本机辅助工具链 (Git Bash + python3/pymupdf)",
		status: "ok",
		detail: `Git Bash (${gitBash.path}) 与 ${py.pythonBin} + PyMuPDF 均已就绪`,
	};
}

function checkWorkspaceDiskSpace(workspaceRoot: string, overrideBytes?: number): DoctorCheckItem {
	try {
		let freeBytes = overrideBytes;
		if (freeBytes === undefined) {
			const target = existsSync(workspaceRoot) ? workspaceRoot : process.cwd();
			const st = statfsSync(target);
			freeBytes = Number(st.bavail) * Number(st.bsize);
		}
		const freeGib = Math.round((freeBytes / (1024 * 1024 * 1024)) * 100) / 100;
		if (freeBytes < TWO_GIB_BYTES) {
			return {
				id: "disk_space",
				name: "工作区磁盘剩余空间",
				status: "warn",
				errorCode: "IO_ERROR",
				detail: `工作区所在分区剩余空间仅 ${freeGib} GB (< 2.0 GB 告警线)`,
				fixHint: "请清理磁盘或运行 /cleanup 回收过期 artifacts/ 与 backups/，防止 SQLite WAL 与落盘失败",
			};
		}
		return {
			id: "disk_space",
			name: "工作区磁盘剩余空间",
			status: "ok",
			detail: `剩余可用空间 ${freeGib} GB (>= 2.0 GB)`,
		};
	} catch {
		return {
			id: "disk_space",
			name: "工作区磁盘剩余空间",
			status: "ok",
			detail: "磁盘空间检查已跳过",
		};
	}
}

function checkDerivedIndexes(
	workspace: WorkspacePaths,
	runtime: DoctorTargetRuntime,
	config: AssistantConfig,
): DoctorCheckItem {
	const hasKnowledgeDb = existsSync(workspace.knowledgeDbPath) || Boolean(runtime.knowledgeDb);
	const hasMemoryDb = existsSync(workspace.memoryIndexDbPath) || Boolean(runtime.memoryIndexDb);

	if (!hasKnowledgeDb && !hasMemoryDb) {
		return {
			id: "rag_index",
			name: "纯派生混合检索索引 (index/*.sqlite)",
			status: "warn",
			detail: "index/knowledge.sqlite 与 index/memory_index.sqlite 尚未生成",
			fixHint: "运行 /setup 或 /reindex 构建索引",
		};
	}

	let tempKDb: KnowledgeDatabase | undefined;
	let tempMDb: MemoryIndexDatabase | undefined;
	try {
		if (!runtime.knowledgeDb && hasKnowledgeDb) {
			tempKDb = new KnowledgeDatabase(workspace.knowledgeDbPath, {
				embeddingModel: config.models.ollama.embeddingModel,
			});
		}
		if (!runtime.memoryIndexDb && hasMemoryDb) {
			tempMDb = new MemoryIndexDatabase(workspace.memoryIndexDbPath, {
				embeddingModel: config.models.ollama.embeddingModel,
			});
		}
		const kDb = runtime.knowledgeDb ?? tempKDb;
		const mDb = runtime.memoryIndexDb ?? tempMDb;

		const kCheck = kDb?.checkIntegrity();
		const mCheck = mDb?.checkIntegrity();

		if ((kCheck && !kCheck.ok) || (mCheck && !mCheck.ok)) {
			return {
				id: "rag_index",
				name: "纯派生混合检索索引 (index/*.sqlite)",
				status: "fail",
				errorCode: "IO_ERROR",
				detail: `SQLite 索引损坏 (knowledge=${kCheck?.ok ?? "n/a"}, memory=${mCheck?.ok ?? "n/a"})`,
				fixHint: "运行 /reindex --full 安全清空并从真相源无损重建纯派生索引",
			};
		}

		if (kCheck?.signatureStaleReason) {
			return {
				id: "rag_index",
				name: "纯派生混合检索索引 (index/*.sqlite)",
				status: "warn",
				errorCode: "SCHEMA_VERSION_MISMATCH",
				detail: kCheck.signatureStaleReason,
				fixHint: "运行 /reindex --full 重建最新模型/分词签名索引",
			};
		}

		const chunkCount = kDb?.countChunks() ?? 0;
		const cardCount = mDb?.listCards().length ?? 0;
		return {
			id: "rag_index",
			name: "纯派生混合检索索引 (index/*.sqlite)",
			status: "ok",
			detail: `knowledge.sqlite (${chunkCount} 个分块) 与 memory_index.sqlite (${cardCount} 张活跃情景卡) 完整性正常`,
		};
	} catch (error) {
		return {
			id: "rag_index",
			name: "纯派生混合检索索引 (index/*.sqlite)",
			status: "fail",
			errorCode: "IO_ERROR",
			detail: `打开索引库异常：${error instanceof Error ? error.message : String(error)}`,
			fixHint: "运行 /reindex --full 全量重建纯派生索引",
		};
	} finally {
		tempKDb?.close();
		tempMDb?.close();
	}
}

function checkMemoryAndExperienceHealth(workspace: WorkspacePaths, existingStore?: ProfileStore): DoctorCheckItem {
	const store =
		existingStore ??
		new ProfileStore({
			profileDir: workspace.profileDir,
			archiveDir: workspace.profileArchiveDir,
			suppressedFile: workspace.suppressedFile,
		});
	store.refreshIfModified();
	const corrupted = store.getCorruptedSlots();
	if (corrupted.length > 0) {
		return {
			id: "memory_health",
			name: "长期记忆文件健康度 (M1 YAML & experience/)",
			status: "fail",
			errorCode: "CONFIG_INVALID",
			detail: `检测到损坏的 M1 画像 YAML 槽位（已安全降级跳过并阻断自动覆盖）：${corrupted.map((c) => `${c.slotKey} (${c.error.message})`).join("；")}`,
			fixHint:
				"修复对应 knowledge/memory/profile/<slot>.yaml 的 YAML 语法或在 knowledge/ 仓库执行 git checkout -- 恢复",
		};
	}

	const projection = store.compileFrozenUserProfile(DEFAULT_M1_PROFILE_BUDGET_TOKENS);
	const experiences = listWorkspaceExperienceEntries(workspace);
	const oversizedExperiences = experiences.filter((e) => e.status === "active" && e.bodyCharCount > 600);

	const warnings: string[] = [];
	if (projection.protectedOverflowWarning) {
		warnings.push(projection.protectedOverflowWarning);
	}
	if (oversizedExperiences.length > 0) {
		warnings.push(
			`以下 experience/*.md 超过 600 字建议上限：${oversizedExperiences.map((e) => `${e.relPath}(${e.bodyCharCount}字)`).join(", ")}`,
		);
	}

	if (warnings.length > 0) {
		return {
			id: "memory_health",
			name: "长期记忆文件健康度 (M1 YAML & experience/)",
			status: "warn",
			detail: warnings.join("；"),
			fixHint: "运行 /memory profile 或编辑精简超长锁定条目 / 行动经验文档",
		};
	}

	let totalItems = 0;
	for (const slot of PROFILE_SLOT_KEYS) {
		totalItems += store.getSlotItems(slot).length;
	}
	return {
		id: "memory_health",
		name: "长期记忆文件健康度 (M1 YAML & experience/)",
		status: "ok",
		detail: `M1 6 槽 YAML 正常（共 ${totalItems} 条偏好，投影 ${projection.tokens}T），行动经验 ${experiences.length} 篇均符合 <=600 字规范`,
	};
}

function checkKnowledgeGitRepo(knowledgeDir: string): DoctorCheckItem {
	const gitDir = join(knowledgeDir, ".git");
	if (!existsSync(gitDir)) {
		return {
			id: "knowledge_git",
			name: "知识库 Git 仓库 (knowledge/)",
			status: "fail",
			errorCode: "GIT_ERROR",
			detail: `${knowledgeDir} 尚未初始化为 Git 仓库`,
			fixHint: "运行 /setup 自动初始化 knowledge/ 单仓 main 分支与局部 Git 身份",
		};
	}

	try {
		const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
			cwd: knowledgeDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
		const userName = safeGitConfig(knowledgeDir, "user.name");
		const userEmail = safeGitConfig(knowledgeDir, "user.email");
		const hasGitignore = existsSync(join(knowledgeDir, ".gitignore"));

		const porcelain = execFileSync("git", ["status", "--porcelain"], {
			cwd: knowledgeDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		})
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);

		const dirtyMemoryFiles: string[] = [];
		const dirtyNotesOrOtherFiles: string[] = [];
		for (const line of porcelain) {
			const rel = line.slice(2).trim().replace(/^"|"$/g, "").replace(/\\/g, "/");
			if (rel.startsWith("memory/")) {
				dirtyMemoryFiles.push(rel);
			} else {
				dirtyNotesOrOtherFiles.push(rel);
			}
		}

		if (!userName || !userEmail || !hasGitignore) {
			return {
				id: "knowledge_git",
				name: "知识库 Git 仓库 (knowledge/)",
				status: "warn",
				errorCode: "GIT_ERROR",
				detail: `branch=${branch}，缺少局部 Git 身份或 .gitignore (name=${userName ?? "无"}, email=${userEmail ?? "无"}, .gitignore=${hasGitignore})`,
				fixHint: "运行 /setup 自动补齐局部默认 Git 身份与标准 .gitignore",
			};
		}

		if (dirtyMemoryFiles.length > 0) {
			return {
				id: "knowledge_git",
				name: "知识库 Git 仓库 (knowledge/)",
				status: "warn",
				detail: `branch=${branch}；⚠️ 检测到 knowledge/memory/ 下存在 ${dirtyMemoryFiles.length} 个未提交状态文件 (${dirtyMemoryFiles.slice(0, 3).join(", ")})；notes/ 手写未提交变更=${dirtyNotesOrOtherFiles.length} 个`,
				fixHint:
					"检查是否有手动编辑未提交的 memory/ YAML 文件，可在 knowledge/ 目录执行 git status / git commit 收口",
			};
		}

		const notesNotice =
			dirtyNotesOrOtherFiles.length > 0
				? `（notes/ 等目录有 ${dirtyNotesOrOtherFiles.length} 个用户未提交手写文件，属正常编辑态）`
				: "（工作树干净）";
		return {
			id: "knowledge_git",
			name: "知识库 Git 仓库 (knowledge/)",
			status: "ok",
			detail: `branch=${branch}, identity=${userName} <${userEmail}>, .gitignore=就绪${notesNotice}`,
		};
	} catch (error) {
		return {
			id: "knowledge_git",
			name: "知识库 Git 仓库 (knowledge/)",
			status: "fail",
			errorCode: "GIT_ERROR",
			detail: `执行 git 检查失败：${error instanceof Error ? error.message : String(error)}`,
			fixHint: "请确认本机已安装 Git for Windows (git.exe 在 PATH 中)",
		};
	}
}

function safeGitConfig(cwd: string, key: string): string | undefined {
	try {
		const val = execFileSync("git", ["config", "--get", key], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
		return val || undefined;
	} catch {
		return undefined;
	}
}

async function probeOpenAiModelsEndpoint(
	baseUrl: string,
	apiKey: string,
	fetchFn: typeof fetch,
): Promise<{ ok: boolean; detail: string }> {
	const url = `${baseUrl.replace(/\/+$/, "")}/models`;
	try {
		const res = await fetchFn(url, {
			method: "GET",
			headers: { Authorization: `Bearer ${apiKey}` },
			signal: AbortSignal.timeout(8000),
		});
		return res.ok ? { ok: true, detail: `HTTP ${res.status}` } : { ok: false, detail: `HTTP ${res.status}` };
	} catch (error) {
		return { ok: false, detail: error instanceof Error ? error.message : String(error) };
	}
}

function probeLocalDocker(imageName: string): { daemonRunning: boolean; imageExists: boolean; error?: string } {
	try {
		execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
			encoding: "utf8",
			timeout: 4000,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		return {
			daemonRunning: false,
			imageExists: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}

	try {
		const out = execFileSync("docker", ["images", "-q", imageName], {
			encoding: "utf8",
			timeout: 4000,
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
		return { daemonRunning: true, imageExists: out.length > 0 };
	} catch {
		return { daemonRunning: true, imageExists: false };
	}
}

export function isWorkspaceInitialized(workspaceRoot: string): boolean {
	return (
		existsSync(join(workspaceRoot, "evidence")) &&
		existsSync(join(workspaceRoot, "knowledge")) &&
		existsSync(join(workspaceRoot, "state")) &&
		existsSync(join(workspaceRoot, "index"))
	);
}
