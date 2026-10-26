/**
 * 整合器：把 sources/verified/ 下所有验证结果合并成最终书源文件。
 *
 *   - 收集所有 `*.sources.json`（验证器输出的"通过源"完整对象）
 *   - 从同名 `*.json` 的 summary 里取精确命中信息（exactMatched / hits）
 *   - 按 bookSourceUrl 去重
 *   - 排序：精确命中《我有一个修仙模拟器》优先 → 命中数多优先
 *   - 输出最终文件 + Markdown 报告
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = "/home/zx/.pi-web/legado-web";
const DIR = path.join(ROOT, "sources", "verified");
const EXACT = "我有一个修仙模拟器";
const WIDE = "修仙模拟器";
const stamp = new Date().toISOString().slice(0, 10);
const OUT = path.join(ROOT, `书源-能搜到《${EXACT}》-${stamp}.json`);
const REPORT = path.join(ROOT, `REPORT-搜索验证-${stamp}.md`);

if (!fs.existsSync(DIR)) {
	console.error(`没有验证结果目录：${DIR}`);
	process.exit(1);
}

const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".sources.json"));
const byUrl = new Map();
const stats = [];

for (const f of files.sort()) {
	const srcPath = path.join(DIR, f);
	const detailPath = path.join(DIR, f.replace(/\.sources\.json$/, ".json"));
	let list;
	try {
		list = JSON.parse(fs.readFileSync(srcPath, "utf8"));
	} catch {
		continue;
	}
	if (!Array.isArray(list)) continue;

	let detail = null;
	try {
		detail = JSON.parse(fs.readFileSync(detailPath, "utf8"));
	} catch {
		/* 明细缺失也能整合，只是没有精确标记 */
	}
	const meta = new Map();
	for (const v of detail?.summary?.verified ?? []) meta.set(String(v.url), v);

	let added = 0;
	for (const s of list) {
		const url = String(s.bookSourceUrl ?? "");
		if (!url || byUrl.has(url)) continue;
		const m = meta.get(url) ?? {};
		byUrl.set(url, {
			source: s,
			batch: f,
			exactMatched: !!m.exactMatched,
			hits: m.hits ?? [],
			exactHits: m.exactHits ?? [],
			totalBooks: m.count ?? null,
		});
		added++;
	}
	const c = detail?.summary?.counts ?? {};
	stats.push({ batch: f, fileSources: list.length, added, tested: detail?.summary?.testedCount ?? null, verified: c.verified ?? null, noMatch: c.searchableNoMatch ?? null, failed: c.failed ?? null });
}

// 复核结果（插件可读性）
const readMap = new Map();
for (const f of fs.readdirSync(DIR).filter((x) => /^recheck-.*\.json$/.test(x))) {
	try {
		const j = JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"));
		for (const r of j.results ?? []) if (r?.url) readMap.set(String(r.url), { ok: !!r.ok, chapters: r.steps?.toc?.chapters ?? null, chars: r.steps?.content?.chars ?? null });
	} catch {
		/* 忽略坏文件 */
	}
}
for (const rec of byUrl.values()) rec.readable = readMap.get(String(rec.source.bookSourceUrl))?.ok ?? null;

const all = [...byUrl.values()].sort((a, b) => {
	if (a.readable !== b.readable) return a.readable ? -1 : 1;
	if (a.exactMatched !== b.exactMatched) return a.exactMatched ? -1 : 1;
	return (b.hits?.length ?? 0) - (a.hits?.length ?? 0);
});
const exactOnly = all.filter((r) => r.exactMatched);
const readableOnly = all.filter((r) => r.readable === true);

fs.writeFileSync(OUT, JSON.stringify(all.map((r) => r.source), null, 2));
const exactOut = OUT.replace(/\.json$/, `-精确命中版.json`);
fs.writeFileSync(exactOut, JSON.stringify(exactOnly.map((r) => r.source), null, 2));
const readableOut = OUT.replace(/\.json$/, `-本机可读版.json`);
fs.writeFileSync(readableOut, JSON.stringify(readableOnly.map((r) => r.source), null, 2));

const totalTested = stats.reduce((n, s) => n + (s.tested ?? 0), 0);
const lines = [];
lines.push(`# 搜索验证报告 · 关键词《${EXACT}》`);
lines.push("");
lines.push(`生成时间：${new Date().toISOString()}`);
lines.push("");
lines.push("## 判据");
lines.push("");
lines.push(`- 必须**真实跑过一次搜索请求**，且结果书名包含 \`${WIDE}\` → 记为通过（verified）。`);
lines.push(`- 进一步区分：结果书名**精确包含** \`${EXACT}\` → ★精确命中；否则只是"相关书"。`);
lines.push("");
lines.push("## 总量");
lines.push("");
lines.push(`- 验证批次数：${stats.length}`);
lines.push(`- 累计测试源数：${totalTested}`);
lines.push(`- 去重后通过源数：**${all.length}**（其中 ★精确命中 ${exactOnly.length}）`);
lines.push("");
lines.push("## 各批次");
lines.push("");
lines.push("| 批次 | 测试 | ✅通过 | 🔸能搜但没这本 | ❌失败 | 本批新增去重后 |");
lines.push("|---|---|---|---|---|---|");
for (const s of stats) lines.push(`| ${s.batch} | ${s.tested ?? "-"} | ${s.verified ?? "-"} | ${s.noMatch ?? "-"} | ${s.failed ?? "-"} | ${s.added} |`);
lines.push("");
lines.push("## ★ 精确命中《" + EXACT + "》的源");
lines.push("");
lines.push("| # | 源名 | bookSourceUrl | 命中书名 |");
lines.push("|---|---|---|---|");
exactOnly.forEach((r, i) => lines.push(`| ${i + 1} | ${r.source.bookSourceName} | ${r.source.bookSourceUrl} | ${(r.exactHits ?? []).slice(0, 2).join("；") || "-"} |`));
lines.push("");
lines.push("## 通过但只是相关书（含'" + WIDE + "'字样）");
lines.push("");
lines.push("| # | 源名 | bookSourceUrl | 命中书名 |");
lines.push("|---|---|---|---|");
all.filter((r) => !r.exactMatched).forEach((r, i) => lines.push(`| ${i + 1} | ${r.source.bookSourceName} | ${r.source.bookSourceUrl} | ${(r.hits ?? []).slice(0, 2).join("；") || "-"} |`));
lines.push("");
lines.push("## 🔴 能搜到 + 本机插件能读正文（最优质）");
lines.push("");
lines.push("| # | 源名 | bookSourceUrl | 目录章数 | 首章字数 |");
lines.push("|---|---|---|---|---|");
readableOnly.forEach((r, i) => {
	const rd = readMap.get(String(r.source.bookSourceUrl)) ?? {};
	lines.push(`| ${i + 1} | ${r.source.bookSourceName} | ${r.source.bookSourceUrl} | ${rd.chapters ?? "-"} | ${rd.chars ?? "-"} |`);
});
lines.push("");
lines.push("## 产物");
lines.push("");
lines.push(`- 全部通过源（搜到这本书）：\`${path.basename(OUT)}\``);
lines.push(`- 仅精确命中书名：\`${path.basename(exactOut)}\``);
lines.push(`- 本机插件能搜也能读：\`${path.basename(readableOut)}\`（${readableOnly.length} 条）`);
lines.push("");
lines.push("> 注：其余源『搜索通过但本机读不到』，多因插件引擎缺原版 Legado 的 java API / 不支持 webJs；手机端 MD3 支持这些能力，可用面更大。");
lines.push("");
fs.writeFileSync(REPORT, lines.join("\n"));

console.log(`批次 ${stats.length} 个 / 累计测试 ${totalTested} 条`);
for (const s of stats) console.log(`  ${s.batch.padEnd(34)} 测试${String(s.tested ?? "-").padStart(5)} 通过${String(s.verified ?? "-").padStart(4)} 新增${String(s.added).padStart(4)}`);
console.log(`\n去重后通过：${all.length} 条（★精确命中 ${exactOnly.length} 条）`);
console.log(`最终文件：${OUT}`);
console.log(`精确版：  ${exactOut}`);
console.log(`报告：    ${REPORT}`);
