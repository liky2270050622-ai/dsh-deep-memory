// @ts-check
// 可选的语义向量：调用任意 OpenAI 兼容的 /embeddings 接口（Ollama、硅基流动、OpenAI 等）。
// 向量缓存在 embeddings.jsonl，内容改了会按哈希自动重新计算。

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";

/** @param {string} text */
export function contentHash(text) {
	return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/** @param {number[]} a @param {number[]} b */
export function cosine(a, b) {
	if (!a || !b || a.length !== b.length) return 0;
	let dot = 0, na = 0, nb = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export class Embedder {
	/** @param {{baseURL:string, apiKey?:string, model:string, timeoutMs?:number}} opts */
	constructor(opts) {
		this.baseURL = opts.baseURL.replace(/\/+$/, "");
		this.apiKey = opts.apiKey ?? "";
		this.model = opts.model;
		this.timeoutMs = opts.timeoutMs ?? 15000;
	}

	/** @param {string[]} inputs @returns {Promise<number[][]>} */
	async embed(inputs) {
		/** @type {Record<string,string>} */
		const headers = { "content-type": "application/json" };
		if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
		const res = await fetch(`${this.baseURL}/embeddings`, {
			method: "POST",
			headers,
			body: JSON.stringify({ model: this.model, input: inputs }),
			signal: AbortSignal.timeout(this.timeoutMs),
		});
		if (!res.ok) throw new Error(`embeddings HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
		const json = await res.json();
		const data = [...(json.data ?? [])].sort((x, y) => (x.index ?? 0) - (y.index ?? 0));
		return data.map((d) => d.embedding);
	}
}

export class VectorCache {
	/** @param {string} file @param {string} model */
	constructor(file, model) {
		this.file = file;
		this.model = model;
		/** @type {Map<string, {h:string, v:number[]}>} */
		this.map = new Map();
		let lines = 0;
		if (existsSync(file)) {
			for (const line of readFileSync(file, "utf8").split("\n")) {
				if (!line.trim()) continue;
				try {
					const r = JSON.parse(line);
					lines++;
					if (r.model === model && r.id && Array.isArray(r.v)) this.map.set(r.id, { h: r.h, v: r.v });
				} catch { /* 跳过坏行 */ }
			}
		}
		if (lines > this.map.size * 2 + 200) this.rewrite();
	}

	/** @param {string} id @param {string} text */
	get(id, text) {
		const e = this.map.get(id);
		return e && e.h === contentHash(text) ? e.v : undefined;
	}

	/** @param {string} id @param {string} text @param {number[]} v */
	set(id, text, v) {
		const rounded = v.map((x) => Math.round(x * 1e5) / 1e5);
		const h = contentHash(text);
		this.map.set(id, { h, v: rounded });
		mkdirSync(dirname(this.file), { recursive: true });
		appendFileSync(this.file, JSON.stringify({ id, model: this.model, h, v: rounded }) + "\n", "utf8");
	}

	/** @param {Set<string>} liveIds */
	prune(liveIds) {
		let changed = false;
		for (const id of this.map.keys()) if (!liveIds.has(id)) { this.map.delete(id); changed = true; }
		if (changed) this.rewrite();
	}

	rewrite() {
		mkdirSync(dirname(this.file), { recursive: true });
		const body = [...this.map].map(([id, e]) => JSON.stringify({ id, model: this.model, h: e.h, v: e.v })).join("\n");
		writeFileSync(this.file, body ? body + "\n" : "", "utf8");
	}
}
