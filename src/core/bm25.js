// @ts-check
// 内存中的 BM25 倒排索引。几千到几万条记忆时毫秒级检索。

export class Bm25Index {
	/**
	 * @param {{id:string, tokens:string[]}[]} docs
	 * @param {{k1?:number, b?:number}} [opts]
	 */
	constructor(docs, opts = {}) {
		this.k1 = opts.k1 ?? 1.2;
		this.b = opts.b ?? 0.75;
		this.N = docs.length;
		/** @type {Map<string, Map<string, number>>} term -> (docId -> tf) */
		this.postings = new Map();
		/** @type {Map<string, number>} */
		this.len = new Map();
		let total = 0;
		for (const d of docs) {
			this.len.set(d.id, d.tokens.length);
			total += d.tokens.length;
			for (const t of d.tokens) {
				let p = this.postings.get(t);
				if (!p) this.postings.set(t, (p = new Map()));
				p.set(d.id, (p.get(d.id) ?? 0) + 1);
			}
		}
		this.avgdl = this.N ? total / this.N : 1;
	}

	/** @param {string} term */
	idf(term) {
		const df = this.postings.get(term)?.size ?? 0;
		return Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
	}

	/**
	 * @param {string[]} queryTokens
	 * @returns {{scores: Map<string, number>, matched: Map<string, number>, queryMass: number}}
	 *   scores: BM25 分；matched: 每篇文档命中的查询词 idf 之和；queryMass: 查询词 idf 总和
	 */
	search(queryTokens) {
		const terms = [...new Set(queryTokens)];
		/** @type {Map<string, number>} */
		const scores = new Map();
		/** @type {Map<string, number>} */
		const matched = new Map();
		let queryMass = 0;
		for (const t of terms) {
			const idf = this.idf(t);
			queryMass += idf;
			const p = this.postings.get(t);
			if (!p) continue;
			for (const [id, tf] of p) {
				const dl = this.len.get(id) ?? 0;
				const s = idf * (tf * (this.k1 + 1)) / (tf + this.k1 * (1 - this.b + this.b * dl / this.avgdl));
				scores.set(id, (scores.get(id) ?? 0) + s);
				matched.set(id, (matched.get(id) ?? 0) + idf);
			}
		}
		return { scores, matched, queryMass };
	}
}
