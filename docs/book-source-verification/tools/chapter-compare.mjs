/**
 * 章节内容比对器：对每个书源取「第 107 章 · 无瑕金丹」的正文，与参考文本算相似度。
 *
 * 相似度算法：把两边都归一化成纯汉字串，取参考文本的 4-gram 集合，
 * 计算它有多大比例出现在源正文里（4-gram 覆盖率）。
 *   - 覆盖率 ≈ 100% → 正文包含参考内容（同版本）
 *   - 覆盖率低     → 不同版本 / 同名不同书 / 抓错章节
 *
 * 用法：node chapter-compare.mjs <书源json> [输出json]
 * 环境变量：CH=107 CHNAME=无瑕金丹 CONC=8 JOB_TIMEOUT=30000 THRESHOLD=0.8
 */
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

const HOST = new URL("./verify-host.mjs", import.meta.url);
const ROOT = "/home/zx/.pi-web/legado-web";

const input = process.argv[2];
if (!input) {
	console.error("用法：node chapter-compare.mjs <书源json> [输出json]");
	process.exit(1);
}
const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
const outPath = process.argv[3] ?? path.join(ROOT, "sources", "verified", `chapter-compare-${stamp}.json`);

const KEY = process.env.KEY ?? "我有一个修仙模拟器";
const NEEDLE = process.env.NEEDLE ?? "修仙模拟器";
const CH = String(process.env.CH ?? "107");
const CHNAME = process.env.CHNAME ?? "无瑕金丹";
const CONC = Number(process.env.CONC ?? 8);
const TIMEOUT = Number(process.env.JOB_TIMEOUT ?? 30000);
const THRESHOLD = Number(process.env.THRESHOLD ?? 0.8);
const MAX = Number(process.env.MAX ?? 0);

let sources = JSON.parse(fs.readFileSync(input, "utf8"));
if (!Array.isArray(sources)) sources = sources.bookSources ?? [];
if (MAX > 0) sources = sources.slice(0, MAX);

// ---- 参考文本 ----
const hanzi = (s) => String(s ?? "").replace(/[^\u4e00-\u9fa5]/g, "");
const REF = hanzi(fs.readFileSync(path.join(ROOT, ".pi", "probe", "ref-chapter107.txt"), "utf8"));
const grams = (s, n = 4) => {
	const set = new Set();
	for (let i = 0; i + n <= s.length; i++) set.add(s.slice(i, i + n));
	return set;
};
const REFHEAD = REF.slice(0, 12);
const REFG = grams(REF);
console.log(`参考文本：${REF.length} 个汉字 → ${REFG.size} 个 4-gram`);
console.log(`目标：第 ${CH} 章「${CHNAME}」，相似度阈值 ${THRESHOLD * 100}%，并发 ${CONC}\n`);

const similarity = (text) => {
	const t = hanzi(text);
	if (!t) return { sim: 0, chars: 0, head: false };
	const G = grams(t);
	let hit = 0;
	for (const g of REFG) if (G.has(g)) hit++;
	// 首句是否出现（更强证据）
	const head = t.includes(REFHEAD);
	return { sim: REFG.size ? hit / REFG.size : 0, chars: t.length, head };
};

// ---- worker 池 ----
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

const results = new Array(sources.length);
let cursor = 0;
let done = 0;
const t0 = Date.now();

async function loop() {
	let slot = spawnWorker();
	const recycle = async () => {
		try {
			await slot.w.terminate();
		} catch {
			/* ignore */
		}
		slot = spawnWorker();
	};
	try {
		for (;;) {
			const i = cursor++;
			if (i >= sources.length) break;
			const s = sources[i];
			const rec = { i, name: s.bookSourceName, url: s.bookSourceUrl, stage: null, sim: null, pass: false };
			try {
				const books = await call(slot, { kind: "search", source: s, key: KEY });
				const list = Array.isArray(books) ? books : [];
				const book = list.find((b) => String(b?.name ?? "").includes(NEEDLE));
				if (!book) {
					rec.stage = "搜索未命中";
				} else {
					rec.bookName = book.name;
					const info = await call(slot, { kind: "info", source: s, bookUrl: book.bookUrl });
					if (!info?.tocUrl) rec.stage = "无目录地址";
					else {
						const toc = await call(slot, { kind: "toc", source: s, tocUrl: info.tocUrl });
						const chs = Array.isArray(toc) ? toc : [];
						if (!chs.length) rec.stage = "目录为空";
						else {
							const byName = chs.find((c) => String(c?.name ?? "").includes(CHNAME));
							const byNum = chs.find((c) => new RegExp(`(^|[^0-9])${CH}([^0-9]|$)`).test(String(c?.name ?? "")));
							const ch = byName ?? byNum ?? chs[Number(CH) - 1];
							rec.chapter = ch?.name ?? null;
							if (!ch?.url) rec.stage = "找不到第 " + CH + " 章";
							else {
								const text = await call(slot, { kind: "content", source: s, chapterUrl: ch.url });
								const { sim, chars, head } = similarity(text);
								rec.sim = sim;
								rec.chars = chars;
								rec.headMatch = head;
								rec.pass = sim >= THRESHOLD;
								rec.stage = "已比对";
							}
						}
					}
				}
			} catch (e) {
				rec.stage = "异常";
				rec.error = String(e?.message ?? e);
				await recycle();
			}
			results[i] = rec;
			done++;
			const pct = rec.sim === null ? "  -  " : `${(rec.sim * 100).toFixed(1)}%`;
			console.log(`[${done}/${sources.length}] ${rec.pass ? "✅" : rec.sim === null ? "❌" : "  "} ${pct} ${s.bookSourceName} :: ${rec.stage}${rec.chapter ? "｜" + rec.chapter : ""}${rec.headMatch ? "｜含首句" : ""}`);
		}
	} finally {
		try {
			await slot.w.terminate();
		} catch {
			/* ignore */
		}
	}
}

await Promise.all(Array.from({ length: Math.max(1, Math.min(CONC, sources.length)) }, loop));

const compared = results.filter((r) => r?.sim !== null);
const passed = compared.filter((r) => r.pass).sort((a, b) => b.sim - a.sim);
const below = compared.filter((r) => !r.pass).sort((a, b) => b.sim - a.sim);
const skipped = results.filter((r) => r?.sim === null);

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), key: KEY, chapter: { no: CH, name: CHNAME }, threshold: THRESHOLD, refChars: REF.length, elapsedSec: Math.round((Date.now() - t0) / 1000), counts: { total: sources.length, compared: compared.length, passed: passed.length, below: below.length, skipped: skipped.length }, passed, below, skipped, results }, null, 2));

const srcOut = outPath.replace(/\.json$/, ".sources.json");
const urlSet = new Set(passed.map((r) => r.url));
fs.writeFileSync(srcOut, JSON.stringify(sources.filter((s) => urlSet.has(s.bookSourceUrl)), null, 2));

console.log(`\n===== 第 ${CH} 章「${CHNAME}」内容比对 =====`);
console.log(`共 ${sources.length} 条源；成功取到正文并比对 ${compared.length} 条；跳过 ${skipped.length} 条`);
console.log(`✅ 相似度 ≥ ${THRESHOLD * 100}%：${passed.length} 条`);
console.log(`   低于阈值：${below.length} 条`);
console.log(`\n--- ✅ 同版本清单（相似度降序）---`);
for (const r of passed) console.log(`· ${(r.sim * 100).toFixed(1)}% | ${r.name} | ${r.url} | ${r.chapter} | ${r.chars} 字${r.headMatch ? " | 含首句" : ""}`);
if (below.length) {
	console.log(`\n--- 低于阈值（可能是别的版本/同名书）---`);
	for (const r of below.slice(0, 15)) console.log(`· ${(r.sim * 100).toFixed(1)}% | ${r.name} | ${r.url} | ${r.chapter} | ${r.chars} 字`);
}
console.log(`\n明细：${outPath}`);
console.log(`通过源（可直接用）：${srcOut}`);
