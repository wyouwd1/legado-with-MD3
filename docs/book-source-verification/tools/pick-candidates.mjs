/**
 * 候选筛选 + 分片：把 yiove 的大合集与 yckceo 批次合并去重，滤掉非小说/付费/已测过的，
 * 按"像小说站"的程度排序后切成小片，供多路并行验证。
 *
 * 输出：sources/candidates/cand-000.json ... + index.json
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = "/home/zx/.pi-web/legado-web";
const OUT_DIR = path.join(ROOT, "sources", "candidates");
const SHARD = Number(process.env.SHARD ?? 1400);

// 已经测过 / 已在用的源，避免重复劳动
const tested = new Set();
const addTested = (p) => {
	try {
		const a = JSON.parse(fs.readFileSync(p, "utf8"));
		for (const s of Array.isArray(a) ? a : []) if (s?.bookSourceUrl) tested.add(String(s.bookSourceUrl));
	} catch {
		/* 文件不存在就算了 */
	}
};
for (const d of ["yckceo", "yckceo-ext-a", "yckceo-ext-b"]) addTested(path.join(ROOT, "sources", "incoming", d, "all-sources.json"));
addTested(path.join(ROOT, "sources.json"));

const yiove = JSON.parse(fs.readFileSync(path.join(ROOT, "sources", "incoming", "yiove", "book-sources-union-searchable.json"), "utf8"));

const BAD_NAME = /漫画|听书|有声|影视|电影|短剧|音乐|动漫|图片|图集|写真|广播剧|网盘|有声书/;
const PAID = /起点|QQ阅读|企鹅阅读|企鹅浏览|微信读书|掌阅|书旗|晋江|纵横|飞卢|刺猬猫|菠萝包|豆瓣|知乎|百度小说|网易|书耽|豆腐|若初|梧桐|磨铁|铁血|塔读|17K|京东|盐选/;

const score = (n) => {
	let s = 0;
	if (/小说/.test(n)) s += 3;
	if (/文学/.test(n)) s += 2;
	if (/书|阅读|中文|网|阁|屋|吧/.test(n)) s += 1;
	if (/笔趣|顶点|全本|免费/.test(n)) s += 2;
	return s;
};

const seen = new Set();
const cand = [];
let skipTested = 0;
let skipType = 0;
let skipNoSearch = 0;
let skipName = 0;

for (const s of yiove) {
	const url = String(s.bookSourceUrl ?? "").trim();
	if (!url) continue;
	if (seen.has(url)) continue;
	seen.add(url);
	if (tested.has(url)) {
		skipTested++;
		continue;
	}
	if ((s.bookSourceType ?? 0) !== 0) {
		skipType++;
		continue;
	}
	if (!String(s.searchUrl ?? "").trim() && !String(s.ruleSearch?.bookList ?? "").trim()) {
		skipNoSearch++;
		continue;
	}
	const n = String(s.bookSourceName ?? "");
	if (BAD_NAME.test(n) || PAID.test(n)) {
		skipName++;
		continue;
	}
	cand.push({ ...s, __score: score(n) });
}

cand.sort((a, b) => b.__score - a.__score);

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const f of fs.readdirSync(OUT_DIR)) if (/^cand-\d+\.json$/.test(f)) fs.unlinkSync(path.join(OUT_DIR, f));

const shards = [];
for (let i = 0; i < cand.length; i += SHARD) {
	const slice = cand.slice(i, i + SHARD).map(({ __score, ...rest }) => rest);
	const name = `cand-${String(shards.length).padStart(3, "0")}.json`;
	fs.writeFileSync(path.join(OUT_DIR, name), JSON.stringify(slice, null, 2));
	shards.push({ file: name, count: slice.length });
}

fs.writeFileSync(
	path.join(OUT_DIR, "index.json"),
	JSON.stringify({ generatedAt: new Date().toISOString(), yioveTotal: yiove.length, tested: tested.size, skipped: { tested: skipTested, nonText: skipType, noSearch: skipNoSearch, badOrPaidName: skipName }, candidates: cand.length, shardSize: SHARD, shards }, null, 2),
);

console.log(`yiove 输入 ${yiove.length} 条；已测过跳过 ${skipTested}；非文本 ${skipType}；无搜索规则 ${skipNoSearch}；名称过滤（漫画/听书/付费）${skipName}`);
console.log(`候选 ${cand.length} 条 → 切成 ${shards.length} 片（每片 ${SHARD}）→ ${OUT_DIR}`);
console.log(`前 10 个："${cand.slice(0, 10).map((s) => s.bookSourceName).join("、")}"`);
console.log(`片清单：${shards.map((s) => s.file).join(" ")}`);
