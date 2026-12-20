#!/usr/bin/env node
// Runner & Requirement-Coverage Report Generator for the installed `pi-assistant` black-box E2E suite.
// Executes all `suites/*.e2e.test.mjs` files sequentially via `node:test` against the installed binary
// and writes detailed JSON + Markdown reports to `.artifacts/personal-assistant-e2e-report/`.

import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { run } from "node:test";
import { E2E_ROOT, REPORT_DIR, resolveInstalledAssistant } from "./lib/env.mjs";

const installed = resolveInstalledAssistant();
const suitesDir = join(E2E_ROOT, "suites");
const suiteFiles = readdirSync(suitesDir)
	.filter((f) => f.endsWith(".e2e.test.mjs"))
	.sort()
	.map((f) => join(suitesDir, f));

console.log(`Target binary: ${installed.cmdPath} (v${installed.version})`);
console.log(`Running ${suiteFiles.length} black-box E2E suites...\n`);

const results = [];
const reqStats = new Map();

function extractReqTags(title) {
	const matches = String(title).match(/\[PA-[A-Z0-9-]+\]/g) ?? [];
	return matches.map((m) => m.slice(1, -1));
}

function recordReq(tag, status, testName) {
	const entry = reqStats.get(tag) ?? { reqId: tag, passed: 0, failed: 0, skipped: 0, tests: [] };
	if (status === "pass") entry.passed += 1;
	else if (status === "skip") entry.skipped += 1;
	else entry.failed += 1;
	entry.tests.push({ name: testName, status });
	reqStats.set(tag, entry);
}

const startedAt = new Date();
const stream = run({
	files: suiteFiles,
	concurrency: false,
	isolation: "process",
	timeout: 120_000,
});

for await (const event of stream) {
	if (event.type === "test:pass") {
		if (event.data.nesting !== 0) continue;
		const status = event.data.skip ? "skip" : "pass";
		const rec = {
			suite: basename(event.data.file ?? "unknown"),
			name: event.data.name,
			status,
			durationMs: Math.round(event.data.details?.duration_ms ?? 0),
			skipReason: typeof event.data.skip === "string" ? event.data.skip : undefined,
			reqs: extractReqTags(event.data.name),
		};
		results.push(rec);
		for (const tag of rec.reqs) recordReq(tag, status, rec.name);
		const icon = status === "skip" ? "SKIP" : "PASS";
		console.log(`[${icon}] ${rec.suite} :: ${rec.name} (${rec.durationMs}ms)${rec.skipReason ? ` -- ${rec.skipReason}` : ""}`);
	} else if (event.type === "test:fail") {
		if (event.data.nesting !== 0) continue;
		const err = event.data.details?.error;
		const errMsg = err?.cause?.message ?? err?.message ?? String(err ?? "unknown error");
		const rec = {
			suite: basename(event.data.file ?? "unknown"),
			name: event.data.name,
			status: "fail",
			durationMs: Math.round(event.data.details?.duration_ms ?? 0),
			error: errMsg,
			reqs: extractReqTags(event.data.name),
		};
		results.push(rec);
		for (const tag of rec.reqs) recordReq(tag, "fail", rec.name);
		console.log(`[FAIL] ${rec.suite} :: ${rec.name} (${rec.durationMs}ms)\n       -> ${errMsg.split(/\r?\n/).slice(0, 6).join("\n       -> ")}`);
	}
}

const finishedAt = new Date();
const total = results.length;
const passed = results.filter((r) => r.status === "pass").length;
const skipped = results.filter((r) => r.status === "skip").length;
const failed = results.filter((r) => r.status === "fail").length;

const summary = {
	generatedAt: finishedAt.toISOString(),
	durationMs: finishedAt.getTime() - startedAt.getTime(),
	target: {
		cmdPath: installed.cmdPath,
		installDir: installed.installDir,
		version: installed.version,
	},
	totals: { total, passed, skipped, failed },
	requirements: [...reqStats.values()].sort((a, b) => a.reqId.localeCompare(b.reqId)),
	cases: results,
};

mkdirSync(REPORT_DIR, { recursive: true });
const jsonPath = join(REPORT_DIR, "latest-report.json");
const mdPath = join(REPORT_DIR, "latest-report.md");

writeFileSync(jsonPath, JSON.stringify(summary, null, 2), "utf8");

const mdLines = [
	"# Personal Assistant 已安装版黑盒 E2E 测试报告",
	"",
	`- 生成时间：\`${summary.generatedAt}\``,
	`- 测试目标：\`${installed.cmdPath}\`（\`v${installed.version}\`）`,
	`- 总耗时：\`${(summary.durationMs / 1000).toFixed(1)}s\``,
	`- 用例汇总：总计 **${total}** | 通过 **${passed}** | 跳过 **${skipped}** | 失败 **${failed}**`,
	"",
	"## 需求覆盖汇总（`PA-*`）",
	"",
	"| 需求编号 | 通过 | 跳过 | 失败 | 状态 |",
	"| :--- | :---: | :---: | :---: | :---: |",
];

for (const req of summary.requirements) {
	const state = req.failed > 0 ? "FAIL" : req.passed > 0 ? "PASS" : "SKIP";
	mdLines.push(`| \`${req.reqId}\` | ${req.passed} | ${req.skipped} | ${req.failed} | **${state}** |`);
}

mdLines.push("", "## 用例执行明细", "", "| 套件 | 用例 | 状态 | 耗时 |", "| :--- | :--- | :---: | :---: |");
for (const c of results) {
	const badge = c.status === "pass" ? "PASS" : c.status === "skip" ? "SKIP" : "FAIL";
	mdLines.push(`| \`${c.suite}\` | ${c.name.replace(/\|/g, "\\|")} | ${badge} | ${c.durationMs}ms |`);
}

if (failed > 0) {
	mdLines.push("", "## 失败详情", "");
	for (const c of results.filter((r) => r.status === "fail")) {
		mdLines.push(`### ${c.suite} :: ${c.name}`, "", "```text", c.error ?? "", "```", "");
	}
}

writeFileSync(mdPath, `${mdLines.join("\n")}\n`, "utf8");

console.log(`\nSummary: total=${total} passed=${passed} skipped=${skipped} failed=${failed}`);
console.log(`JSON report: ${jsonPath}`);
console.log(`MD report:   ${mdPath}`);

if (failed > 0) {
	process.exitCode = 1;
}
