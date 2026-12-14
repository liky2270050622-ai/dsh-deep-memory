// @ts-check
// 追加式 JSONL 存储：每行一个操作（put / del），加载时回放。
// 好处：可读、可带走、写入只追加不易损坏；定期压缩（压缩前自动留 .bak）。

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * @typedef {object} MemoryRecord
 * @property {string} id
 * @property {string} type
 * @property {string} scope         "global" 或 "project:<路径>"
 * @property {string} content
 * @property {string[]} tags
 * @property {number} importance    1-5
 * @property {boolean} pinned
 * @property {string} source        "tool" | "auto" | "cli" | "import"
 * @property {number} created       毫秒时间戳
 * @property {number} updated
 * @property {number} [revisions]
 */

export class JsonlStore {
	/** @param {string} file */
	constructor(file) {
		this.file = file;
		/** @type {Map<string, MemoryRecord>} */
		this.map = new Map();
		this.ops = 0;
		this.badLines = 0;
		/** 每次数据变化 +1，供检索索引判断是否需要重建 */
		this.version = 0;
		this._sig = "";
		this.load();
	}

	_signature() {
		try {
			const s = statSync(this.file);
			return `${s.size}:${s.mtimeMs}`;
		} catch {
			return "none";
		}
	}

	load() {
		this.map.clear();
		this.ops = 0;
		this.badLines = 0;
		if (existsSync(this.file)) {
			const text = readFileSync(this.file, "utf8");
			for (const line of text.split("\n")) {
				if (!line.trim()) continue;
				try {
					const op = JSON.parse(line);
					if (op.op === "put" && op.rec?.id) this.map.set(op.rec.id, op.rec);
					else if (op.op === "del" && op.id) this.map.delete(op.id);
					else { this.badLines++; continue; }
					this.ops++;
				} catch {
					this.badLines++; // 半行（写入中断）直接跳过，不影响其他记忆
				}
			}
		}
		this._sig = this._signature();
		this.version++;
	}

	/** 文件被别的进程（如命令行工具）改过就重新加载 */
	refresh() {
		if (this._signature() !== this._sig) this.load();
	}

	/** @param {object} op */
	_append(op) {
		mkdirSync(dirname(this.file), { recursive: true });
		appendFileSync(this.file, JSON.stringify(op) + "\n", "utf8");
		this.ops++;
		this._sig = this._signature();
		this.version++;
		this.maybeCompact();
	}

	/** @param {MemoryRecord} rec */
	put(rec) {
		this.refresh();
		this.map.set(rec.id, rec);
		this._append({ op: "put", rec });
	}

	/** @param {string} id @param {string} [reason] */
	del(id, reason) {
		this.refresh();
		if (!this.map.has(id)) return false;
		this.map.delete(id);
		this._append({ op: "del", id, reason: reason ?? "", at: Date.now() });
		return true;
	}

	/** @param {string} id */
	get(id) {
		this.refresh();
		return this.map.get(id);
	}

	all() {
		this.refresh();
		return [...this.map.values()];
	}

	maybeCompact(force = false) {
		if (!force && this.ops < this.map.size * 2 + 200) return false;
		if (existsSync(this.file)) copyFileSync(this.file, this.file + ".bak");
		const tmp = this.file + ".tmp";
		const body = [...this.map.values()].map((rec) => JSON.stringify({ op: "put", rec })).join("\n");
		writeFileSync(tmp, body ? body + "\n" : "", "utf8");
		renameSync(tmp, this.file);
		this.ops = this.map.size;
		this._sig = this._signature();
		return true;
	}
}

/** 访问统计单独存放，避免每次命中都往主库追加一行。 */
export class StatsFile {
	/** @param {string} file */
	constructor(file) {
		this.file = file;
		/** @type {Record<string, {hits:number,last:number}>} */
		this.data = {};
		/** @type {NodeJS.Timeout | null} */
		this._timer = null;
		try {
			this.data = JSON.parse(readFileSync(file, "utf8")) ?? {};
		} catch {
			this.data = {};
		}
	}

	/** @param {string} id */
	get(id) {
		return this.data[id] ?? { hits: 0, last: 0 };
	}

	/** @param {string[]} ids @param {number} now */
	touch(ids, now) {
		for (const id of ids) {
			const s = this.data[id] ?? { hits: 0, last: 0 };
			s.hits++;
			s.last = now;
			this.data[id] = s;
		}
		this._schedule();
	}

	/** @param {string} id */
	drop(id) {
		if (id in this.data) {
			delete this.data[id];
			this._schedule();
		}
	}

	_schedule() {
		if (this._timer) return;
		this._timer = setTimeout(() => this.flush(), 3000);
		this._timer.unref?.();
	}

	flush() {
		if (this._timer) clearTimeout(this._timer);
		this._timer = null;
		try {
			mkdirSync(dirname(this.file), { recursive: true });
			writeFileSync(this.file, JSON.stringify(this.data), "utf8");
		} catch {
			/* 统计丢失无关紧要 */
		}
	}
}
