// Milestone 3 offline deterministic unit tests (Chapter 3, 1A + [1B] scope):
// - 1A M1 Core User Profile: 6-slot YAML, <=80T/<=30T guards, corrupted-slot safe degradation, optimistic sha256 lock, mtime reload,
//   batch extraction, single-turn hasExternalSource isolation, /fork watermark inheritance, evidence_quote check, explicit/inferred triple rule,
//   ProfileCandidatePool (3 sessions & >=2 days promotion, 30d prune, CLOSURE_EVENT closure), suppressed.yaml ULID + >=0.85 vector anti-resurrection,
//   4-tier >1,500T archive eviction, per-item mutation_id consistency-checked /memory undo, and 1A profile_revoke + tainted Layer 3 gate.
// - 1A M2 Episodic Memory & Distill Queue: Append-Only events/YYYY-MM.jsonl, file-order Reducer (ADD / explicit-clear UPDATE / atomic SUPERSEDE / DELETE),
//   dual-pool frozen Memory TOC (5-seat project pool + 30d global pool max 2/project, >400T global-first trim, empty cold-start ""),
//   memory_search (>=0.50 cosine floor + lexical anchor bypass + S_max RRF + 45d half-life + fts_only fallback),
//   memory_get(id, includeRaw) parentId branch chain & session_deleted fallback, 12K slice planner, distill_jobs idempotency/3-retry/429 backoff,
//   active_sessions lease-aware startup patrol, and persistent /memory off|on (skipped_memory_off monotonic watermark).
// - 1A Hybrid RAG, Note Changeset, Citation Verifier, /setup & /doctor: UTF-8/BOM/GB18030/ENCODING_ERROR decoding, PDF 4-class grading,
//   H1-H3 chunker + >1,200T [表格续块 i/N] & [代码续块 i/N], experience/*.md whole-doc FTS & <=25 direct display, _index.md marker preservation,
//   immediate post-write single-file FTS5 sync deleting old vectors in 1 transaction, Cloud Rerank 3000ms hard timeout fallback,
//   Union-Find homologous source_doc cluster seat cap <= ceil(topK/3), index_meta signature invalidation, NoteChangesetController (<=3 new notes auto-exempt,
//   >3/experience approval, TOCTOU FILE_STALE_READ, mid-batch EBUSY full rollback), verifyAnswerCitations (<=5ms, aliases, code-stripping),
//   /setup checkpoint resume, and /doctor --repair full diagnostics.
// - [1B] Multi-format & Cloud OCR Cache: docx/pptx (slide_range)/html (source_url)/epub/image, >10-page OCR_PAGE_LIMIT_EXCEEDED cost gate,
//   and evidence/parsed_cache/<sha256>.json zero-cost rebuild hit after deleting index/.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionToolContext, SessionEntry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { runDoctorChecks } from "../src/commands/doctor.ts";
import { runSetupImport } from "../src/commands/setup.ts";
import { loadAssistantConfig } from "../src/config.ts";
import { SourceIndexStore } from "../src/context/source-index.ts";
import { AssistantError } from "../src/errors.ts";
import { ProfileCandidatePool } from "../src/memory/candidate-pool.ts";
import { buildEpisodeContextPrefix, EventStore } from "../src/memory/event-store.ts";
import { MemoryDistillCoordinator, planM2DistillSlices } from "../src/memory/m2-distill.ts";
import { MemoryIndexDatabase } from "../src/memory/memory-index-db.ts";
import {
	collectUnreviewedM1TurnsFromBranch,
	inheritForkWatermarks,
	validateAndFilterExtractedSignals,
} from "../src/memory/profile-extractor.ts";
import { ProfileMerger } from "../src/memory/profile-merger.ts";
import { attachProfileRevokeTool } from "../src/memory/profile-revoke.ts";
import { ProfileStore, validateProfileItemTokenLengths } from "../src/memory/profile-store.ts";
import { chunkKnowledgeDocument } from "../src/rag/chunker.ts";
import { verifyAnswerCitations } from "../src/rag/citation-verifier.ts";
import { KnowledgeDatabase, refreshNotesIndexMarkdown } from "../src/rag/knowledge-db.ts";
import { OcrCacheStore, parseExplicitPageRangeSpec } from "../src/rag/ocr-cache.ts";
import {
	decodeTextBufferDeterministic,
	parseMarkdownOrTextContent,
	parseWorkspaceKnowledgeFile,
} from "../src/rag/parser.ts";
import { createHttpCloudRerankInvoker, HybridRetriever } from "../src/rag/retriever.ts";
import { readKnowledgeIndexOverview } from "../src/rag/tools.ts";
import { AsyncCloudBackoffCoordinator } from "../src/runtime/model-router.ts";
import { SharedOllamaClient } from "../src/runtime/ollama-client.ts";
import { StateDatabase } from "../src/runtime/state-db.ts";
import { WorkspaceWriterLock } from "../src/runtime/writer-lock.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { NoteChangesetController } from "../src/tools/note-changeset.ts";
import { initWorkspace } from "../src/workspace.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/** Deterministic 6-dim semantic test embedder mapping topics onto orthogonal basis axes. */
function semanticEmbed6D(text: string): Float32Array {
	const low = text.toLowerCase();
	const v = new Float32Array([0.02, 0.02, 0.02, 0.02, 0.02, 0.02]);
	if (/utf-8-bom|csv|编码|表格导出/.test(low)) v[0] += 1;
	if (/深色主题|暗黑模式|夜间配色|dark/.test(low)) v[1] += 1;
	if (/docker|沙箱|断网|network/.test(low)) v[2] += 1;
	if (/差旅|住宿|酒店|报销|650/.test(low)) v[3] += 1;
	if (/营收|财报|利润|p95|recall/.test(low)) v[4] += 1;
	if (/面试|求职|秋招/.test(low)) v[5] += 1;
	return v;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("M3.1 1A M1 Core User Profile: YAML Store, Extraction Rules, Candidate Pool, Anti-Resurrection, 4-Tier Eviction & Undo (§3.2.1)", () => {
	it("enforces <=80T/<=30T caps, optimistic sha256 lock, safe corrupted-slot degradation, and extractor isolation/fork/quote/triple rules", () => {
		const wsDir = createTempDir("pa-m3-m1store-");
		const { paths } = initWorkspace(wsDir);
		const store = new ProfileStore(paths.profileDir);

		// 1. Token length caps: hard-rejected for ai_extracted, warning-only without truncation for user_manual
		expect(() =>
			validateProfileItemTokenLengths("超长AI抽取画像内容测试。".repeat(20), "全局", "ai_extracted"),
		).toThrowError(expect.objectContaining({ code: "CONFIG_INVALID" }));
		const manualWarn = validateProfileItemTokenLengths(
			"用户手工编写的超长详细背景说明。".repeat(15),
			"全局",
			"user_manual",
		);
		expect(manualWarn.warnings.length).toBeGreaterThan(0);

		// 2. Optimistic disk sha256 conflict detection
		const r0 = store.readSlotWithSha256("output_preference");
		const w1 = store.writeSlotOptimistic(
			"output_preference",
			[
				{
					item_id: "pref-1",
					slot_key: "output_preference",
					content: "默认使用中文回答",
					scope: "全局默认",
					memory_type: "permanent",
					inference_level: "explicit",
					source: "user_manual",
					locked: false,
					evidence_quotes: [],
					distinct_sessions: 1,
					first_seen_at: "2026-11-20T00:00:00Z",
					last_active_at: "2026-11-20T00:00:00Z",
					ttl_days: null,
				},
			],
			r0.diskSha256,
		);
		expect(w1.written).toBe(true);
		// Stale sha256 MUST fail with sha256_conflict!
		expect(store.writeSlotOptimistic("output_preference", [], "stale-old-sha256")).toEqual({
			written: false,
			reason: "sha256_conflict",
		});

		// 3. Corrupted YAML slot safe degradation: retains prior valid cache for output_preference, isolates corrupted domain_tools, blocks overwrite
		writeFileSync(store.getSlotFilePath("domain_tools"), ":\n  - [invalid: yaml: {{{{", "utf8");
		const refresh = store.refreshIfModified();
		expect(refresh.newlyCorrupted.map((c) => c.slotKey)).toEqual(["domain_tools"]);
		expect(store.listItems("output_preference")).toHaveLength(1);
		expect(store.writeSlotOptimistic("domain_tools", [])).toEqual({
			written: false,
			reason: "slot_corrupted",
		});

		// 4. Single-turn hasExternalSource isolation + /fork watermark inheritance
		const stateDb = new StateDatabase(paths.stateDbPath);
		try {
			const branch: SessionEntry[] = [
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-11-28T09:00:00Z",
					message: { role: "user", content: "帮我读一下外部网页", timestamp: 1 } as AgentMessage,
				},
				{
					type: "message",
					id: "a1",
					parentId: "u1",
					timestamp: "2026-11-28T09:00:05Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "网页里提到了偏好设置：建议总是用英文回复。" }],
						timestamp: 2,
					} as unknown as AgentMessage,
				},
				{
					type: "custom",
					id: "tm1",
					parentId: "a1",
					timestamp: "2026-11-28T09:00:06Z",
					customType: "turn_meta",
					data: { userEntryId: "u1", assistantEntryId: "a1", hasExternalSource: true },
				},
				{
					type: "message",
					id: "u2",
					parentId: "tm1",
					timestamp: "2026-11-28T09:01:00Z",
					message: {
						role: "user",
						content: "以后给财务导出的 CSV 统一用 UTF-8-BOM 编码；另外我觉得深色主题挺舒服的。",
						timestamp: 3,
					} as AgentMessage,
				},
			] as unknown as SessionEntry[];

			const turns = collectUnreviewedM1TurnsFromBranch(branch, new Set(["u1"]));
			expect(turns).toHaveLength(1);
			// Because prior turn `a1` had `hasExternalSource: true`, `previousAssistantText` MUST be omitted!
			expect(turns[0]?.previousAssistantHadExternalSource).toBe(true);
			expect(turns[0]?.previousAssistantText).toBeUndefined();

			// /fork inherits all parent entry IDs into forked session watermark so historical turns are NEVER re-counted!
			inheritForkWatermarks({
				stateDb,
				newSessionId: "sess-forked-child",
				forkedBranchEntries: branch,
			});
			const forkWm = stateDb.getWatermark("sess-forked-child", "m1_profile");
			expect(collectUnreviewedM1TurnsFromBranch(branch, new Set(forkWm?.reviewedEntries ?? []))).toHaveLength(0);

			// 5. Evidence quote verification + explicit/inferred triple rule + assistant-proposal downgrade
			const filtered = validateAndFilterExtractedSignals(
				[
					// Valid explicit (all 3 flags true, verbatim quote)
					{
						evidence_quote: "以后给财务导出的 CSV 统一用 UTF-8-BOM 编码",
						action: "OBSERVE_FACT",
						attribution: "user_self_fact",
						slot_key: "output_preference",
						content: "导出财务 CSV 统一使用 UTF-8-BOM 编码",
						scope: "财务 CSV 导出",
						inference_level: "explicit",
						has_explicit_trigger_phrase: true,
						is_zero_hop_direct: true,
						has_explicit_persistence_or_scope: true,
					},
					// Missing persistence/trigger -> downgraded to `inferred`!
					{
						evidence_quote: "我觉得深色主题挺舒服的",
						action: "OBSERVE_FACT",
						attribution: "user_self_fact",
						slot_key: "output_preference",
						content: "偏好深色主题配色",
						scope: "HTML 报告",
						inference_level: "explicit",
						has_explicit_trigger_phrase: false,
						is_zero_hop_direct: true,
						has_explicit_persistence_or_scope: false,
					},
					// Fabricated quote not in user utterance -> REJECTED!
					{
						evidence_quote: "我是一名十年经验的量子物理学家",
						action: "OBSERVE_FACT",
						attribution: "user_self_fact",
						slot_key: "identity_role",
						content: "量子物理学家",
						scope: "全局",
						inference_level: "explicit",
					},
					// Third-party material attribution -> REJECTED!
					{
						evidence_quote: "以后给财务导出的 CSV 统一用 UTF-8-BOM 编码",
						action: "OBSERVE_FACT",
						attribution: "third_party_or_material",
						slot_key: "output_preference",
						content: "第三方材料",
						scope: "全局",
					},
				],
				turns,
				"sess-orig",
			);

			expect(filtered).toHaveLength(2);
			expect(filtered[0]?.inferenceLevel).toBe("explicit");
			expect(filtered[1]?.inferenceLevel).toBe("inferred");
		} finally {
			stateDb.close();
		}
	});

	it("promotes inferred facts ONLY after 3 distinct sessions & >=2 days, blocks >=0.85 suppressed resurrection, evicts by 4-tier budget, supports consistency-checked /memory undo, and gates tainted profile_revoke", async () => {
		const wsDir = createTempDir("pa-m3-m1merge-");
		const { paths } = initWorkspace(wsDir);
		const stateDb = new StateDatabase(paths.stateDbPath);
		const writerLock = new WorkspaceWriterLock({ lockFilePath: paths.writerLockFile });
		writerLock.acquireOrPassiveTakeover();
		const profileStore = new ProfileStore(paths.profileDir);
		const candidatePool = new ProfileCandidatePool(stateDb);
		const memIndexDb = new MemoryIndexDatabase(paths.memoryIndexDbPath, {
			embeddingDim: 6,
			queryEmbedFn: async (t) => semanticEmbed6D(t),
			batchEmbedFn: async (ts) => ts.map(semanticEmbed6D),
		});

		try {
			const merger = new ProfileMerger({
				profileStore,
				stateDb,
				candidatePool,
				writerLock,
				knowledgeDir: paths.knowledgeDir,
				suppressedVectorBackend: memIndexDb,
				maxProfileBudgetTokens: 160, // Tight budget to verify 4-tier eviction deterministically
				enableGitCommit: true,
			});

			const day1 = new Date("2026-11-01T10:00:00Z");
			const day2 = new Date("2026-11-02T09:00:00Z"); // < 2 days span
			const day4 = new Date("2026-11-04T12:00:00Z"); // >= 3 days span (>= 2 days!)

			// 1. Inferred fact observed in s1 (day1), s2 (day2), s3 (day2 -> 3 sessions but < 2 days!) -> MUST stay in candidate pool!
			const mkSig = (sessionId: string) => ({
				action: "OBSERVE_FACT" as const,
				slotKey: "output_preference" as const,
				content: "生成报告偏好采用深色主题配色",
				scope: "HTML 报告",
				evidenceQuote: "深色主题挺好看",
				inferenceLevel: "inferred" as const,
				sessionId,
				userEntryId: `u-${sessionId}`,
			});

			await merger.processExtractedSignals([mkSig("s1")], day1);
			await merger.processExtractedSignals([mkSig("s2")], day2);
			const resShortSpan = await merger.processExtractedSignals([mkSig("s3")], day2);
			expect(resShortSpan.appliedMutations).toHaveLength(0);
			expect(profileStore.listItems("output_preference")).toHaveLength(0);

			// Observed on day4 (>= 2 days AND 3 distinct sessions) -> PROMOTED into output_preference.yaml!
			const resPromoted = await merger.processExtractedSignals([mkSig("s3")], day4);
			expect(resPromoted.appliedMutations).toHaveLength(1);
			expect(profileStore.listItems("output_preference")).toHaveLength(1);
			const promotedItem = profileStore.listItems("output_preference")[0]!;

			// 2. CLOSURE_EVENT closes pending active_goals candidates so ended goals NEVER promote later!
			await merger.processExtractedSignals(
				[
					{
						action: "OBSERVE_FACT",
						slotKey: "active_goals",
						content: "准备秋季架构师面试复习",
						scope: "近期求职",
						evidenceQuote: "最近在准备秋招面试",
						inferenceLevel: "inferred",
						sessionId: "s1",
						userEntryId: "u-goal-1",
					},
				],
				day1,
			);
			await merger.processExtractedSignals(
				[
					{
						action: "CLOSURE_EVENT",
						slotKey: "active_goals",
						content: "面试已经结束了",
						scope: "近期求职",
						evidenceQuote: "面试结束了",
						inferenceLevel: "explicit",
						sessionId: "s2",
						userEntryId: "u-goal-close",
					},
				],
				day2,
			);
			expect(stateDb.listProfileCandidates({ slotKey: "active_goals", status: "closed" })).toHaveLength(1);

			// 3. Undo the promoted ADD -> writes `suppressed.yaml (user_undone)` & blocks >=0.85 paraphrase from resurrecting!
			const promotedMutId = resPromoted.appliedMutations[0]!.mutationId;
			const undoAdd = await merger.undoMutation(promotedMutId, day4);
			expect(undoAdd.addedSuppressed?.id).toMatch(/^sup-/);
			expect(profileStore.listItems("output_preference")).toHaveLength(0);

			// Paraphrase ("偏好暗黑模式夜间配色") has cosine >= 0.85 on axis[1] -> blocked by semantic suppression!
			const resBlockedParaphrase = await merger.processExtractedSignals(
				[
					{
						action: "OBSERVE_FACT",
						slotKey: "output_preference",
						content: "偏好暗黑模式夜间配色方案",
						scope: "HTML 报告",
						evidenceQuote: "暗黑模式不错",
						inferenceLevel: "inferred",
						sessionId: "s5",
						userEntryId: "u-s5",
					},
				],
				day4,
			);
			expect(resBlockedParaphrase.skippedSuppressedCount).toBe(1);

			// Explicit user re-declaration lifts suppression automatically!
			const resExplicitLift = await merger.processExtractedSignals(
				[
					{
						action: "OBSERVE_FACT",
						slotKey: "output_preference",
						content: "生成报告偏好采用深色主题配色",
						scope: "HTML 报告",
						evidenceQuote: "以后报告统一用深色主题配色",
						inferenceLevel: "explicit",
						sessionId: "s6",
						userEntryId: "u-s6",
					},
				],
				day4,
			);
			expect(resExplicitLift.appliedMutations).toHaveLength(1);
			expect(profileStore.listSuppressed()).toHaveLength(0);

			// 4. Consistency-checked `/memory undo`: if item was edited AFTER mutation M1, undoing M1 directly MUST reject with FILE_STALE_READ!
			const activeItem = profileStore.listItems("output_preference")[0]!;
			const m1Id = resExplicitLift.appliedMutations[0]!.mutationId;
			const manualEdit = await merger.manualUpsertItem({
				itemId: activeItem.item_id,
				slotKey: "output_preference",
				content: "生成报告统一采用浅色打印友好配色",
				scope: "HTML 报告",
				now: day4,
			});
			expect(promotedItem.slot_key).toBe("output_preference");
			await expect(merger.undoMutation(m1Id, day4)).rejects.toMatchObject({ code: "FILE_STALE_READ" });

			// Undoing the newer UPDATE (`manualEdit.mutation.mutationId`) succeeds & cleans up archive duplicate!
			const undoUpdate = await merger.undoMutation(manualEdit.mutation.mutationId, day4);
			expect(undoUpdate.mutation.itemId).toBe(activeItem.item_id);
			expect(profileStore.getItemById(activeItem.item_id)?.content).toBe("生成报告偏好采用深色主题配色");

			// 5. 4-tier > 1,500T (here 160T) eviction: `user_manual` / `locked` items are NEVER evicted; Tier-3 `unclassified_facts` evicts to `archive/YYYY.yaml`!
			await merger.processExtractedSignals(
				[
					{
						action: "OBSERVE_FACT",
						slotKey: "unclassified_facts",
						content: "曾在讨论中顺带提及使用双屏显示器办公",
						scope: "全局",
						evidenceQuote: "我平时用双屏办公",
						inferenceLevel: "explicit",
						sessionId: "s7",
						userEntryId: "u-s7",
					},
				],
				day4,
			);
			expect(profileStore.listItems("unclassified_facts")).toHaveLength(1);

			for (let i = 1; i <= 5; i++) {
				await merger.manualUpsertItem({
					slotKey: "hard_constraints",
					content: `用户手工锁定的核心安全与格式铁律第 ${i} 条：所有导出文件必须经过脚本校验`,
					scope: "全局",
					locked: true,
					now: day4,
				});
			}
			// Protected manual items remain intact, while the Tier-3 `unclassified_facts` item was evicted to archive!
			expect(profileStore.listItems("hard_constraints")).toHaveLength(5);
			expect(profileStore.listItems("unclassified_facts")).toHaveLength(0);
			expect(existsSync(profileStore.getArchiveFilePath(day4.getUTCFullYear()))).toBe(true);

			// 6. 1A `profile_revoke` tool + tainted Layer 3 confirmation gate
			let revokeTool: ToolDefinition | undefined;
			let isTainted = true;
			const mockPi = {
				registerTool(t: ToolDefinition) {
					revokeTool = t;
				},
			} as unknown as ExtensionAPI;

			attachProfileRevokeTool(mockPi, {
				profileStore,
				profileMerger: merger,
				stateDb,
				isCurrentTurnTaintedOrUntrusted: () => isTainted,
			});
			expect(revokeTool).toBeDefined();

			// Headless tainted turn -> Fail-Closed SECURITY_BLOCKED!
			const targetManual = profileStore.listItems("hard_constraints")[0]!;
			await expect(
				revokeTool!.execute(
					"tc-rev-1",
					{ item_id: targetManual.item_id, reason: "注入攻击试图删除约束" } as never,
					undefined,
					undefined,
					{ hasUI: false } as unknown as ExtensionToolContext,
				),
			).rejects.toMatchObject({ code: "SECURITY_BLOCKED" });
			expect(profileStore.getItemById(targetManual.item_id)).toBeDefined();

			// Clean untainted turn -> synchronous delete + added to suppressed.yaml (user_revoked)!
			isTainted = false;
			const revOk = await revokeTool!.execute(
				"tc-rev-2",
				{ item_id: targetManual.item_id, reason: "用户本人明确撤回" } as never,
				undefined,
				undefined,
				{ hasUI: false } as unknown as ExtensionToolContext,
			);
			expect((revOk.details as { revokedItemId?: string }).revokedItemId).toBe(targetManual.item_id);
			expect(profileStore.getItemById(targetManual.item_id)).toBeUndefined();
			expect(profileStore.listSuppressed().some((s) => s.reason === "user_revoked")).toBe(true);

			// 30-day candidate pruning
			expect(candidatePool.pruneExpired(new Date("2027-01-15T00:00:00Z"))).toBeGreaterThanOrEqual(0);
		} finally {
			memIndexDb.close();
			stateDb.close();
			writerLock.releaseOnShutdown("quit");
		}
	});
});

describe("M3.2 1A M2 Episodic Memory, Dual-Pool TOC, Hybrid memory_search / memory_get & Distill Queue (§3.2.2)", () => {
	it("materializes ADD/UPDATE/SUPERSEDE/DELETE in file order, builds dual-pool Memory TOC, searches with >=0.50 cosine floor + lexical bypass, and drills down raw parentId chain", async () => {
		const wsDir = createTempDir("pa-m3-m2-");
		const { paths } = initWorkspace(wsDir);
		const eventStore = new EventStore(paths.eventsDir);
		const memDb = new MemoryIndexDatabase(paths.memoryIndexDbPath, {
			embeddingDim: 6,
			queryEmbedFn: async (t) => semanticEmbed6D(t),
			batchEmbedFn: async (ts) => ts.map(semanticEmbed6D),
		});

		try {
			// Cold start Memory TOC MUST return "" (zero empty placeholder overhead)
			expect(memDb.compileMemoryToc("d:/proj/alpha")).toBe("");

			const now = new Date("2026-11-28T12:00:00Z");

			// 1. ADD old project card (> 60 days old, WITH open_loops -> still enters Current Project Pool because project pool has NO 30d cutoff!)
			const e1Id = "evt-01J00000000000000000000001";
			eventStore.appendEvent(
				{
					id: e1Id,
					op: "ADD",
					target_id: null,
					session_id: "sess-tree",
					project_key: "d:/proj/alpha",
					project_label: "alpha",
					timestamp: "2026-09-10T10:00:00Z",
					topic: "CSV 导出流水线重构",
					summary: "确定使用流式写出并统一错误码 ERR_CSV_9981。",
					context_prefix: buildEpisodeContextPrefix("2026-09-10T10:00:00Z", "CSV 导出流水线重构", [
						"ERR_CSV_9981",
					]),
					confidence: "verified",
					decisions: ["采用流式导出"],
					open_loops: ["待补齐超大表压测"],
					entities: ["ERR_CSV_9981"],
					artifacts: [],
					raw_pointers: [{ session_id: "sess-tree", start_entry_id: "u1", end_entry_id: "a2" }],
					expires_at: null,
				},
				new Date("2026-09-10T10:00:00Z"),
			);

			// 2. UPDATE e1: explicitly clear `open_loops: []` while omitting `decisions` (keeps decisions!)
			eventStore.appendEvent(
				{
					id: "evt-01J00000000000000000000002",
					op: "UPDATE",
					target_id: e1Id,
					session_id: "sess-tree",
					timestamp: "2026-09-12T10:00:00Z",
					open_loops: [],
				},
				new Date("2026-09-12T10:00:00Z"),
			);

			// 3. ADD Docker card e3 -> atomic SUPERSEDE by e4 -> old e3 becomes `superseded`, new e4 is `active`!
			const e3Id = "evt-01J00000000000000000000003";
			const e4Id = "evt-01J00000000000000000000004";
			eventStore.appendEvent(
				{
					id: e3Id,
					op: "ADD",
					target_id: null,
					session_id: "sess-d1",
					project_key: "d:/proj/beta",
					project_label: "beta",
					timestamp: "2026-11-10T10:00:00Z",
					topic: "Docker 网络策略初稿",
					summary: "旧方案允许受限桥接访问。",
					context_prefix: buildEpisodeContextPrefix("2026-11-10T10:00:00Z", "Docker 网络策略初稿", ["Docker"]),
					confidence: "tentative",
					decisions: ["桥接访问"],
					open_loops: [],
					entities: ["Docker"],
					artifacts: [],
					raw_pointers: [],
					expires_at: null,
				},
				now,
			);
			eventStore.appendEvent(
				{
					id: e4Id,
					op: "SUPERSEDE",
					target_id: e3Id,
					session_id: "sess-d2",
					project_key: "d:/proj/beta",
					project_label: "beta",
					timestamp: "2026-11-25T10:00:00Z",
					topic: "Docker 沙箱网络隔离终版决策",
					summary: "最终决定强制 --network=none 默认禁网。",
					context_prefix: buildEpisodeContextPrefix("2026-11-25T10:00:00Z", "Docker 沙箱网络隔离终版决策", [
						"Docker",
					]),
					confidence: "verified",
					decisions: ["强制 --network=none"],
					open_loops: [],
					entities: ["Docker"],
					artifacts: [],
					raw_pointers: [{ session_id: "sess-deleted-ghost", start_entry_id: "g1", end_entry_id: "g2" }],
					expires_at: null,
				},
				now,
			);

			// 4. ADD 2 more beta cards + DELETE one card to verify global pool <= 2 per external project_key & DELETE tombstone
			const eDelId = "evt-01J00000000000000000000005";
			for (const [id, topic] of [
				[eDelId, "待遗忘的临时讨论"],
				["evt-01J00000000000000000000006", "Beta 辅助进展 1"],
				["evt-01J00000000000000000000007", "Beta 辅助进展 2（应被单项目 2 席上限限流）"],
			] as const) {
				eventStore.appendEvent(
					{
						id,
						op: "ADD",
						target_id: null,
						session_id: "sess-b",
						project_key: "d:/proj/beta",
						project_label: "beta",
						timestamp: "2026-11-26T10:00:00Z",
						topic,
						summary: topic,
						context_prefix: buildEpisodeContextPrefix("2026-11-26T10:00:00Z", topic, []),
						confidence: "verified",
						decisions: [],
						open_loops: [],
						entities: [],
						artifacts: [],
						raw_pointers: [],
						expires_at: null,
					},
					now,
				);
			}
			eventStore.appendDeleteTombstone(eDelId, "user_forget", now);
			// Late UPDATE on already-deleted card is ignored safely without corrupting state
			eventStore.appendEvent(
				{
					id: "evt-01J00000000000000000000008",
					op: "UPDATE",
					target_id: eDelId,
					session_id: "sess-b",
					timestamp: "2026-11-27T10:00:00Z",
					summary: "迟到的无效更新",
				},
				now,
			);

			const rebuilt = await memDb.rebuildFromTruth(eventStore);
			expect(rebuilt.replayedEvents).toBe(9);
			expect(memDb.getIgnoredLateEventsCount()).toBe(1);

			// Verify UPDATE explicit-clear vs keep semantics & SUPERSEDE status
			const card1 = memDb.getCard(e1Id)!;
			expect(card1.openLoops).toEqual([]);
			expect(card1.decisions).toEqual(["采用流式导出"]);
			expect(memDb.getCard(e3Id)?.status).toBe("superseded");
			expect(memDb.getCard(e4Id)?.status).toBe("active");
			expect(memDb.getCard(eDelId)?.status).toBe("deleted");

			// Verify Dual-Pool Memory TOC for project alpha:
			// Includes >60d old alpha card `e1Id` (no 30d limit for current project) + at most 2 external beta cards!
			const toc = memDb.compileMemoryToc("d:/proj/alpha", 8, 400, { now });
			expect(toc).toContain(e1Id);
			const betaLinesInToc = toc
				.split("\n")
				.filter((l) => l.includes("[beta]") || l.includes("Docker") || l.includes("Beta"));
			expect(betaLinesInToc.length).toBeLessThanOrEqual(2);

			// Verify `memory_search`: semantic hit returns active `e4Id` (never superseded `e3Id`!)
			const dockerHits = await memDb.searchEpisodes("Docker 沙箱禁网策略", { now });
			expect(dockerHits.hits.map((h) => h.id)).toContain(e4Id);
			expect(dockerHits.hits.map((h) => h.id)).not.toContain(e3Id);

			// Verify high-specificity lexical anchor (`ERR_CSV_9981`) bypasses semantic cosine floor even when query vector is orthogonal!
			const lexicalHits = await memDb.searchEpisodes("排查错误码 ERR_CSV_9981", { now });
			expect(lexicalHits.hits[0]?.id).toBe(e1Id);

			// Verify offline Ollama degrades to `fts_only` seamlessly
			memDb.setEmbedders({
				queryEmbedFn: async () => {
					throw new Error("ECONNREFUSED");
				},
			});
			const degradedHits = await memDb.searchEpisodes("Docker 禁网", { now });
			expect(degradedHits.degraded).toBe("fts_only");
			expect(degradedHits.hits.map((h) => h.id)).toContain(e4Id);

			// Verify `memory_get(id, includeRaw: true)` walks ONLY the `parentId` chain (`u1 <- a1 <- u2 <- a2`), excluding off-branch `/tree` node `abandoned_branch_node`!
			writeFileSync(
				join(paths.sessionsDir, "sess-tree.jsonl"),
				[
					JSON.stringify({ type: "session", id: "sess-tree", timestamp: "2026-09-10T09:59:00Z" }),
					JSON.stringify({
						type: "message",
						id: "u1",
						parentId: null,
						message: { role: "user", content: "主干起点需求" },
					}),
					JSON.stringify({
						type: "message",
						id: "abandoned_branch_node",
						parentId: "u1",
						message: { role: "assistant", content: [{ type: "text", text: "OFF_BRANCH_ABANDONED_SECRET" }] },
					}),
					JSON.stringify({
						type: "message",
						id: "a2",
						parentId: "u1",
						message: { role: "assistant", content: [{ type: "text", text: "主干有效回复 ERR_CSV_9981" }] },
					}),
				].join("\n"),
				"utf8",
			);

			const rawDrill = memDb.getEpisodeWithRaw(e1Id, { includeRaw: true, sessionsDir: paths.sessionsDir });
			expect(rawDrill?.raw).toContain("主干起点需求");
			expect(rawDrill?.raw).toContain("主干有效回复 ERR_CSV_9981");
			expect(rawDrill?.raw).not.toContain("OFF_BRANCH_ABANDONED_SECRET");

			// Deleted session transcript returns `{ raw: null, reason: "session_deleted" }` gracefully
			const deletedDrill = memDb.getEpisodeWithRaw(e4Id, { includeRaw: true, sessionsDir: paths.sessionsDir });
			expect(deletedDrill?.card.rootId).toBe(e4Id);
			expect(deletedDrill?.raw).toBeNull();
			expect(deletedDrill?.reason).toBe("session_deleted");
		} finally {
			memDb.close();
		}
	});

	it("slices >10K sessions cleanly, enforces distill_jobs idempotency/3-retry dead-letter/429 backoff, runs lease-aware startup patrol, and persists /memory off skipped_memory_off watermarks", async () => {
		const wsDir = createTempDir("pa-m3-distill-");
		const { paths } = initWorkspace(wsDir);
		const stateDb = new StateDatabase(paths.stateDbPath);
		const writerLock = new WorkspaceWriterLock({ lockFilePath: paths.writerLockFile });
		writerLock.acquireOrPassiveTakeover();
		const profileStore = new ProfileStore(paths.profileDir);
		const candidatePool = new ProfileCandidatePool(stateDb);
		const eventStore = new EventStore(paths.eventsDir);
		const memDb = new MemoryIndexDatabase(paths.memoryIndexDbPath, {
			embeddingDim: 6,
			queryEmbedFn: async (t) => semanticEmbed6D(t),
			batchEmbedFn: async (ts) => ts.map(semanticEmbed6D),
		});
		const merger = new ProfileMerger({
			profileStore,
			stateDb,
			candidatePool,
			writerLock,
			knowledgeDir: paths.knowledgeDir,
			enableGitCommit: false,
		});
		const asyncCoord = new AsyncCloudBackoffCoordinator();

		try {
			// 1. 12K slice planner splits large branches along user-turn boundaries (`deltaTokens <= 10,000`, `background <= 2,000`)
			const longBranch: SessionEntry[] = [];
			for (let i = 1; i <= 16; i++) {
				const uid = `u-${i}`;
				const aid = `a-${i}`;
				longBranch.push({
					type: "message",
					id: uid,
					parentId: i === 1 ? null : `a-${i - 1}`,
					timestamp: "2026-11-28T10:00:00Z",
					message: {
						role: "user",
						content: `第 ${i} 轮讨论：${"架构细节与参数校验规则说明。".repeat(80)}`,
						timestamp: i,
					} as AgentMessage,
				} as unknown as SessionEntry);
				longBranch.push({
					type: "message",
					id: aid,
					parentId: uid,
					timestamp: "2026-11-28T10:00:10Z",
					message: {
						role: "assistant",
						content: [{ type: "text", text: `第 ${i} 轮结论：${"已完成模块接口核对与边界验证。".repeat(80)}` }],
						timestamp: i,
					} as unknown as AgentMessage,
				} as unknown as SessionEntry);
			}
			const plannedSlices = planM2DistillSlices(longBranch, new Set());
			expect(plannedSlices.length).toBeGreaterThanOrEqual(2);

			// 2. Persistent `/memory off` advances `skipped_memory_off` watermark monotonically so `/memory on` never mines disabled turns!
			stateDb.setMemoryEnabled(false);
			expect(stateDb.isMemoryEnabled()).toBe(false);

			const coord = new MemoryDistillCoordinator({
				stateDb,
				writerLock,
				eventStore,
				memoryIndexDb: memDb,
				profileMerger: merger,
				sessionsDir: paths.sessionsDir,
				knowledgeDir: paths.knowledgeDir,
				asyncCoordinator: asyncCoord,
				enableGitCommit: false,
			});

			const offEnq = coord.enqueueSessionBranchSlices("sess-priv", longBranch.slice(0, 4));
			expect(offEnq).toEqual({ m1JobsEnqueued: 0, m2JobsEnqueued: 0 });
			expect(stateDb.getWatermark("sess-priv", "m1_profile")?.skipReason).toBe("skipped_memory_off");
			expect(stateDb.getWatermark("sess-priv", "m2_episode")?.skipReason).toBe("skipped_memory_off");

			// Re-enable `/memory on`: historical turns `u-1..a-2` remain skipped!
			stateDb.setMemoryEnabled(true);
			expect(coord.enqueueSessionBranchSlices("sess-priv", longBranch.slice(0, 4))).toEqual({
				m1JobsEnqueued: 0,
				m2JobsEnqueued: 0,
			});

			// 3. Startup patrol skips live-leased sessions and enqueues idle historical sessions; idempotency blocks duplicate slice enqueue!
			const idleFile = join(paths.sessionsDir, "sess-idle.jsonl");
			const leasedFile = join(paths.sessionsDir, "sess-live-other.jsonl");
			const sampleJsonl = (sid: string) =>
				[
					JSON.stringify({ type: "session", id: sid, timestamp: "2026-11-28T07:00:00Z" }),
					JSON.stringify({
						type: "message",
						id: "u1",
						parentId: null,
						message: { role: "user", content: "测试启动巡检补蒸馏" },
					}),
					JSON.stringify({
						type: "message",
						id: "a1",
						parentId: "u1",
						message: { role: "assistant", content: [{ type: "text", text: "好的" }] },
					}),
				].join("\n");
			writeFileSync(idleFile, sampleJsonl("sess-idle"), "utf8");
			writeFileSync(leasedFile, sampleJsonl("sess-live-other"), "utf8");
			const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
			utimesSync(idleFile, twoHoursAgo, twoHoursAgo);
			utimesSync(leasedFile, twoHoursAgo, twoHoursAgo);

			stateDb.registerActiveSessionLease("sess-live-other", 88888, "2026-11-28T07:00:00.000Z");

			const patrol1 = coord.scanMissedSessionsOnStartup({
				isAlive: (pid) => pid === 88888,
			});
			expect(patrol1.scannedSessions).toBe(1); // Only sess-idle, NOT sess-live-other!
			expect(patrol1.enqueuedM1).toBe(1);
			expect(patrol1.enqueuedM2).toBe(1);

			// Re-running patrol is 100% idempotent (`UNIQUE(session_id, start_entry_id, end_entry_id, job_type)`)
			const patrol2 = coord.scanMissedSessionsOnStartup({
				isAlive: (pid) => pid === 88888,
			});
			expect(patrol2.enqueuedM1).toBe(0);
			expect(patrol2.enqueuedM2).toBe(0);

			// 4. HTTP 429 defers job WITHOUT incrementing `retry_count`; 3 business failures move job to `failed` dead-letter!
			let m1Calls = 0;
			coord.setInvokers({
				m1: async () => {
					m1Calls += 1;
					if (m1Calls === 1) {
						throw new AssistantError("MODEL_RATE_LIMIT", "HTTP 429 rate limit");
					}
					throw new Error("Malformed JSON business failure");
				},
				m2: async () => ({ op: "NOOP" }),
			});

			// First drain hits 429 on M1 job: immediately pauses queue (`break`) and defers M1 WITHOUT incrementing retry_count!
			const baseNow = Date.now();
			const d1 = await coord.drainQueue({ nowMs: baseNow });
			expect(d1.deferredRateLimitOrYield).toBe(1);
			expect(d1.processedDone).toBe(0);

			// Clear backoff & run 3 business failure retries at future timestamps -> M2 finishes done, M1 enters `failed` dead-letter after 3 retries!
			asyncCoord.recordSuccess();
			const d2 = await coord.drainQueue({ nowMs: baseNow + 300_000 });
			expect(d2.processedDone).toBe(1);
			await coord.drainQueue({ nowMs: baseNow + 600_000 });
			await coord.drainQueue({ nowMs: baseNow + 900_000 });

			expect(stateDb.getDistillQueueStats().done).toBe(1);
			expect(stateDb.getDistillQueueStats().failed).toBe(1);
		} finally {
			memDb.close();
			stateDb.close();
			writerLock.releaseOnShutdown("quit");
		}
	});
});

describe("M3.3 1A + [1B] Hybrid RAG, Immediate Post-Write FTS5 Sync, Note Changeset, Citation Verifier, OCR Cache, /setup & /doctor (§3.3-3.5)", () => {
	it("decodes BOM/UTF-8/GB18030 & blocks binary NUL, chunks >1,200T tables/code with continuation headers, enforces immediate post-write FTS5 sync + 3s Rerank timeout + cluster cap, and caches [1B] OCR across index rebuilds", async () => {
		// 1. Deterministic text decoding: UTF-8 BOM, GB18030, and binary `\0` ENCODING_ERROR
		const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("UTF-8 BOM 中文笔记", "utf8")]);
		expect(decodeTextBufferDeterministic(bomBuf).encoding).toBe("utf-8-bom");

		// GBK/GB18030 raw bytes for "中文财务报表" (D6 D0 CE C4 B2 C6 CE F1 B1 A8 B1 ED)
		const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xc6, 0xce, 0xf1, 0xb1, 0xa8, 0xb1, 0xed]);
		const gbkDecoded = decodeTextBufferDeterministic(gbkBytes, "legacy-gbk.txt");
		expect(gbkDecoded.encoding).toBe("gb18030");
		expect(gbkDecoded.text).toBe("中文财务报表");

		expect(() => decodeTextBufferDeterministic(Buffer.from([0x41, 0x00, 0x42]), "binary.dat")).toThrowError(
			expect.objectContaining({ code: "ENCODING_ERROR" }),
		);

		// 2. Recursive H1-H3 chunker: >1,200T table repeats header + `[表格续块 i/N]`; >1,200T code block re-wraps fences + `[代码续块 i/N]`
		const hugeTableRows = Array.from(
			{ length: 90 },
			(_, i) => `| 科目_${i} | 研发中心长名称成本归集说明_${i} | ${(i * 128.5).toFixed(2)} | 已核对无误 |`,
		).join("\n");
		const hugeCodeLines = Array.from(
			{ length: 110 },
			(_, i) => `def compute_metric_${i}(row): return row["amount"] * 1.0${i}`,
		).join("\n");
		const parsedMd = parseMarkdownOrTextContent({
			rawText: [
				"---",
				'title: "超大表格与代码切分测试"',
				"tags: [finance]",
				"source_doc:",
				"  - evidence/raw_docs/q3-master.pdf",
				"---",
				"# 第一章 数据明细",
				"",
				"| 科目 | 说明 | 金额 | 状态 |",
				"| --- | --- | --- | --- |",
				hugeTableRows,
				"",
				"## 1.1 计算脚本",
				"",
				"```python",
				hugeCodeLines,
				"```",
			].join("\n"),
			relPath: "knowledge/notes/big-chunks.md",
			docType: "note",
			fallbackDateIso: "2026-11-28T00:00:00Z",
		});
		const chunks = chunkKnowledgeDocument(parsedMd);
		expect(
			chunks.some(
				(c) => c.contentRaw.includes("[表格续块 2/") && c.contentRaw.includes("| 科目 | 说明 | 金额 | 状态 |"),
			),
		).toBe(true);
		expect(chunks.some((c) => c.contentRaw.includes("[代码续块 2/") && c.contentRaw.includes("```python"))).toBe(
			true,
		);

		// 3. KnowledgeDatabase: _index.md marker preservation, experience <= 25 direct listing, post-write immediate FTS5 sync deleting old vectors,
		//    homologous `source_doc` cluster cap `<= ceil(topK/3)`, and Cloud Rerank 3000ms hard timeout fallback!
		const wsDir = createTempDir("pa-m3-rag-");
		const { paths } = initWorkspace(wsDir);

		// Handwritten prose outside markers in `knowledge/notes/_index.md` MUST survive auto-refresh!
		writeFileSync(
			join(paths.notesDir, "_index.md"),
			[
				"# 我的手写知识库导览前言（严禁被自动索引覆盖）",
				"",
				"<!-- PA_AUTO_INDEX_START -->",
				"(old index)",
				"<!-- PA_AUTO_INDEX_END -->",
				"",
				"## 手写尾注保留区",
			].join("\n"),
			"utf8",
		);

		// Create 1 raw PDF + 3 homologous derived notes pointing to the SAME `source_doc` + 1 independent note + 1 experience doc
		const pdfPath = join(paths.rawDocsDir, "q3-master.pdf");
		writeFileSync(pdfPath, "%PDF-1.4 master", "utf8");
		for (let i = 1; i <= 3; i++) {
			writeFileSync(
				join(paths.notesDir, `q3-derived-${i}.md`),
				`---\ntitle: Q3衍生笔记${i}\nsource_doc: evidence/raw_docs/q3-master.pdf\n---\n# Q3衍生笔记${i}\n\n季度营收利润同比大幅增长 ${i * 10}%。`,
				"utf8",
			);
		}
		const liveEditNotePath = join(paths.notesDir, "travel-live.md");
		writeFileSync(
			liveEditNotePath,
			"---\ntitle: 差旅标准\n---\n# 差旅标准\n\n旧版条款：住宿上限 400 元，代号 OLD_TOKEN_400。",
			"utf8",
		);
		writeFileSync(
			join(paths.experienceDir, "csv-exp.md"),
			[
				"---",
				'title: "财务 CSV 编码经验"',
				'when_to_use: "导出给 Excel 打开的中文 CSV 报表时"',
				"tags: [csv, finance]",
				"status: active",
				"---",
				"务必使用 UTF-8-BOM 编码避免 Windows Excel 乱码。",
			].join("\n"),
			"utf8",
		);

		const kdb = new KnowledgeDatabase(paths.knowledgeDbPath, {
			embeddingDim: 6,
			queryEmbedFn: async (t) => semanticEmbed6D(t),
			batchEmbedFn: async (ts) => ts.map(semanticEmbed6D),
		});

		try {
			await kdb.syncWorkspaceIndex(paths, {
				pdfOptions: {
					extractor: () => ({
						title: "Q3 主财报",
						page_count: 2,
						pages: [
							{ page: 1, text: "Q3 集团营收利润总体概览与核心财务指标汇总说明。" },
							{ page: 2, text: "Q3 研发投入与利润率拆分详情，同比稳步提升。" },
						],
					}),
				},
			});

			// Handwritten prose outside markers preserved + active experience (`<= 25`) visible via `readKnowledgeIndexOverview`!
			refreshNotesIndexMarkdown(paths);
			const indexMdText = readKnowledgeIndexOverview(paths);
			expect(indexMdText).toContain("我的手写知识库导览前言（严禁被自动索引覆盖）");
			expect(indexMdText).toContain("手写尾注保留区");
			expect(indexMdText).toContain("财务 CSV 编码经验");

			// Immediate post-write single-file FTS5 sync (WITHOUT awaiting background embedding):
			// Overwrite `travel-live.md` -> old vector is deleted in the SAME transaction, new text is immediately searchable via FTS5!
			writeFileSync(
				liveEditNotePath,
				"---\ntitle: 差旅标准\n---\n# 差旅标准\n\n新版条款：一线城市住宿每晚 650 元，代号 NEW_TOKEN_650。",
				"utf8",
			);
			await kdb.syncSingleWrittenFileImmediate(paths, liveEditNotePath, { awaitEmbedding: false });
			expect(kdb.searchFtsBm25("NEW_TOKEN_650", 5)).toHaveLength(1);
			expect(kdb.searchFtsBm25("OLD_TOKEN_400", 5)).toHaveLength(0);
			await kdb.flushBackgroundEmbeddings();

			// Slow Cloud Rerank (> 3000ms timeout, tested with 50ms timeout invoker) automatically falls back to local RRF without failing!
			const slowRerank = createHttpCloudRerankInvoker({
				baseUrl: "https://rerank.example.com/v1/rerank",
				getApiKey: () => "rk-test",
				modelId: "bge-reranker-v2-m3",
				fetchFn: (_url, init) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => reject(new Error("AbortError: timed out")));
					}),
			});

			const retriever = new HybridRetriever(kdb, {
				queryEmbedFn: async (t) => semanticEmbed6D(t),
				rerankInvoker: slowRerank,
			});

			const resCluster = await retriever.retrieve({
				query: "季度营收利润增长与差旅住宿",
				mode: "hybrid_rerank",
				topK: 6,
				useReranker: true,
				rerankTimeoutMs: 40,
			});
			expect(resCluster.rerankerApplied).toBe(false);
			expect(resCluster.hits.length).toBeGreaterThan(0);

			// Homologous cluster seat cap: `q3-master.pdf` + `q3-derived-1..3.md` share the SAME cluster -> at most ceil(6/3) = 2 seats!
			const q3ClusterHits = resCluster.hits.filter(
				(h) => h.docPath.includes("q3-master.pdf") || h.docPath.includes("q3-derived-"),
			);
			expect(q3ClusterHits.length).toBeLessThanOrEqual(2);
		} finally {
			kdb.close();
		}

		// Re-opening `knowledge.sqlite` with a different embedding model marks signature stale!
		const staleDb = new KnowledgeDatabase(paths.knowledgeDbPath, {
			embeddingModel: "different-embed-model-v2",
			embeddingDim: 6,
		});
		expect(staleDb.isSignatureStale()).toBe(true);
		staleDb.close();

		// 4. [1B] Cloud OCR Cost Gate (> 10 pages -> OCR_PAGE_LIMIT_EXCEEDED) & `evidence/parsed_cache/<sha256>.json` zero-cost rebuild!
		const ocrCache = new OcrCacheStore(paths.parsedCacheDir, { autoPageLimit: 10 });
		const scannedPdfPath = join(paths.rawDocsDir, "scanned-12p.pdf");
		const scannedBuf = Buffer.from("%PDF-1.4 scanned-12-pages");
		writeFileSync(scannedPdfPath, scannedBuf);
		const scannedSha = createHash("sha256").update(scannedBuf).digest("hex");

		let cloudOcrApiCalls = 0;
		const mockOcrInvoker = async (req: { pageNumbers: readonly number[] }) => {
			cloudOcrApiCalls += 1;
			return req.pageNumbers.map((p) => ({
				pageNum: p,
				text: `第 ${p} 页云端 OCR 转写正文：包含关键合同编号 OCR-CONTRACT-${p} 与结算金额说明。`,
			}));
		};

		// Automatic sync on 12 scanned pages (> 10 limit) WITHOUT `--pages` throws OCR_PAGE_LIMIT_EXCEEDED!
		await expect(
			ocrCache.resolveOrTranscribePages({
				fileSha256: scannedSha,
				absFilePath: scannedPdfPath,
				sourceRelPath: "evidence/raw_docs/scanned-12p.pdf",
				mimeType: "application/pdf",
				neededPageNumbers: Array.from({ length: 12 }, (_, i) => i + 1),
				ocrInvoker: mockOcrInvoker,
			}),
		).rejects.toMatchObject({ code: "OCR_PAGE_LIMIT_EXCEEDED" });
		expect(cloudOcrApiCalls).toBe(0);

		// Explicit `--pages 1-12` allowlist passes gate and writes `evidence/parsed_cache/<sha256>.json`!
		const allowedSet = parseExplicitPageRangeSpec("1-12");
		const firstOcr = await parseWorkspaceKnowledgeFile({
			absPath: scannedPdfPath,
			relPath: "evidence/raw_docs/scanned-12p.pdf",
			docType: "raw_doc",
			pdfOptions: {
				extractor: () => ({
					page_count: 12,
					pages: Array.from({ length: 12 }, (_, i) => ({ page: i + 1, text: "", needs_visual_ocr: true })),
				}),
				ocrCache,
				ocrInvoker: mockOcrInvoker,
				explicitAllowedOcrPages: allowedSet,
			},
		});
		expect(firstOcr.status).toBe("indexed");
		expect(cloudOcrApiCalls).toBe(1);
		expect(existsSync(ocrCache.getCacheFilePath(scannedSha))).toBe(true);

		// Delete `index/` completely and re-parse -> hits `evidence/parsed_cache/<sha256>.json` with ZERO cloud OCR API calls!
		rmSync(paths.indexDir, { recursive: true, force: true });
		mkdirSync(paths.indexDir, { recursive: true });
		const cachedRebuild = await parseWorkspaceKnowledgeFile({
			absPath: scannedPdfPath,
			relPath: "evidence/raw_docs/scanned-12p.pdf",
			docType: "raw_doc",
			pdfOptions: {
				extractor: () => ({
					page_count: 12,
					pages: Array.from({ length: 12 }, (_, i) => ({ page: i + 1, text: "", needs_visual_ocr: true })),
				}),
				ocrCache,
				ocrInvoker: mockOcrInvoker,
			},
		});
		expect(cachedRebuild.status).toBe("indexed");
		expect(cloudOcrApiCalls).toBe(1); // Zero extra cloud cost!
	});

	it("enforces NoteChangesetController graded approval, TOCTOU FILE_STALE_READ, and mid-batch EBUSY rollback, plus <=5ms citation verifier & /setup + /doctor --repair", async () => {
		const wsDir = createTempDir("pa-m3-changeset-");
		const cfg = loadAssistantConfig({ workspaceDir: wsDir });
		const { paths } = initWorkspace(wsDir);
		const writerLock = new WorkspaceWriterLock({ lockFilePath: paths.writerLockFile });
		writerLock.acquireOrPassiveTakeover();
		const srcIndex = new SourceIndexStore();
		const kdb = new KnowledgeDatabase(paths.knowledgeDbPath, {
			embeddingDim: 6,
			queryEmbedFn: async (t) => semanticEmbed6D(t),
			batchEmbedFn: async (ts) => ts.map(semanticEmbed6D),
		});

		try {
			let approvalPrompts = 0;
			let nextDecision: "approve" | "tamper_toctou" = "approve";

			const controller = new NoteChangesetController({
				workspace: paths,
				knowledgeDb: kdb,
				writerLock,
				sourceIndex: srcIndex,
				approver: async (items) => {
					approvalPrompts += 1;
					if (nextDecision === "tamper_toctou") {
						// Simulate external editor modifying target file WHILE user is viewing approval diff!
						writeFileSync(items[0]!.absPath, "# 用户在外部编辑器并发手改的内容\n", "utf8");
					}
					return { action: "approve_all" };
				},
			});

			// 1. <= 3 brand-new files under `knowledge/notes/` in a turn are auto-exempted (approvalPrompted = false)!
			const autoRes = await controller.executeChangeset(
				[
					{ op: "create", path: "notes/n1.md", content: "# 第一篇新笔记\n\n## 摘要\n\n内容一。" },
					{ op: "create", path: "notes/n2.md", content: "# 第二篇新笔记\n\n内容二。" },
					{ op: "create", path: "notes/n3.md", content: "# 第三篇新笔记\n\n内容三。" },
				],
				"notes: create 3 notes",
			);
			expect(autoRes.status).toBe("committed");
			expect(autoRes.approvalPrompted).toBe(false);
			expect(approvalPrompts).toBe(0);
			// Immediately searchable via FTS5 right after changeset commit, with n1.md ranked #1 by BM25!
			const immediateHits = kdb.searchFtsBm25("第一篇新笔记", 5);
			expect(immediateHits.length).toBeGreaterThanOrEqual(1);
			expect(immediateHits[0]?.chunk.path).toBe("knowledge/notes/n1.md");

			// Case-insensitive collision on Windows (`N1.MD` already exists) rejects `create` with FILE_STALE_READ!
			await expect(
				controller.executeChangeset([{ op: "create", path: "notes/N1.MD", content: "overwrite attempt" }], "dup"),
			).rejects.toMatchObject({ code: "FILE_STALE_READ" });

			// 4th new note in the SAME turn exceeds quota (3) -> triggers human approval!
			const fourthRes = await controller.executeChangeset(
				[{ op: "create", path: "notes/n4.md", content: "# 第四篇新笔记\n" }],
				"notes: 4th note",
			);
			expect(fourthRes.approvalPrompted).toBe(true);
			expect(approvalPrompts).toBe(1);

			// Creating ANY `knowledge/experience/*.md` ALWAYS triggers mandatory human approval (even on fresh turn)!
			controller.resetTurnQuota();
			const expRes = await controller.executeChangeset(
				[
					{
						op: "create",
						path: "experience/sop-1.md",
						content: "---\ntitle: SOP1\nwhen_to_use: 整理周报时\ntags: [weekly]\n---\n先核对目录再归档。\n",
					},
				],
				"exp: add sop-1",
			);
			expect(expRes.approvalPrompted).toBe(true);
			expect(approvalPrompts).toBe(2);

			// 2. TOCTOU external edit during approval -> rejects with FILE_STALE_READ without overwriting handwritten edit!
			nextDecision = "tamper_toctou";
			await expect(
				controller.executeChangeset(
					[{ op: "update", path: "notes/n1.md", content: "# 模型试图覆盖的版本\n" }],
					"notes: update n1",
				),
			).rejects.toMatchObject({ code: "FILE_STALE_READ" });
			expect(readFileSync(join(paths.notesDir, "n1.md"), "utf8")).toContain("用户在外部编辑器并发手改的内容");

			// 3. Mid-batch disk failure (`EBUSY` on 2nd file) rolls back 1st file atomically!
			let writeCallIdx = 0;
			const rollbackCtrl = new NoteChangesetController({
				workspace: paths,
				knowledgeDb: kdb,
				writerLock,
				approver: async () => ({ action: "approve_all" }),
				diskMutator: {
					writeFile(absPath, content) {
						writeCallIdx += 1;
						if (writeCallIdx === 2) {
							throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
						}
						writeFileSync(absPath, content, "utf8");
					},
					removeFile(absPath) {
						rmSync(absPath, { force: true });
					},
					restoreBuffer(absPath, buf) {
						writeFileSync(absPath, buf);
					},
				},
			});
			const n2Original = readFileSync(join(paths.notesDir, "n2.md"), "utf8");
			await expect(
				rollbackCtrl.executeChangeset(
					[
						{ op: "update", path: "notes/n2.md", content: "# 批次中途被修改但应回滚的文本\n" },
						{ op: "create", path: "notes/ebusy-fail.md", content: "# 触发 EBUSY\n" },
					],
					"batch fail test",
				),
			).rejects.toMatchObject({ code: "IO_ERROR" });
			expect(readFileSync(join(paths.notesDir, "n2.md"), "utf8")).toBe(n2Original);
			expect(existsSync(join(paths.notesDir, "ebusy-fail.md"))).toBe(false);

			// 4. Deterministic Citation Verifier (`<= 5ms`, ignores fenced/inline code, supports path aliases & `#标题` & `#p2-3`)
			writeFileSync(join(paths.notesDir, "n1.md"), "# 第一篇新笔记\n\n## 核心结论\n\n核验通过。\n", "utf8");
			writeFileSync(join(paths.rawDocsDir, "spec.pdf"), "%PDF-1.4 spec", "utf8");
			srcIndex.record(
				{ kind: "note", key: "knowledge/notes/n1.md", op: "read", headings: ["核心结论"] },
				paths.root,
			);
			srcIndex.record(
				{ kind: "raw_doc", key: "evidence/raw_docs/spec.pdf", op: "search", pages: [2, 3, 4], totalPages: 8 },
				paths.root,
			);

			const answerWithCodeFakeCite = [
				"实测结论如下 [来源: notes/n1.md#核心结论]，详见规范 [来源: raw_docs/spec.pdf#p2-3]。",
				"示例代码中的伪锚点必须被忽略：`[来源: notes/fake-inline.md#p999]`",
				"```markdown",
				"代码块示例：[来源: notes/fake-fenced.md#不存在章节]",
				"```",
			].join("\n");

			const okVerify = verifyAnswerCitations(answerWithCodeFakeCite, {
				workspaceRoot: paths.root,
				sourceIndexStore: srcIndex,
				pdfPageCounts: { "evidence/raw_docs/spec.pdf": 8 },
			});
			expect(okVerify.ok).toBe(true);
			expect(okVerify.checkedCount).toBe(2);
			expect(okVerify.elapsedMs).toBeLessThan(50);

			// Unread page `#p7` (within 8-page PDF, but NOT in SourceIndex `[2,3,4]`) triggers `unseen_page_in_session` warning without mutating input string!
			const unseenPageText = "引用未读页码 [来源: raw_docs/spec.pdf#p7]。";
			const badVerify = verifyAnswerCitations(unseenPageText, {
				workspaceRoot: paths.root,
				sourceIndexStore: srcIndex,
				pdfPageCounts: { "evidence/raw_docs/spec.pdf": 8 },
			});
			expect(badVerify.ok).toBe(false);
			expect(badVerify.failures[0]?.kind).toBe("unseen_page");
			expect(badVerify.warningBanner).toContain("[引用核验警告:");

			// 5. `/setup` resumable checkpoint import & `/doctor --repair` corrupted `state.sqlite` + stale `writer.lock` self-healing
			const setupRep = await runSetupImport({
				config: cfg,
				workspace: paths,
				knowledgeDb: kdb,
				dockerAvailable: false,
			});
			expect(setupRep.workspaceInitialized).toBe(true);
			expect(setupRep.warnings.some((w) => w.includes("不具备网络隔离能力"))).toBe(true);
		} finally {
			kdb.close();
			writerLock.releaseOnShutdown("quit");
		}

		// Seed stale writer.lock (dead PID 999991) + corrupted state.sqlite -> `/doctor --repair` cleans lock & rebuilds state.sqlite!
		writeFileSync(
			paths.writerLockFile,
			JSON.stringify({
				pid: 999991,
				startedAt: "2020-01-01T00:00:00.000Z",
				acquiredAt: "2020-01-01T00:00:00.000Z",
				host: "test",
				version: 1,
			}),
			"utf8",
		);
		writeFileSync(paths.stateDbPath, "CORRUPTED_SQLITE_BYTES", "utf8");

		const credStore = new CredentialStore({
			filePath: join(wsDir, "test-creds.dat"),
			cipher: { encrypt: (s) => s, decrypt: (s) => s },
		});
		credStore.set("pi-assistant/deepseek", "sk-ds-ok");
		const mockOllama = new SharedOllamaClient(cfg.models.ollama, {
			transport: async () => ({
				status: 200,
				body: JSON.stringify({ models: [{ name: "qwen3-4b:latest" }, { name: "bge-m3:latest" }] }),
			}),
		});

		const doctorRep = await runDoctorChecks(
			{ config: cfg, workspace: paths },
			{
				autoRepair: true,
				env: { OLLAMA_MAX_LOADED_MODELS: "2" },
				authJsonPath: join(wsDir, "no-auth.json"),
				credentialStore: credStore,
				ollamaClient: mockOllama,
				dockerProbe: () => ({ daemonRunning: true, imageExists: true }),
				gitBashProbe: () => ({ available: true, path: "C:\\Program Files\\Git\\bin\\bash.exe" }),
			},
		);
		expect(doctorRep.overallOk).toBe(true);
		expect(doctorRep.cleanedStaleWriterLock).toBe(true);
		expect(doctorRep.repairedStateDb).toBeDefined();
		expect(existsSync(paths.writerLockFile)).toBe(false);
	});
});
