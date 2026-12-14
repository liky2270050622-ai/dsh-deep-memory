// @ts-check
// 中英混合分词：中文/日文/韩文按“字二元组”切分，英文按单词切分并做轻量词干化。
// 零依赖，足以支撑 BM25 关键词检索。

const CJK_RUN = "\\u3400-\\u9fff\\uf900-\\ufaff\\u3040-\\u30ff\\uac00-\\ud7af";
const TOKEN_RE = new RegExp(`([${CJK_RUN}]+)|([a-z0-9_][a-z0-9_+#]*)`, "g");

/** 常见虚词：两个字都在这里的二元组被丢弃（如“我们”“不是”“一个”）。 */
const CJK_STOP = new Set("的了是在我你他她它们这那和与也就都而及吗呢吧啊个一不有很还要会说把被给让对从到".split(""));

const EN_STOP = new Set([
	"the", "a", "an", "and", "or", "but", "is", "are", "was", "were", "be", "been", "to", "of", "in",
	"on", "for", "with", "at", "by", "it", "this", "that", "as", "i", "you", "he", "she", "we", "they",
	"me", "my", "your", "our", "do", "does", "did", "so", "if", "not", "no", "can", "will", "just",
]);

/** @param {string} w */
function stem(w) {
	if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
	if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
	if (w.length > 4 && w.endsWith("es")) return w.slice(0, -2);
	if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
	return w;
}

/**
 * 把文本切成检索词。
 * @param {unknown} text
 * @returns {string[]}
 */
export function tokenize(text) {
	/** @type {string[]} */
	const out = [];
	const s = String(text ?? "").normalize("NFKC").toLowerCase();
	TOKEN_RE.lastIndex = 0;
	let m;
	while ((m = TOKEN_RE.exec(s))) {
		if (m[1]) {
			const run = m[1];
			if (run.length === 1) {
				if (!CJK_STOP.has(run)) out.push(run);
				continue;
			}
			for (let i = 0; i < run.length; i++) {
				const a = run[i];
				// 单字也收录：“猫”要能匹配到“橘猫”。BM25 的 idf 会自动压低高频单字的权重。
				if (!CJK_STOP.has(a)) out.push(a);
				if (i === run.length - 1) break;
				const b = run[i + 1];
				if (CJK_STOP.has(a) && CJK_STOP.has(b)) continue;
				out.push(a + b);
			}
		} else {
			const w = m[2];
			if (EN_STOP.has(w)) continue;
			if (w.length < 2 && !/\d/.test(w)) continue;
			out.push(stem(w));
		}
	}
	return out;
}

/**
 * 两段文本的相似度（词集合 Jaccard；一方包含另一方时视为高度相似）。
 * @param {Set<string>} a
 * @param {Set<string>} b
 */
export function jaccard(a, b) {
	if (a.size === 0 || b.size === 0) return 0;
	let inter = 0;
	for (const t of a) if (b.has(t)) inter++;
	const union = a.size + b.size - inter;
	const j = inter / union;
	// 包含关系：短的那条几乎全部出现在长的那条里
	const contain = inter / Math.min(a.size, b.size);
	return Math.max(j, contain >= 0.9 && Math.min(a.size, b.size) >= 3 ? 0.85 : 0);
}
