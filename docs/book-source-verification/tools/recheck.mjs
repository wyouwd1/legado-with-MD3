/**
 * 二次复核器：对"搜索验证通过"的源再走一遍，确认 ①搜索稳定命中 ②能取到详情/目录/正文。
 *
 * 用法：node recheck.mjs <通过源json> [输出json]
 * 环境变量：KEY / NEEDLE / CONC / JOB_TIMEOUT / MAX（最多复核多少条）
 *
 * 每条源依次执行：search → info → toc → content(第一章)
 * 结果里给出 searchHit（命中书名）、tocChapters、contentChars。
 */
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";

const HOST = new URL("./verify-host.mjs", import.meta.url);
const ROOT = "/home/zx/.pi-web/legado-web";

const input = process.argv[2];
if (!input) {
	console.error("用法：node recheck.mjs <通过源json> [输出json]");
	process.exit(1);
}
const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
const outPath = process.argv[3] ?? path.join(ROOT, "sources", "verified", `recheck-${stamp}.json`);

const KEY = process.env.KEY ?? "我有一个修仙模拟器";
const NEEDLE = process.env.NEEDLE ?? "修仙模拟器";
const EXACT = process.env.EXACT ?? KEY;
const CONC = Number(process.env.CONC ?? 4);
const TIMEOUT = Number(process.env.JOB_TIMEOUT ?? 30000);
const MAX = Number(process.env.MAX ?? 0);

let sources = JSON.parse(fs.readFileSync(input, "utf8"));
if (!Array.isArray(sources)) sources = sources.bookSources ?? [];
if (MAX > 0) sources = sources.slice(0, MAX);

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
			const rec = { i, name: s.bookSourceName, url: s.bookSourceUrl, steps: {}, ok: false };
			try {
				const books = await call(slot, { kind: "search", source: s, key: KEY });
				const titles = (Array.isArray(books) ? books : []).map((b) => String(b?.name ?? ""));
				const idx = (Array.isArray(books) ? books : []).findIndex((b) => String(b?.name ?? "").includes(NEEDLE));
				rec.steps.search = { count: titles.length, hit: idx >= 0 };
				if (idx < 0) {
					rec.note = "复测未命中（搜索不稳定）";
				} else {
					const book = books[idx];
					rec.searchHit = book.name;
					const info = await call(slot, { kind: "info", source: s, bookUrl: book.bookUrl });
					rec.steps.info = { name: info?.name ?? null, tocUrl: info?.tocUrl ?? null };
					if (info?.tocUrl) {
						const toc = await call(slot, { kind: "toc", source: s, tocUrl: info.tocUrl });
						rec.steps.toc = { chapters: toc?.length ?? 0 };
						const first = (toc ?? []).find((c) => c?.url && !/卷|序|目录/.test(String(c.name ?? ""))) ?? toc?.[0];
						if (first?.url) {
							const text = await call(slot, { kind: "content", source: s, chapterUrl: first.url });
							rec.steps.content = { chapter: first.name ?? "", chars: String(text ?? "").length, sample: String(text ?? "").slice(0, 60) };
						}
					}
				}
				rec.ok = rec.steps.search?.hit === true && (rec.steps.content?.chars ?? 0) > 200;
			} catch (e) {
				rec.error = String(e?.message ?? e);
				await recycle();
			}
			results[i] = rec;
			done++;
			const mark = rec.ok ? "✅" : rec.steps?.search?.hit ? "🔸" : "❌";
			console.log(`[${done}/${sources.length}] ${mark} ${s.bookSourceName} :: 搜索${rec.steps?.search?.count ?? "-"}本 目录${rec.steps?.toc?.chapters ?? "-"}章 正文${rec.steps?.content?.chars ?? "-"}字 ${rec.error ? ":: " + rec.error : ""}`);
		}
	} finally {
		try {
			await slot.w.terminate();
		} catch {
			/* ignore */
		}
	}
}

console.log(`复核 ${sources.length} 条（关键词「${KEY}」，判据：搜索命中 + 正文 >200 字）\n`);
await Promise.all(Array.from({ length: Math.max(1, Math.min(CONC, sources.length)) }, loop));

const good = results.filter((r) => r?.ok);
const searchOnly = results.filter((r) => r && !r.ok && r.steps?.search?.hit);
const bad = results.filter((r) => !r || (!r.steps?.search?.hit && !r.error) || r.error);

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), key: KEY, elapsedSec: Math.round((Date.now() - t0) / 1000), counts: { good: good.length, searchOnly: searchOnly.length, bad: bad.length }, results }, null, 2));

console.log(`\n===== 复核汇总 =====`);
console.log(`✅ 搜索命中 + 正文可读：${good.length}`);
console.log(`🔸 搜索命中但正文取不到：${searchOnly.length}`);
console.log(`❌ 未命中/异常：${bad.length}`);
console.log(`\n--- ✅ 可读清单 ---`);
for (const r of good) console.log(`· ${r.name} | ${r.url} | 命中《${r.searchHit}》| 目录${r.steps.toc?.chapters}章 | 首章${r.steps.content?.chars}字 | ${String(r.steps.content?.sample ?? "").replace(/\s+/g, " ").slice(0, 40)}`);
console.log(`\n明细：${outPath}`);
