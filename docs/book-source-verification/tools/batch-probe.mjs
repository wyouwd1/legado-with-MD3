/**
 * 批量实测书源：对 sources.json 里每个文本源跑一遍完整链路
 *   reach → search → info → toc → content
 * 只读调用插件的引擎桥（不改插件目录里的任何文件）。
 *
 * 用法：
 *   node batch-probe.mjs [limit]
 * 环境变量：
 *   CONC=5          并发槽数
 *   JOB_TIMEOUT=30000  单源超时(ms)
 *   KEYS=修仙,剑     关键词（第一个为主，搜索无结果时用第二个重试）
 *   OUT=...         结果 JSON 路径
 */
import fs from "node:fs";
import path from "node:path";
import { createEngineBridge } from "/home/zx/.pi-web/plugins/legado-web/engine-bridge.mjs";

const DIR = "/home/zx/.pi-web/legado-web";
const sources = JSON.parse(fs.readFileSync(path.join(DIR, "sources.json"), "utf8"));

const LIMIT = Number(process.argv[2] || 0);
const CONC = Number(process.env.CONC || 5);
const TIMEOUT = Number(process.env.JOB_TIMEOUT || 30000);
const KEYS = String(process.env.KEYS || "修仙,剑").split(",").map((s) => s.trim()).filter(Boolean);
const OUT = process.env.OUT || path.join(DIR, ".pi", "probe", "batch-probe-result.json");

const list = LIMIT > 0 ? sources.slice(0, LIMIT) : sources;

const slim = (r, key) => ({
	name: r?.source?.name,
	url: r?.source?.url,
	key,
	ok: !!r?.ok,
	conclusion: r?.conclusion ?? "(无结论)",
	ms: r?.ms ?? null,
	ruleErrors: r?.ruleErrors ?? null,
	stepFail: (r?.steps ?? []).filter((s) => !s.ok).map((s) => `${s.name}: ${s.error ?? ""}`),
	stepInfo: Object.fromEntries((r?.steps ?? []).map((s) => [s.name, s.info ?? (s.ok ? "ok" : "fail")])),
});

async function probeOne(bridge, source, key) {
	try {
		const r = await bridge.run({ kind: "probe", source, options: { key, mode: "full", dump: "none" } });
		return slim(r, key);
	} catch (e) {
		return {
			name: source.bookSourceName,
			url: source.bookSourceUrl,
			key,
			ok: false,
			conclusion: `任务异常：${e?.message ?? e}`,
			ms: null,
			ruleErrors: null,
			stepFail: [],
			stepInfo: {},
		};
	}
}

const results = new Array(list.length);
let cursor = 0;
let done = 0;
const t0 = Date.now();

async function worker() {
	const bridge = createEngineBridge({ jobTimeoutMs: TIMEOUT });
	try {
		for (;;) {
			const i = cursor++;
			if (i >= list.length) break;
			const s = list[i];
			let r = await probeOne(bridge, s, KEYS[0]);
			// 只有"搜索无结果"才换关键词重试（其他失败重试没意义，纯浪费时间）
			if (!r.ok && /搜索无结果/.test(r.conclusion) && KEYS[1]) {
				const r2 = await probeOne(bridge, s, KEYS[1]);
				if (r2.ok || r2.stepInfo?.search) {
					r = { ...r2, firstKeyNoResult: true };
				}
			}
			results[i] = { i, group: s.bookSourceGroup, ...r };
			done++;
			const tag = results[i].ok ? "OK  " : "FAIL";
			const eta = Math.round(((Date.now() - t0) / done) * (list.length - done) / 1000);
			console.log(`[${done}/${list.length} eta=${eta}s] ${tag} ${s.bookSourceName} :: ${results[i].conclusion}`);
		}
	} finally {
		bridge.dispose();
	}
}

await Promise.all(Array.from({ length: Math.min(CONC, Math.max(1, list.length)) }, worker));

const isFull = (r) => /完整链路正常/.test(r.conclusion);
const full = results.filter(isFull);
const partial = results.filter((r) => r.ok && !isFull(r));
const searchable = results.filter((r) => /^搜索正常|^详情正常|^目录正常/.test(r.conclusion));
const failed = results.filter((r) => !r.ok);

const summary = {
	generatedAt: new Date().toISOString(),
	total: list.length,
	elapsedSec: Math.round((Date.now() - t0) / 1000),
	keys: KEYS,
	counts: { fullPipeline: full.length, okPartial: partial.length, failed: failed.length },
	full: full.map((r) => ({ name: r.name, url: r.url, info: r.stepInfo })),
	partial: partial.map((r) => ({ name: r.name, url: r.url, conclusion: r.conclusion })),
	failed: failed.map((r) => ({ name: r.name, url: r.url, conclusion: r.conclusion, stepFail: r.stepFail })),
};

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ summary, items: results }, null, 2));

console.log("\n===== 汇总 =====");
console.log(`共 ${list.length} 条，用时 ${summary.elapsedSec}s`);
console.log(`完整可用(搜索+详情+目录+正文全通): ${full.length}`);
console.log(`部分可用: ${partial.length}`);
console.log(`不可用: ${failed.length}`);
console.log(`\n--- 完整可用清单 ---\n${full.map((r) => `${r.name} | ${r.url}`).join("\n")}`);
console.log(`\n--- 部分可用 ---\n${partial.map((r) => `${r.name} | ${r.conclusion}`).join("\n")}`);
console.log(`\n结果文件: ${OUT}`);
