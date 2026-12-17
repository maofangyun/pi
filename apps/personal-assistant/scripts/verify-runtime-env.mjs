#!/usr/bin/env node
// Windows 1A runtime environment verification script:
// 1. node:sqlite + FTS5 (unicode61)
// 2. node:sqlite loadExtension(sqlite-vec) prebuilt DLL
// 3. sqlite-vec metadata prefilter support vs 30->120 oversampling post-filter
// 4. Intl.Segmenter("zh-CN", { granularity: "word" }) (full-icu)

import { DatabaseSync } from "node:sqlite";

async function verifyRuntimeEnvironment() {
	const report = {
		nodeVersion: process.version,
		platform: process.platform,
		arch: process.arch,
		fts5Supported: false,
		sqliteVecLoaded: false,
		sqliteVecVersion: null,
		sqliteVecLoadablePath: null,
		sqliteVecMetadataPrefilterSupported: false,
		recommendedVectorFilterStrategy: "oversample_post_filter_30_to_120",
		zhSegmenterSupported: false,
		zhSegmentSample: [],
		errors: [],
	};

	// 1. Verify Intl.Segmenter("zh-CN", { granularity: "word" })
	try {
		const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
		const sample = "导出供Excel打开的中文CSV默认使用UTF-8-BOM";
		const words = [];
		for (const seg of segmenter.segment(sample)) {
			if (seg.isWordLike) {
				words.push(seg.segment);
			}
		}
		report.zhSegmentSample = words;
		report.zhSegmenterSupported = words.length >= 5 && words.includes("中文");
	} catch (error) {
		report.errors.push(`Intl.Segmenter(zh-CN) failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	// 2. Verify node:sqlite + FTS5 + sqlite-vec
	let db;
	try {
		db = new DatabaseSync(":memory:", { allowExtension: true });
	} catch (error) {
		report.errors.push(`node:sqlite DatabaseSync failed: ${error instanceof Error ? error.message : String(error)}`);
		return report;
	}

	try {
		db.exec("CREATE VIRTUAL TABLE test_fts USING fts5(id UNINDEXED, content_segmented, tokenize='unicode61');");
		db.prepare("INSERT INTO test_fts(id, content_segmented) VALUES (?, ?)").run("c1", "财务 报表 CSV 导出 规范");
		const rows = db
			.prepare("SELECT id, bm25(test_fts) AS rank FROM test_fts WHERE test_fts MATCH ? ORDER BY rank")
			.all('"CSV" OR "规范"');
		report.fts5Supported = Array.isArray(rows) && rows.length === 1 && rows[0].id === "c1";
	} catch (error) {
		report.errors.push(`FTS5 check failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	try {
		const sqliteVec = await import("sqlite-vec");
		const loadablePath = sqliteVec.getLoadablePath();
		report.sqliteVecLoadablePath = loadablePath;
		if (typeof db.enableLoadExtension === "function") {
			db.enableLoadExtension(true);
		}
		db.loadExtension(loadablePath);
		const verRow = db.prepare("SELECT vec_version() AS version").get();
		report.sqliteVecVersion = verRow?.version ?? null;
		report.sqliteVecLoaded = Boolean(report.sqliteVecVersion);

		// Verify basic vec0 KNN query with Float32Array
		db.exec("CREATE VIRTUAL TABLE test_vec_basic USING vec0(chunk_id TEXT PRIMARY KEY, embedding FLOAT[4]);");
		const v1 = new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer);
		const v2 = new Uint8Array(new Float32Array([0, 1, 0, 0]).buffer);
		db.prepare("INSERT INTO test_vec_basic(chunk_id, embedding) VALUES (?, ?)").run("chk-1", v1);
		db.prepare("INSERT INTO test_vec_basic(chunk_id, embedding) VALUES (?, ?)").run("chk-2", v2);
		const knnRows = db
			.prepare("SELECT chunk_id, distance FROM test_vec_basic WHERE embedding MATCH ? AND k = 1")
			.all(v1);
		if (!Array.isArray(knnRows) || knnRows.length !== 1 || knnRows[0].chunk_id !== "chk-1") {
			throw new Error(`Unexpected vec0 KNN result: ${JSON.stringify(knnRows)}`);
		}

		// 3. Test sqlite-vec metadata column prefiltering support
		try {
			db.exec(
				"CREATE VIRTUAL TABLE test_vec_meta USING vec0(chunk_id TEXT PRIMARY KEY, doc_type TEXT, dir_prefix TEXT, embedding FLOAT[4]);",
			);
			db.prepare("INSERT INTO test_vec_meta(chunk_id, doc_type, dir_prefix, embedding) VALUES (?, ?, ?, ?)").run(
				"m1",
				"note",
				"knowledge/notes/finance",
				v1,
			);
			db.prepare("INSERT INTO test_vec_meta(chunk_id, doc_type, dir_prefix, embedding) VALUES (?, ?, ?, ?)").run(
				"m2",
				"raw_doc",
				"evidence/raw_docs/finance",
				v1,
			);
			const filtered = db
				.prepare("SELECT chunk_id FROM test_vec_meta WHERE embedding MATCH ? AND k = 1 AND doc_type = ?")
				.all(v1, "raw_doc");
			if (Array.isArray(filtered) && filtered.length === 1 && filtered[0].chunk_id === "m2") {
				// Note: tags (array membership) still cannot be natively prefiltered in vec0 metadata columns,
				// so record whether scalar metadata prefiltering works and note hybrid strategy.
				report.sqliteVecMetadataPrefilterSupported = true;
				report.recommendedVectorFilterStrategy = "native_scalar_prefilter_plus_oversample_for_tags";
			}
		} catch {
			report.sqliteVecMetadataPrefilterSupported = false;
			report.recommendedVectorFilterStrategy = "oversample_post_filter_30_to_120";
		}
	} catch (error) {
		report.errors.push(`sqlite-vec check failed: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		db.close();
	}

	return report;
}

const isCli = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));
if (isCli || process.argv.includes("--json") || process.argv[1]?.endsWith("verify-runtime-env.mjs")) {
	const report = await verifyRuntimeEnvironment();
	console.log(JSON.stringify(report, null, 2));
	if (!report.fts5Supported || !report.zhSegmenterSupported || !report.sqliteVecLoaded) {
		process.exitCode = 1;
	}
}

export { verifyRuntimeEnvironment };
