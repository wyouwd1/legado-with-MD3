/**
 * 验证用 worker：直接调用插件引擎的函数（searchBooks / getBookInfo / getChapterList / getContent / probeSource）。
 * 复制 engine-host.mjs 的 transport 注入方式，但不修改插件目录里的任何文件。
 *
 * 为什么单独写：engine-bridge 只转发 check/probe/rule 三种 job，而 probe 的搜索结果只保留前 3 条，
 * 不足以判断"目标书是否真的在结果里"。这里直接拿完整搜索结果。
 */
import { parentPort } from "node:worker_threads";
import { proxyFetch } from "/home/zx/.pi-web/plugins/legado-web/net.mjs";
import { createSyncHttp } from "/home/zx/.pi-web/plugins/legado-web/sync-bridge.mjs";

if (typeof globalThis.localStorage === "undefined") {
	const mem = new Map();
	globalThis.localStorage = {
		getItem: (k) => (mem.has(String(k)) ? mem.get(String(k)) : null),
		setItem: (k, v) => void mem.set(String(k), String(v)),
		removeItem: (k) => void mem.delete(String(k)),
		clear: () => mem.clear(),
		key: (i) => [...mem.keys()][i] ?? null,
		get length() {
			return mem.size;
		},
	};
}

const engine = await import("/home/zx/.pi-web/plugins/legado-web/server/engine.mjs");

engine.setProxyTransport(async (target, opts = {}) => {
	const res = await proxyFetch({
		url: target,
		method: opts.method,
		headers: opts.headers,
		body: opts.body,
		charset: opts.charset,
	});
	return { url: res.url, body: res.body, headers: res.headers, status: res.status };
});

const syncHttp = createSyncHttp();
engine.setSyncTransport((target, method, headers, body) => {
	const res = syncHttp.call({ url: target, method, headers, body });
	if (res.status < 200 || res.status >= 300) throw new Error(`ajax ${res.status} ${target}`);
	return res.body;
});

parentPort.on("message", async ({ id, job }) => {
	try {
		let result;
		if (job.kind === "search") {
			result = await engine.searchBooks(job.source, job.key, job.page ?? 1);
		} else if (job.kind === "probe") {
			result = await engine.probeSource(job.source, job.options ?? {});
		} else if (job.kind === "info") {
			result = await engine.getBookInfo(job.source, job.bookUrl);
		} else if (job.kind === "toc") {
			result = await engine.getChapterList(job.source, job.tocUrl);
		} else if (job.kind === "content") {
			result = await engine.getContent(job.source, job.chapterUrl);
		} else {
			throw new Error(`verify-host 未知 job：${job.kind ?? ""}`);
		}
		parentPort.postMessage({ id, ok: true, result });
	} catch (err) {
		parentPort.postMessage({ id, ok: false, error: String(err?.message ?? err) });
	}
});

parentPort.postMessage({ ready: true });
