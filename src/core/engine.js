// @ts-check
// 记忆引擎：和 DSH 无关的纯逻辑，可单独测试，也被命令行工具复用。

import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { JsonlStore, StatsFile } from "./store.js";
import { Bm25Index } from "./bm25.js";
import { tokenize, jaccard } from "./tokenize.js";
import { VectorCache, cosine } from "./embed.js";

/** @typedef {import("./store.js").MemoryRecord} MemoryRecord */

export const TYPES = /** @type {const} */ (["profile", "preference", "fact", "episode", "lesson", "skill", "todo"]);

export const TYPE_LABEL = {
	profile: "用户画像",
	preference: "偏好",
	fact: "事实",
	episode: "经历",
	lesson: "心得",
	skill: "做法",
	todo: "待办",
};

/** 各类记忆的“半衰期”（天）。画像、偏好、做法不随时间衰减。 */
const HALF_LIFE_DAYS = {
	profile: Infinity,
	preference: Infinity,
	skill: Infinity,
	lesson: 180,
	fact: 120,
	episode: 30,
	todo: 14,
};

const DAY = 86_400_000;
const MAX_CONTENT = 1500;

/** 疑似敏感信息：拒绝写入记忆。 */
const SENSITIVE = [
	{ re: /\b(sk|rk|pk)[-_][A-Za-z0-9_-]{16,}/, why: "疑似 API 密钥" },
	{ re: /\bgh[pousr]_[A-Za-z0-9]{20,}/, why: "疑似 GitHub 令牌" },
	{ re: /\bAKIA[0-9A-Z]{16}\b/, why: "疑似云服务密钥" },
	{ re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, why: "私钥" },
	{ re: /(?<!\d)\d{17}[\dXx](?!\d)/, why: "疑似身份证号" },
	{ re: /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/, why: "疑似银行卡号" },
	{ re: /(密码|口令|password|passwd|pwd)\s*(是|为|[:：=])\s*[^\s㐀-鿿，。]{4,}/i, why: "疑似密码" },
];

/** @param {string} text @returns {string | null} */
export function sensitiveReason(text) {
	for (const s of SENSITIVE) if (s.re.test(text)) return s.why;
	return null;
}

/** @param {string} cwd */
export function projectScope(cwd) {
	let p = resolve(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
	if (process.platform === "win32") p = p.toLowerCase();
	return `project:${p}`;
}

/** @param {number} n @param {number} lo @param {number} hi */
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function newId() {
	return "m" + Date.now().toString(36) + randomBytes(3).toString("hex");
}

/** @param {unknown} tags @returns {string[]} */
function normTags(tags) {
	const arr = Array.isArray(tags) ? tags : typeof tags === "string" ? tags.split(/[,，、\s]+/) : [];
	return [...new Set(arr.map((t) => String(t).trim().toLowerCase()).filter(Boolean))].slice(0, 8);
}

/** 防止记忆内容伪造包裹标签 */
/** @param {string} s */
export function escapeBody(s) {
	return s.replace(/<\/?\s*memor(y|ies)\b[^>]*>/gi, "").replace(/\s+/g, " ").trim();
}

/** @param {number} ts */
function fmtDate(ts) {
	const d = new Date(ts);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export class MemoryEngine {
	/**
	 * @param {object} opts
	 * @param {string} opts.dir                 数据目录
	 * @param {number} [opts.maxEntries]        超出后淘汰“价值”最低的非置顶记忆
	 * @param {number} [opts.dupThreshold]      相似度达到该值视为同一条，执行更新而不是新增
	 * @param {import("./embed.js").Embedder | null} [opts.embedder]
	 * @param {() => number} [opts.now]
	 */
	constructor(opts) {
		this.dir = opts.dir;
		this.maxEntries = opts.maxEntries ?? 5000;
		this.dupThreshold = opts.dupThreshold ?? 0.72;
		this.embedder = opts.embedder ?? null;
		this.now = opts.now ?? (() => Date.now());
		this.store = new JsonlStore(join(this.dir, "memories.jsonl"));
		this.stats = new StatsFile(join(this.dir, "stats.json"));
		this.vectors = this.embedder ? new VectorCache(join(this.dir, "embeddings.jsonl"), this.embedder.model) : null;
		/** @type {{version:number, index:Bm25Index} | null} */
		this._idx = null;
		/** @type {Map<string, {key:string, set:Set<string>}>} */
		this._tok = new Map();
		/** 最近一次向量服务报错，供诊断 */
		this.lastEmbedError = "";
	}

	/** @param {MemoryRecord} rec */
	_tokens(rec) {
		const key = `${rec.updated}:${rec.content.length}`;
		const hit = this._tok.get(rec.id);
		if (hit && hit.key === key) return hit.set;
		const set = new Set(tokenize(rec.content + " " + rec.tags.join(" ")));
		this._tok.set(rec.id, { key, set });
		return set;
	}

	_index() {
		this.store.refresh();
		if (this._idx && this._idx.version === this.store.version) return this._idx.index;
		const docs = this.store.all().map((r) => ({ id: r.id, tokens: tokenize(r.content + " " + r.tags.join(" ")) }));
		const index = new Bm25Index(docs);
		this._idx = { version: this.store.version, index };
		return index;
	}

	/** 记忆当前的“保留价值”：重要度 + 新近度 + 使用频率 */
	/** @param {MemoryRecord} rec */
	prior(rec) {
		const half = HALF_LIFE_DAYS[/** @type {keyof typeof HALF_LIFE_DAYS} */ (rec.type)] ?? 60;
		const st = this.stats.get(rec.id);
		const lastTouch = Math.max(rec.updated, st.last || 0);
		const ageDays = (this.now() - lastTouch) / DAY;
		const recency = half === Infinity ? 1 : Math.pow(0.5, ageDays / half);
		const freq = 1 - Math.exp(-st.hits / 5);
		return 0.5 * (rec.importance / 5) + 0.3 * recency + 0.2 * freq;
	}

	/**
	 * 保存一条记忆。与已有记忆高度相似时自动合并更新。
	 * @param {object} input
	 * @param {string} input.content
	 * @param {string} [input.type]
	 * @param {string} [input.scope]
	 * @param {number} [input.importance]
	 * @param {unknown} [input.tags]
	 * @param {boolean} [input.pinned]
	 * @param {string} [input.source]
	 * @returns {{action:"created"|"updated", record:MemoryRecord, similarity?:number, related:MemoryRecord[]}}
	 */
	save(input) {
		let content = String(input.content ?? "").replace(/\s+/g, " ").trim();
		if (!content) throw new Error("记忆内容不能为空");
		if (content.length > MAX_CONTENT) throw new Error(`记忆太长（${content.length} 字），请拆成多条，每条不超过 ${MAX_CONTENT} 字`);
		const bad = sensitiveReason(content);
		if (bad) throw new Error(`拒绝保存：${bad}。敏感信息不应写入记忆`);
		const type = TYPES.includes(/** @type {any} */ (input.type)) ? String(input.type) : "fact";
		const scope = input.scope || "global";
		const importance = clamp(Math.round(Number(input.importance ?? 3)) || 3, 1, 5);
		const tags = normTags(input.tags);
		const now = this.now();

		const tokens = new Set(tokenize(content + " " + tags.join(" ")));
		/** @type {MemoryRecord | null} */
		let best = null;
		let bestSim = 0;
		/** @type {{rec:MemoryRecord, sim:number}[]} */
		const related = [];
		for (const rec of this.store.all()) {
			if (rec.scope !== scope) continue;
			const sim = jaccard(tokens, this._tokens(rec));
			if (rec.type === type && sim > bestSim) { best = rec; bestSim = sim; }
			if (sim >= 0.35) related.push({ rec, sim });
		}

		if (best && bestSim >= this.dupThreshold) {
			// 旧内容已经包含新内容（更详细），就保留旧的；否则新信息覆盖旧信息
			const keepOld = best.content.includes(content);
			/** @type {MemoryRecord} */
			const merged = {
				...best,
				content: keepOld ? best.content : content,
				tags: normTags([...best.tags, ...tags]),
				importance: Math.max(best.importance, importance),
				pinned: best.pinned || !!input.pinned,
				updated: now,
				revisions: (best.revisions ?? 0) + 1,
			};
			this.store.put(merged);
			return {
				action: "updated",
				record: merged,
				similarity: bestSim,
				related: related.filter((r) => r.rec.id !== best?.id).sort((a, b) => b.sim - a.sim).slice(0, 3).map((r) => r.rec),
			};
		}

		/** @type {MemoryRecord} */
		const rec = {
			id: newId(),
			type,
			scope,
			content,
			tags,
			importance,
			pinned: !!input.pinned,
			source: input.source ?? "tool",
			created: now,
			updated: now,
		};
		this.store.put(rec);
		this.prune();
		return { action: "created", record: rec, related: related.sort((a, b) => b.sim - a.sim).slice(0, 3).map((r) => r.rec) };
	}

	/**
	 * @param {string} id
	 * @param {{content?:string, type?:string, importance?:number, tags?:unknown, pinned?:boolean, scope?:string}} patch
	 */
	update(id, patch) {
		const rec = this.store.get(id);
		if (!rec) throw new Error(`找不到记忆 ${id}`);
		/** @type {MemoryRecord} */
		const next = { ...rec, updated: this.now(), revisions: (rec.revisions ?? 0) + 1 };
		if (patch.content !== undefined) {
			const c = String(patch.content).replace(/\s+/g, " ").trim();
			if (!c) throw new Error("记忆内容不能为空");
			if (c.length > MAX_CONTENT) throw new Error(`记忆太长，每条不超过 ${MAX_CONTENT} 字`);
			const bad = sensitiveReason(c);
			if (bad) throw new Error(`拒绝保存：${bad}`);
			next.content = c;
		}
		if (patch.type !== undefined && TYPES.includes(/** @type {any} */ (patch.type))) next.type = patch.type;
		if (patch.importance !== undefined) next.importance = clamp(Math.round(Number(patch.importance)) || 3, 1, 5);
		if (patch.tags !== undefined) next.tags = normTags(patch.tags);
		if (patch.pinned !== undefined) next.pinned = !!patch.pinned;
		if (patch.scope) next.scope = patch.scope;
		this.store.put(next);
		return next;
	}

	/** @param {string} id @param {string} [reason] */
	forget(id, reason) {
		const ok = this.store.del(id, reason);
		if (ok) this.stats.drop(id);
		return ok;
	}

	/** @param {string} id */
	get(id) {
		return this.store.get(id);
	}

	/**
	 * @param {{scopes?:string[], types?:string[], limit?:number, sort?:"recent"|"value"}} [opts]
	 */
	list(opts = {}) {
		let recs = this.store.all();
		if (opts.scopes) recs = recs.filter((r) => opts.scopes?.includes(r.scope));
		if (opts.types?.length) recs = recs.filter((r) => opts.types?.includes(r.type));
		if (opts.sort === "value") recs.sort((a, b) => Number(b.pinned) - Number(a.pinned) || this.prior(b) - this.prior(a));
		else recs.sort((a, b) => b.updated - a.updated);
		return recs.slice(0, opts.limit ?? 50);
	}

	/**
	 * 混合检索：BM25 关键词 + （可选）语义向量，再乘以重要度/新近度/频率先验。
	 * @param {string} query
	 * @param {{scopes?:string[], types?:string[], limit?:number, excludeIds?:Set<string>, touch?:boolean, minScore?:number}} [opts]
	 * @returns {Promise<{record:MemoryRecord, score:number}[]>}
	 */
	async search(query, opts = {}) {
		const limit = opts.limit ?? 8;
		const minScore = opts.minScore ?? 0.15;
		const qTokens = tokenize(query);
		const index = this._index();
		const { scores, matched, queryMass } = index.search(qTokens);

		/** @type {Map<string, number>} */
		const cos = new Map();
		if (this.embedder && this.vectors && query.trim()) {
			try {
				await this.ensureVectors();
				const [qv] = await this.embedder.embed([query.slice(0, 2000)]);
				for (const rec of this.store.all()) {
					const v = this.vectors.get(rec.id, rec.content);
					if (v) cos.set(rec.id, cosine(qv, v));
				}
				this.lastEmbedError = "";
			} catch (e) {
				this.lastEmbedError = String(/** @type {any} */ (e)?.message ?? e); // 向量服务挂了就退回纯关键词
			}
		}

		const N = index.N;
		const minRaw = clamp(0.35 * Math.log(1 + N), 0.3, 1.5);
		let maxBm = 0;
		for (const s of scores.values()) maxBm = Math.max(maxBm, s);

		/** @type {{record:MemoryRecord, score:number}[]} */
		const hits = [];
		const ids = new Set([...scores.keys(), ...cos.keys()]);
		for (const id of ids) {
			if (opts.excludeIds?.has(id)) continue;
			const rec = this.store.map.get(id);
			if (!rec) continue;
			if (opts.scopes && !opts.scopes.includes(rec.scope)) continue;
			if (opts.types?.length && !opts.types.includes(rec.type)) continue;
			const raw = scores.get(id) ?? 0;
			const c = cos.get(id);
			// 命中的查询词占查询总信息量的比例（按 idf 加权）
			const coverRaw = queryMass ? (matched.get(id) ?? 0) / queryMass : 0;
			// 关键词命中成立：BM25 分够高（长查询里命中了稀有词），或覆盖了查询的大半（短查询、小库）
			const kwOk = raw > 0 && (raw >= minRaw || coverRaw >= 0.5);
			const vecOk = c !== undefined && c >= 0.5;
			if (!kwOk && !vecOk) continue;
			const bmN = kwOk && maxBm ? raw / maxBm : 0;
			const cover = kwOk ? Math.min(1, coverRaw * 2.5) : 0;
			let rel = kwOk ? 0.6 * bmN + 0.4 * cover : 0;
			if (c !== undefined) rel = 0.5 * rel + 0.5 * clamp((c - 0.3) / 0.55, 0, 1);
			const score = rel * (0.65 + 0.35 * this.prior(rec)) + (rec.pinned ? 0.03 : 0);
			if (score >= minScore) hits.push({ record: rec, score });
		}
		hits.sort((a, b) => b.score - a.score);

		// 去掉彼此几乎重复的结果，让有限的注入预算覆盖更多信息
		/** @type {{record:MemoryRecord, score:number}[]} */
		const picked = [];
		for (const h of hits) {
			if (picked.length >= limit) break;
			const t = this._tokens(h.record);
			if (picked.some((p) => jaccard(t, this._tokens(p.record)) >= 0.8)) continue;
			picked.push(h);
		}
		if (opts.touch !== false && picked.length) this.stats.touch(picked.map((p) => p.record.id), this.now());
		return picked;
	}

	/** 为还没有向量的记忆补算向量（每次最多 64 条） */
	async ensureVectors() {
		if (!this.embedder || !this.vectors) return;
		const missing = this.store.all().filter((r) => !this.vectors?.get(r.id, r.content)).slice(0, 64);
		for (let i = 0; i < missing.length; i += 16) {
			const batch = missing.slice(i, i + 16);
			const vecs = await this.embedder.embed(batch.map((r) => r.content));
			batch.forEach((r, j) => vecs[j] && this.vectors?.set(r.id, r.content, vecs[j]));
		}
	}

	/** 超出容量时淘汰价值最低的记忆（置顶、画像、偏好永不淘汰） */
	prune() {
		const all = this.store.all();
		const over = all.length - this.maxEntries;
		if (over <= 0) return [];
		const victims = all
			.filter((r) => !r.pinned && r.type !== "profile" && r.type !== "preference")
			.sort((a, b) => this.prior(a) - this.prior(b))
			.slice(0, over);
		for (const v of victims) this.forget(v.id, "pruned");
		return victims;
	}

	/**
	 * 会话开始时注入的“常驻记忆”：画像、偏好、置顶。
	 * @param {string[]} scopes
	 * @param {number} budgetChars
	 */
	coreMemories(scopes, budgetChars) {
		const recs = this.store.all()
			.filter((r) => scopes.includes(r.scope) && (r.pinned || r.type === "profile" || r.type === "preference"))
			.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.importance - a.importance || b.updated - a.updated);
		/** @type {MemoryRecord[]} */
		const out = [];
		let used = 0;
		for (const r of recs) {
			const cost = r.content.length + 30;
			if (used + cost > budgetChars) continue;
			out.push(r);
			used += cost;
		}
		return out;
	}

	/** @param {MemoryRecord} r */
	formatLine(r) {
		const label = TYPE_LABEL[/** @type {keyof typeof TYPE_LABEL} */ (r.type)] ?? r.type;
		const where = r.scope === "global" ? "" : "·项目";
		return `- [${label}${where}·${r.id}·${fmtDate(r.updated)}] ${escapeBody(r.content)}`;
	}

	/**
	 * @param {{record:MemoryRecord}[]} hits
	 * @param {number} budgetChars
	 */
	formatRecall(hits, budgetChars) {
		const lines = [];
		let used = 0;
		for (const h of hits) {
			const line = this.formatLine(h.record);
			if (used + line.length > budgetChars) break;
			lines.push(line);
			used += line.length;
		}
		return lines;
	}

	stat() {
		const all = this.store.all();
		/** @type {Record<string, number>} */
		const byType = {};
		/** @type {Record<string, number>} */
		const byScope = {};
		for (const r of all) {
			byType[r.type] = (byType[r.type] ?? 0) + 1;
			byScope[r.scope] = (byScope[r.scope] ?? 0) + 1;
		}
		return { total: all.length, byType, byScope, file: this.store.file, badLines: this.store.badLines };
	}

	/** 导出为可读的 Markdown */
	toMarkdown() {
		const all = this.store.all().sort((a, b) => a.scope.localeCompare(b.scope) || b.importance - a.importance);
		const lines = ["# 我的记忆", "", `导出时间：${new Date(this.now()).toLocaleString()}，共 ${all.length} 条`, ""];
		const scopes = [...new Set(all.map((r) => r.scope))];
		for (const scope of scopes) {
			lines.push(`## ${scope === "global" ? "全局" : scope.replace(/^project:/, "项目 ")}`, "");
			for (const t of TYPES) {
				const rs = all.filter((r) => r.scope === scope && r.type === t);
				if (!rs.length) continue;
				lines.push(`### ${TYPE_LABEL[t]}`, "");
				for (const r of rs) lines.push(`- ${r.pinned ? "📌 " : ""}${r.content}  \`${r.id}\` 重要度${r.importance}${r.tags.length ? " #" + r.tags.join(" #") : ""}`);
				lines.push("");
			}
		}
		return lines.join("\n");
	}

	close() {
		this.stats.flush();
	}
}
