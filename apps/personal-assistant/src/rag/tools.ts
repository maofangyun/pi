// M3 Agentic RAG & Episodic Memory Tools (`search_knowledge`, `browse_knowledge_index`, `memory_search`, `memory_get`)
// and `/reindex [<path>] [--pages <range>] [--full]` command (Sections 3.2.2, 3.3.3).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AssistantConfig } from "../config.ts";
import { SOURCE_INDEX_CUSTOM_TYPE, type SourceIndexStore } from "../context/source-index.ts";
import { AssistantError } from "../errors.ts";
import type { EventStore } from "../memory/event-store.ts";
import type { MemoryIndexDatabase } from "../memory/memory-index-db.ts";
import type { ProfileStore } from "../memory/profile-store.ts";
import type { SharedOllamaClient } from "../runtime/ollama-client.ts";
import { isTrustedRawDocPath } from "../runtime/path-utils.ts";
import type { WorkspaceWriterLock } from "../runtime/writer-lock.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import type { WorkspacePaths } from "../workspace.ts";
import { KnowledgeDatabase, type KnowledgeMetadataFilter, listWorkspaceExperienceEntries } from "./knowledge-db.ts";
import { type CloudOcrPageInvoker, OcrCacheStore, parseExplicitPageRangeSpec } from "./ocr-cache.ts";
import type { KnowledgeDocType } from "./parser.ts";
import {
	type CloudRerankInvoker,
	createHttpCloudRerankInvoker,
	formatRetrievedHits,
	HARD_MAX_TOP_K,
	HybridRetriever,
} from "./retriever.ts";

export interface RagModuleDeps {
	config: AssistantConfig;
	workspace: WorkspacePaths;
	ollamaClient: SharedOllamaClient;
	credentialStore?: CredentialStore;
	writerLock?: WorkspaceWriterLock;
	sourceIndex?: SourceIndexStore;
	memoryIndexDb?: MemoryIndexDatabase;
	eventStore?: EventStore;
	profileStore?: ProfileStore;
	getCurrentProjectKey?: () => string | null;
	rerankInvoker?: CloudRerankInvoker;
	ocrInvoker?: CloudOcrPageInvoker;
	knowledgeDb?: KnowledgeDatabase;
	ocrCache?: OcrCacheStore;
	onExternalContentIngested?: (source: string) => void;
}

export interface AttachedRagModule {
	knowledgeDb: KnowledgeDatabase;
	retriever: HybridRetriever;
	ocrCache: OcrCacheStore;
}

const SearchKnowledgeParams = Type.Object({
	query: Type.String({ description: "检索查询词（支持精确术语/路径/代码符号/双引号短语或语义问题）" }),
	type: Type.Optional(
		Type.Union(
			[
				Type.Literal("all"),
				Type.Literal("note"),
				Type.Literal("raw_doc"),
				Type.Literal("experience"),
				Type.Literal("markdown"),
				Type.Literal("pdf"),
			],
			{
				description: "限定来源类型：all | note | raw_doc | experience（默认 all）",
			},
		),
	),
	dir: Type.Optional(Type.String({ description: "可选目录子路径过滤（如 notes/finance 或 raw_docs/finance）" })),
	tags: Type.Optional(Type.Array(Type.String(), { description: "可选标签过滤" })),
	top_k: Type.Optional(
		Type.Number({ description: "返回条数，默认 6（硬上限 12）", minimum: 1, maximum: HARD_MAX_TOP_K }),
	),
});

const BrowseKnowledgeIndexParams = Type.Object({
	dir: Type.Optional(
		Type.String({ description: "相对于 knowledge/notes 的子目录，省略时读取根目录 _index.md 及行动经验概览" }),
	),
});

const MemorySearchParams = Type.Object({
	query: Type.String({ description: "跨会话 M2 情景记忆检索关键词或主题问题" }),
	project_key: Type.Optional(Type.String({ description: "可选规范化项目路径精确过滤" })),
	date_from: Type.Optional(
		Type.String({ description: "可选起始日期 YYYY-MM-DD（显式指定时间范围时禁用时间软衰减）" }),
	),
	date_to: Type.Optional(Type.String({ description: "可选结束日期 YYYY-MM-DD" })),
	include_archived: Type.Optional(Type.Boolean({ description: "是否包含已 superseded/过期卡片（默认 false）" })),
	limit: Type.Optional(Type.Number({ description: "返回条数，默认 6", minimum: 1, maximum: 20 })),
});

const MemoryGetParams = Type.Object({
	id: Type.String({ description: "情景记忆卡片根 ID（如 evt-01J...，来自 <memory_toc> 或 memory_search）" }),
	include_raw: Type.Optional(
		Type.Boolean({ description: "是否沿会话 JSONL parentId 活跃分支链下钻拉取原始对话切片（默认 false）" }),
	),
});

/**
 * Read `knowledge/notes/_index.md` (or sub-directory overview).
 * When browsing root and active `knowledge/experience/*.md` count `<= 25`, ensures the active procedural experience list
 * (`id + title + when_to_use`) is directly visible!
 */
export function readKnowledgeIndexOverview(workspaceOrNotesDir: WorkspacePaths | string, subDir?: string): string {
	const notesDir = typeof workspaceOrNotesDir === "string" ? workspaceOrNotesDir : workspaceOrNotesDir.notesDir;
	const baseDir = resolve(notesDir);
	const targetDir = subDir && subDir.trim().length > 0 ? resolve(baseDir, subDir.trim()) : baseDir;

	const rel = relative(baseDir, targetDir);
	if (rel.startsWith("..") || rel.includes(":")) {
		return `错误：目录 "${subDir}" 超出知识库笔记目录边界。`;
	}
	if (!existsSync(targetDir)) {
		return `目录不存在：${subDir || "knowledge/notes"}`;
	}

	const indexFile = join(targetDir, "_index.md");
	let content: string;
	if (existsSync(indexFile)) {
		content = readFileSync(indexFile, "utf8");
	} else {
		const entries = readdirSync(targetDir, { withFileTypes: true })
			.filter((e) => !e.name.startsWith("."))
			.sort((a, b) => a.name.localeCompare(b.name));
		if (entries.length === 0) {
			content = `目录 ${subDir || "knowledge/notes"} 当前为空。`;
		} else {
			const lines = [`# 目录概览: ${subDir || "knowledge/notes"}`, ""];
			for (const entry of entries) {
				lines.push(entry.isDirectory() ? `- [dir] ${entry.name}/` : `- [file] ${entry.name}`);
			}
			content = lines.join("\n");
		}
	}

	// When browsing root with full WorkspacePaths and `experience/` <= 25 active docs, append procedural overview if not already in `_index.md`
	if (typeof workspaceOrNotesDir !== "string" && (!subDir || !subDir.trim())) {
		const activeExps = listWorkspaceExperienceEntries(workspaceOrNotesDir).filter((e) => e.status === "active");
		if (activeExps.length > 0 && activeExps.length <= 25 && !content.includes("行动经验（程序记忆")) {
			const expLines = ["", "## 行动经验（程序记忆 <= 25 篇直显）", ""];
			for (const exp of activeExps) {
				expLines.push(`- \`${exp.id}\` (\`${exp.relPath}\`) — **${exp.title}**：适用条件：${exp.whenToUse}`);
			}
			content = `${content.trimEnd()}\n${expLines.join("\n")}\n`;
		}
	}

	return content;
}

/** Parse `/reindex [<path>] [--pages <range>] [--full]` CLI/slash arguments. */
export function parseReindexCommandArgs(rawArgs: string): {
	fullRebuild: boolean;
	targetPath?: string;
	pagesSpec?: string;
} {
	const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
	let fullRebuild = false;
	let pagesSpec: string | undefined;
	const positional: string[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]!;
		if (tok === "--full") {
			fullRebuild = true;
		} else if (tok === "--pages" && tokens[i + 1]) {
			pagesSpec = tokens[i + 1];
			i += 1;
		} else if (tok.startsWith("--pages=")) {
			pagesSpec = tok.slice("--pages=".length);
		} else if (!tok.startsWith("--")) {
			positional.push(tok);
		}
	}

	return {
		fullRebuild,
		...(positional[0] ? { targetPath: positional[0] } : {}),
		...(pagesSpec ? { pagesSpec } : {}),
	};
}

/** Register `search_knowledge`, `browse_knowledge_index`, `memory_search`, `memory_get` and `/reindex`. */
export function attachRagModule(pi: ExtensionAPI, deps: RagModuleDeps): AttachedRagModule {
	const ocrCache = deps.ocrCache ?? new OcrCacheStore(deps.workspace.parsedCacheDir);
	const queryEmbedFn = (text: string) => deps.ollamaClient.embedQuery(text);
	const batchEmbedFn = (texts: readonly string[]) => deps.ollamaClient.embedBackgroundBatch(texts);

	const knowledgeDb =
		deps.knowledgeDb ??
		new KnowledgeDatabase(deps.workspace.knowledgeDbPath, {
			embeddingModel: deps.config.models.ollama.embeddingModel,
			rerankModel: deps.config.models.rerank.enabled ? deps.config.models.rerank.modelId : undefined,
			queryEmbedFn,
			batchEmbedFn,
		});
	knowledgeDb.setEmbedders({ queryEmbedFn, batchEmbedFn });

	const rerankInvoker =
		deps.rerankInvoker ??
		(deps.config.models.rerank.enabled && deps.config.models.rerank.baseUrl && deps.config.models.rerank.modelId
			? createHttpCloudRerankInvoker({
					baseUrl: deps.config.models.rerank.baseUrl,
					modelId: deps.config.models.rerank.modelId,
					getApiKey: () =>
						deps.credentialStore?.resolve({
							credentialRef: deps.config.models.rerank.credentialRef,
							fallbackEnvVar: "PI_RERANK_API_KEY",
						}),
				})
			: undefined);

	const retriever = new HybridRetriever(knowledgeDb, {
		queryEmbedFn,
		rerankInvoker,
	});

	const persistSourceIndexIfPresent = () => {
		if (!deps.sourceIndex) return;
		pi.appendEntry(SOURCE_INDEX_CUSTOM_TYPE, {
			entries: deps.sourceIndex.getAllEntries(),
		});
	};

	// 1. `search_knowledge`
	pi.registerTool({
		name: "search_knowledge",
		label: "Search Knowledge",
		description:
			"在个人知识库（knowledge/notes/、knowledge/experience/、evidence/raw_docs/）执行混合检索（FTS5 中文分词 OR+BM25 + 本地 bge-m3 向量 + RRF 融合 + 云端 Rerank 3s 回退 + 同源簇限流），附精确路径、章节与页码锚点。",
		promptSnippet: "混合检索个人笔记、避坑经验与原始 PDF/文档资料（附精确引用锚点）",
		parameters: SearchKnowledgeParams,
		async execute(_toolCallId, params) {
			const docTypes: KnowledgeDocType[] | undefined =
				!params.type || params.type === "all"
					? undefined
					: params.type === "note" || params.type === "markdown"
						? ["note"]
						: params.type === "raw_doc" || params.type === "pdf"
							? ["raw_doc"]
							: ["experience"];

			const filter: KnowledgeMetadataFilter = {
				...(docTypes ? { docTypes } : {}),
				...(params.dir ? { dir: params.dir } : {}),
				...(params.tags ? { tags: params.tags } : {}),
			};

			const result = await retriever.retrieve({
				query: params.query,
				filter,
				topK: Math.min(HARD_MAX_TOP_K, params.top_k ?? 6),
				useReranker: deps.config.flags.reranker && deps.config.models.rerank.enabled,
				rerankTimeoutMs: deps.config.models.rerank.timeoutMs,
			});

			if (deps.sourceIndex) {
				for (const hit of result.hits) {
					const pages: number[] = [];
					if (hit.pageRange) {
						for (let p = hit.pageRange[0]; p <= hit.pageRange[1]; p++) pages.push(p);
					}
					const sectionLeaf = hit.section
						? hit.section
								.split(" > ")
								.map((s) => s.trim())
								.filter(Boolean)
						: [];
					const isPdf = hit.docPath.toLowerCase().endsWith(".pdf");
					deps.sourceIndex.record(
						{
							kind: isPdf
								? "pdf"
								: hit.docType === "experience"
									? "experience"
									: hit.docType === "note"
										? "note"
										: "raw_doc",
							key: hit.docPath,
							op: "search",
							...(pages.length > 0 ? { pages } : {}),
							...(hit.totalPages !== null ? { totalPages: hit.totalPages } : {}),
							...(sectionLeaf.length > 0 ? { headings: sectionLeaf } : {}),
						},
						deps.workspace.root,
					);
				}
				persistSourceIndexIfPresent();
			}

			// Mark branch tainted ONLY when search_knowledge actually returns a non-trusted raw_doc hit (Section 4.4.3)!
			if (deps.onExternalContentIngested) {
				const trustedDirs = deps.config.security.trustedRawDocDirs;
				const untrustedHit = result.hits.find(
					(h) =>
						h.docType === "raw_doc" &&
						!isTrustedRawDocPath(resolve(deps.workspace.root, h.docPath), deps.workspace.root, trustedDirs),
				);
				if (untrustedHit) {
					deps.onExternalContentIngested(`search_knowledge:${untrustedHit.docPath}`);
				}
			}

			return {
				content: [{ type: "text", text: formatRetrievedHits(result) }],
				details: result,
			};
		},
	});

	// 2. `browse_knowledge_index`
	pi.registerTool({
		name: "browse_knowledge_index",
		label: "Browse Knowledge Index",
		description:
			"读取个人知识库目录级导航（knowledge/notes/_index.md 及 <=25 篇时的活跃行动经验列表），用于先导航再按需检索或精读。",
		promptSnippet: "浏览知识库目录导航 _index.md 与活跃行动经验列表",
		parameters: BrowseKnowledgeIndexParams,
		async execute(_toolCallId, params) {
			const text = readKnowledgeIndexOverview(deps.workspace, params.dir);
			if (deps.sourceIndex) {
				deps.sourceIndex.record(
					{
						kind: "note",
						key: params.dir ? `knowledge/notes/${params.dir.replace(/^\/+/, "")}` : "knowledge/notes/_index.md",
						op: "read",
					},
					deps.workspace.root,
				);
				persistSourceIndexIfPresent();
			}
			return {
				content: [{ type: "text", text }],
				details: { dir: params.dir ?? "" },
			};
		},
	});

	// 3. `memory_search` (M2 Episodic Memory)
	if (deps.memoryIndexDb) {
		const memDb = deps.memoryIndexDb;

		pi.registerTool({
			name: "memory_search",
			label: "Search Episodic Memory",
			description:
				"检索跨会话 M2 情景记忆卡片（bge-m3 余弦底线 0.50 + RRF 理论上限归一化 + 45 天半衰期软衰减，离线自动降级纯 FTS5）。需要细节或原文时再对命中 ID 调用 memory_get。",
			promptSnippet: "检索跨会话 M2 历史情景记忆与待办演进卡片",
			parameters: MemorySearchParams,
			async execute(_toolCallId, params) {
				const res = await memDb.searchEpisodes(params.query, {
					projectKey: params.project_key,
					dateFrom: params.date_from,
					dateTo: params.date_to,
					includeArchived: params.include_archived,
					limit: params.limit ?? 6,
				});

				if (deps.sourceIndex) {
					for (const hit of res.hits) {
						deps.sourceIndex.record({
							kind: "memory_card",
							key: hit.id,
							op: "search",
						});
					}
					persistSourceIndexIfPresent();
				}

				if (res.hits.length === 0) {
					const deg = res.degraded === "fts_only" ? "（当前处于纯 FTS5 降级模式）" : "";
					return {
						content: [{ type: "text", text: `未检索到与 "${params.query}" 相关的跨会话情景记忆${deg}。` }],
						details: res,
					};
				}

				const lines = [
					`命中 ${res.hits.length} 条情景记忆卡片${res.degraded === "fts_only" ? " (degraded: fts_only)" : ""}：`,
					...res.hits.map(
						(h, i) =>
							`${i + 1}. [${h.id}] (${h.date}${h.projectLabel ? ` | 项目: ${h.projectLabel}` : ""} | score=${h.finalScore} | conf=${h.confidence}) **${h.topic}**\n   摘要: ${h.summary}\n   推荐引用锚点: [来源: memory:${h.id}]`,
					),
				];
				return {
					content: [{ type: "text", text: lines.join("\n\n") }],
					details: res,
				};
			},
		});

		// 4. `memory_get` (M2 Card Details + Active-Branch Raw Transcript Drilldown)
		pi.registerTool<
			typeof MemoryGetParams,
			{ found: boolean; id: string; card?: unknown; raw?: string | null; reason?: string }
		>({
			name: "memory_get",
			label: "Get Episodic Memory Card",
			description:
				"按情景记忆根 ID（如 evt-01J...）展开完整决策、待办与实体卡片；设 include_raw=true 时沿会话 JSONL parentId 活跃分支链拉取原始对话切片。",
			promptSnippet: "展开 M2 情景记忆卡片完整详情或下钻原始会话分支切片",
			parameters: MemoryGetParams,
			async execute(_toolCallId, params) {
				const cleanId = params.id.trim().replace(/^memory:/i, "");
				const found = memDb.getEpisodeWithRaw(cleanId, {
					includeRaw: params.include_raw === true,
					sessionsDir: deps.workspace.sessionsDir,
				});
				if (!found) {
					return {
						content: [{ type: "text", text: `未找到情景记忆卡片：${cleanId}` }],
						details: { found: false, id: cleanId },
					};
				}

				if (deps.sourceIndex) {
					deps.sourceIndex.record({
						kind: "memory_card",
						key: found.card.rootId,
						op: "read",
					});
					persistSourceIndexIfPresent();
				}

				const c = found.card;
				const lines = [
					`# [${c.rootId}] ${c.topic} (status=${c.status}, updated=${c.updatedAt.slice(0, 10)})`,
					`- 项目: ${c.projectLabel ?? "全局/非项目"}`,
					`- 背景前缀: ${c.contextPrefix}`,
					`- 摘要: ${c.summary}`,
					...(c.decisions.length > 0 ? [`- 关键决策:\n  * ${c.decisions.join("\n  * ")}`] : []),
					...(c.openLoops.length > 0 ? [`- 未完待办:\n  * ${c.openLoops.join("\n  * ")}`] : []),
					...(c.entities.length > 0 ? [`- 关联实体: ${c.entities.join(", ")}`] : []),
					...(c.artifacts.length > 0 ? [`- 关联产物: ${c.artifacts.join(", ")}`] : []),
				];

				if (params.include_raw) {
					if (found.raw) {
						lines.push("", "## 原始活跃分支对话切片", found.raw);
					} else if (found.reason === "session_deleted") {
						lines.push(
							"",
							"> [提示] 原始会话 JSONL 已被用户删除 (reason: session_deleted)，以上为持久保留的情景摘要卡片。",
						);
					} else {
						lines.push("", "> [提示] 未在原始会话中找到匹配的节点切片。");
					}
				}

				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						found: true as boolean,
						id: found.card.rootId,
						card: found.card,
						raw: found.raw,
						reason: found.reason,
					},
				};
			},
		});
	}

	// 5. `/reindex [<path>] [--pages <range>] [--full]`
	pi.registerCommand("reindex", {
		description: "增量重扫或全量重建本地混合检索索引（用法：/reindex [<path>] [--pages 1-20] [--full]）",
		handler: async (args, ctx) => {
			if (deps.writerLock && !deps.writerLock.canWriteWorkspace()) {
				const err = new AssistantError(
					"LOCK_TIMEOUT",
					"当前会话处于只读模式（另一存活实例持有 state/writer.lock），无法执行 /reindex 写入索引。",
				);
				if (ctx.hasUI) ctx.ui.notify(err.message, "warning");
				else console.log(err.message);
				return;
			}

			const parsed = parseReindexCommandArgs(args);
			const explicitPages = parsed.pagesSpec ? parseExplicitPageRangeSpec(parsed.pagesSpec) : undefined;

			const summary = await knowledgeDb.syncWorkspaceIndex(deps.workspace, {
				mode: "reindex",
				fullRebuild: parsed.fullRebuild,
				targetPath: parsed.targetPath,
				explicitAllowedOcrPages: explicitPages,
				ocrCache,
				pdfOptions: {
					ocrCache,
					ocrInvoker: deps.ocrInvoker,
					explicitAllowedOcrPages: explicitPages,
				},
			});

			let memRebuildNote = "";
			if (parsed.fullRebuild && deps.memoryIndexDb && deps.eventStore) {
				const suppressed = deps.profileStore?.readSuppressedItems() ?? [];
				const memRes = await deps.memoryIndexDb.rebuildFromTruth(deps.eventStore, suppressed);
				memRebuildNote = `；M2 情景记忆库已重放 ${memRes.replayedEvents} 条事件（活跃卡片 ${memRes.activeCards} 张）`;
			}

			const lines = [
				`索引${parsed.fullRebuild ? "全量重建" : "增量同步"}完成：入库 ${summary.indexedFiles} 个文件，跳过 ${summary.skippedFiles} 个，移除 ${summary.removedFiles} 个失效文件，不支持格式 ${summary.unsupportedFiles} 个，总分块 ${summary.totalChunks}（已补算向量 ${summary.embeddedChunks}）${memRebuildNote}。`,
			];
			if (summary.scannedPdfNotices.length > 0) {
				lines.push(
					`待 OCR 扫描页提示：${summary.scannedPdfNotices.map((n) => `${n.relPath}(p${n.pages.join(",")})`).join("；")}（可指定 /reindex <file> --pages 1-20 显式授权云端 OCR）。`,
				);
			}
			if (summary.warnings.length > 0) {
				lines.push(`提示/警告（${summary.warnings.length}）：${summary.warnings.slice(0, 3).join("；")}`);
			}

			const output = lines.join("\n");
			if (ctx.hasUI) {
				ctx.ui.notify(output, summary.warnings.length > 0 ? "warning" : "info");
			} else {
				console.log(output);
			}
		},
	});

	return {
		knowledgeDb,
		retriever,
		ocrCache,
	};
}
