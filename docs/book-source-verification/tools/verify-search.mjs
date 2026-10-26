/**
 * 搜索验证器：对一批书源跑真实搜索，判断能否搜到目标书。
 *
 * 用法：
 *   node verify-search.mjs <输入文件或目录> [输出json]
 * 环境变量：
 *   KEY=我有一个修仙模拟器   搜索关键词
 *   NEEDLE=修仙模拟器        书名匹配子串（命中即算验证通过）
 *   CONC=6                   并发 worker 数
 *   JOB_TIMEOUT=25000        单源超时 ms
 *   ONLY_SEARCH=1            只跑搜索（默认）
 *
 * 输入：任意 JSON 文件或目录（目录递归），文件里是书源数组（或 {bookSources:[...]}）。
 * 输出：{ stats, verified:[...], searchableNoMatch:[...], failed:[...] }
 *   verified            = 搜索结果里确实包含目标书（用户的硬判据）
 *   searchableNoMatch   = 搜索有结果但没这本（源本身能搜）
 *   failed              = 无结果/报错/超时
 */
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

const HOST = new URL("./verify-host.mjs", import.meta.url);
const ROOT = "/home/zx/.pi-web/legado-web";

const input = process.argv[2] ?? path.join(ROOT, "sources", "incoming");
const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
const outPath = process.argv[3] ?? path.join(ROOT, "sources", "verified", `search-verify-${stamp}.json`);

const KEY = process.env.KEY ?? "我有一个修仙模拟器";
const NEEDLE = process.env.NEEDLE ?? "修仙模拟器";
const EXACT = process.env.EXACT ?? KEY;
const CONC = Number(process.env.CONC ?? 6);
const TIMEOUT = Number(process.env.JOB_TIMEOUT ?? 25000);

// ---------- 收集书源 ----------
const files = [];
(function walk(p) {
	let st;
	try {
		st = fs.statSync(p);
	} catch {
		return;
	}
	if (st.isDirectory()) for (const e of fs.readdirSync(p, { withFileTypes: true })) walk(path.join(p, e.name));
	else if (/\.json$/i.test(p)) files.push(p);
})(input);

const raw = [];
for (const f of files) {
	try {
		const j = JSON.parse(fs.readFileSync(f, "utf8"));
		const arr = Array.isArray(j) ? j : Array.isArray(j?.bookSources) ? j.bookSources : Array.isArray(j?.sources) ? j.sources : [];
		for (const s of arr) if (s && typeof s === "object" && s.bookSourceUrl) raw.push({ ...s, __file: f });
	} catch (e) {
		console.error(`跳过（解析失败）${f}: ${e.message}`);
	}
}

const byUrl = new Map();
for (const s of raw) if (!byUrl.has(String(s.bookSourceUrl))) byUrl.set(String(s.bookSourceUrl), s);
const cand = [...byUrl.values()].filter(
	(s) => (s.bookSourceType ?? 0) === 0 && s.enabled !== false && String(s.searchUrl ?? "").trim(),
);

console.log(`输入：${input}`);
console.log(`文件 ${files.length} 个 / 书源 ${raw.length} 条 → 去重 ${byUrl.size} → 可测（文本源+有搜索）${cand.length}`);
console.log(`关键词「${KEY}」 判据：结果书名含「${NEEDLE}」 并发 ${CONC} 超时 ${TIMEOUT}ms\n`);

// ---------- worker 池 ----------
let seq = 0;
const spawnWorker = () => {
	const w = new Worker(HOST);
	const ready = new Promise((resolve, reject) => {
		const t = setTimeout(() => reject(new Error("worker 启动超时")), 30000);
		w.on("message", (m) => {
			if (m?.ready) {
				clearTimeout(t);
				resolve();
			}
		});
		w.on("error", (e) => {
			clearTimeout(t);
			reject(e);
		});
		w.on("exit", () => {
			clearTimeout(t);
			reject(new Error("worker 已退出"));
		});
	});
	// worker 可能在就绪前被 terminate（超时重建）→ 这里必须吞掉，否则进程会因未处理 rejection 崩掉
	ready.catch(() => {});
	return { w, ready };
};

const call = (slot, job) =>
	new Promise((resolve, reject) => {
		const id = ++seq;
		const timer = setTimeout(() => {
			slot.w.off("message", onMsg);
			reject(new Error(`超时（${TIMEOUT}ms）`));
		}, TIMEOUT);
		const onMsg = (m) => {
			if (!m || m.id !== id) return;
			clearTimeout(timer);
			slot.w.off("message", onMsg);
			m.ok ? resolve(m.result) : reject(new Error(String(m.error ?? "引擎错误")));
		};
		slot.w.on("message", onMsg);
		slot.ready.then(() => slot.w.postMessage({ id, job })).catch((e) => {
			clearTimeout(timer);
			reject(e);
		});
	});

const results = new Array(cand.length);
let cursor = 0;
let done = 0;
const t0 = Date.now();

async function workerLoop() {
	let slot = spawnWorker();
	try {
		for (;;) {
			const i = cursor++;
			if (i >= cand.length) break;
			const s = cand[i];
			const started = Date.now();
			let rec;
			try {
				const books = await call(slot, { kind: "search", source: s, key: KEY });
				const titles = (Array.isArray(books) ? books : []).map((b) => String(b?.name ?? b?.title ?? ""));
				const hits = titles.filter((t) => t.includes(NEEDLE));
				const exactHits = titles.filter((t) => t.includes(EXACT));
				const matched = hits.length > 0;
				rec = {
					state: matched ? "verified" : titles.length ? "searchable-no-match" : "no-result",
					matched,
					exactMatched: exactHits.length > 0,
					count: titles.length,
					titles: titles.slice(0, 10),
					hits: hits.slice(0, 20),
					exactHits: exactHits.slice(0, 20),
					ms: Date.now() - started,
				};
			} catch (e) {
				rec = { state: "failed", matched: false, error: String(e?.message ?? e), ms: Date.now() - started };
				// 超时的 worker 可能卡住 → 重建（安全起见总是重建）
				try {
					await slot.w.terminate();
				} catch {
					/* ignore */
				}
				slot = spawnWorker();
			}
			results[i] = { i, name: s.bookSourceName, url: s.bookSourceUrl, group: s.bookSourceGroup, file: s.__file, ...rec };
			done++;
			const eta = Math.round(((Date.now() - t0) / done) * (cand.length - done) / 1000);
			const tag = rec.state === "verified" ? "✅" : rec.state === "searchable-no-match" ? "🔸" : "❌";
			console.log(`[${done}/${cand.length} eta=${eta}s] ${tag} ${s.bookSourceName} :: ${rec.state}${rec.count ? ` (${rec.count} 本${rec.matched ? "，含目标书" : ""})` : ""}${rec.error ? ` :: ${rec.error}` : ""}`);
		}
	} finally {
		try {
			await slot.w.terminate();
		} catch {
			/* ignore */
		}
	}
}

await Promise.all(Array.from({ length: Math.max(1, Math.min(CONC, cand.length)) }, workerLoop));

const verified = results.filter((r) => r?.state === "verified");
const noMatch = results.filter((r) => r?.state === "searchable-no-match");
const failed = results.filter((r) => !r || r.state === "failed" || r.state === "no-result");

const summary = {
	generatedAt: new Date().toISOString(),
	key: KEY,
	needle: NEEDLE,
	elapsedSec: Math.round((Date.now() - t0) / 1000),
	input,
	files: files.length,
	rawCount: raw.length,
	uniqueCount: byUrl.size,
	testedCount: cand.length,
	counts: { verified: verified.length, searchableNoMatch: noMatch.length, failed: failed.length },
	verified: verified.map((r) => ({ name: r.name, url: r.url, file: r.file, count: r.count, exactMatched: r.exactMatched, hits: r.hits, exactHits: r.exactHits, titles: r.titles })),
	searchableNoMatch: noMatch.map((r) => ({ name: r.name, url: r.url, count: r.count, titles: r.titles })),
	failed: failed.map((r) => ({ name: r?.name, url: r?.url, state: r?.state, error: r?.error })),
};

// 只导出通过验证的源（原样，供整合）
const verifiedSources = verified.map((r) => {
	const src = cand[r.i];
	const { __file, ...clean } = src;
	return clean;
});

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ summary, items: results }, null, 2));
const srcOut = outPath.replace(/\.json$/, ".sources.json");
fs.writeFileSync(srcOut, JSON.stringify(verifiedSources, null, 2));

console.log("\n===== 汇总 =====");
console.log(`测试 ${cand.length} 条，用时 ${summary.elapsedSec}s`);
console.log(`✅ 能搜到《${KEY}》: ${verified.length}`);
console.log(`🔸 能搜但没这本: ${noMatch.length}`);
console.log(`❌ 无结果/失败: ${failed.length}`);
console.log(`\n--- ✅ 通过清单（★=精确命中《${EXACT}》）---\n${verified
	.map((r) => `${r.exactMatched ? "★" : " "} ${r.name} | ${r.url} | 共${r.count}本 | 精确${r.exactHits?.length ?? 0}条 | 命中: ${(r.hits ?? []).slice(0, 3).join(" / ")}`)
	.join("\n")}`);
console.log(`\n明细: ${outPath}`);
console.log(`通过源（可直接整合）: ${srcOut}`);
