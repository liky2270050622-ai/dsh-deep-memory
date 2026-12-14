#!/usr/bin/env node
// @ts-check
// 在 DSH 之外查看和整理记忆。
// 用法：node bin/cli.js <命令> [参数]   （--dir 指定数据目录，默认 $DSH_HOME/deep-memory）

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { MemoryEngine, TYPES, projectScope } from "../src/core/engine.js";

const HELP = `deep-memory 记忆管理

  stats                          统计
  list [--type T] [--limit N] [--recent]
  search <关键词>
  add <内容> [--type T] [--importance 1-5] [--tags a,b] [--pin] [--project 目录]
  edit <id> <新内容>
  pin <id> | unpin <id>
  forget <id>
  export [--md] [--out 文件]     导出（默认 JSON，--md 导出可读 Markdown）
  import <文件>                  导入 JSON 数组或本工具导出的文件（自动去重）
  compact                        压缩数据文件（会先留 .bak 备份）

  类型：${TYPES.join(" / ")}
  通用参数：--dir <数据目录>`;

/** @param {string[]} argv */
function parse(argv) {
	/** @type {string[]} */
	const pos = [];
	/** @type {Record<string, string | boolean>} */
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith("--")) {
			const key = a.slice(2);
			const next = argv[i + 1];
			if (next !== undefined && !next.startsWith("--") && !["pin", "md", "recent"].includes(key)) {
				flags[key] = next;
				i++;
			} else flags[key] = true;
		} else pos.push(a);
	}
	return { pos, flags };
}

const { pos, flags } = parse(process.argv.slice(2));
const cmd = pos.shift();
const dir = typeof flags.dir === "string"
	? resolve(flags.dir)
	: join(process.env.DSH_HOME || join(homedir(), ".dsh"), "deep-memory");
const engine = new MemoryEngine({ dir });
const str = (/** @type {unknown} */ v) => (typeof v === "string" ? v : undefined);

try {
	switch (cmd) {
		case "stats": {
			const s = engine.stat();
			console.log(`数据文件：${s.file}`);
			console.log(`共 ${s.total} 条`);
			for (const [k, v] of Object.entries(s.byType)) console.log(`  ${k}: ${v}`);
			for (const [k, v] of Object.entries(s.byScope)) console.log(`  [${k}] ${v}`);
			if (s.badLines) console.log(`⚠ 跳过了 ${s.badLines} 行损坏数据`);
			break;
		}
		case "list": {
			const recs = engine.list({
				types: str(flags.type) ? [String(flags.type)] : undefined,
				limit: Number(flags.limit) || 50,
				sort: flags.recent ? "recent" : "value",
			});
			for (const r of recs) console.log(engine.formatLine(r) + (r.pinned ? " 📌" : ""));
			if (!recs.length) console.log("（空）");
			break;
		}
		case "search": {
			const q = pos.join(" ");
			if (!q) throw new Error("请给出关键词");
			const hits = await engine.search(q, { limit: Number(flags.limit) || 10, touch: false, minScore: 0.05 });
			for (const h of hits) console.log(`${h.score.toFixed(2)}  ${engine.formatLine(h.record)}`);
			if (!hits.length) console.log("没有找到");
			break;
		}
		case "add": {
			const content = pos.join(" ");
			const r = engine.save({
				content,
				type: str(flags.type),
				importance: Number(flags.importance) || 3,
				tags: str(flags.tags),
				pinned: !!flags.pin,
				scope: str(flags.project) ? projectScope(String(flags.project)) : "global",
				source: "cli",
			});
			console.log(r.action === "created" ? `已新增 ${r.record.id}` : `已合并到 ${r.record.id}：${r.record.content}`);
			for (const x of r.related) console.log(`  相关：${engine.formatLine(x)}`);
			break;
		}
		case "edit": {
			const [id, ...rest] = pos;
			const r = engine.update(id, { content: rest.join(" ") });
			console.log(`已更新：${engine.formatLine(r)}`);
			break;
		}
		case "pin":
		case "unpin": {
			const r = engine.update(pos[0], { pinned: cmd === "pin" });
			console.log(`${cmd === "pin" ? "已置顶" : "已取消置顶"}：${engine.formatLine(r)}`);
			break;
		}
		case "forget": {
			console.log(engine.forget(pos[0], "cli") ? `已删除 ${pos[0]}` : `没有找到 ${pos[0]}`);
			break;
		}
		case "export": {
			const out = flags.md ? engine.toMarkdown() : JSON.stringify(engine.list({ limit: 1e9 }), null, 2);
			if (str(flags.out)) {
				writeFileSync(String(flags.out), out, "utf8");
				console.log(`已导出到 ${flags.out}`);
			} else console.log(out);
			break;
		}
		case "import": {
			const data = JSON.parse(readFileSync(pos[0], "utf8"));
			const list = Array.isArray(data) ? data : data.memories ?? [];
			let created = 0, merged = 0, failed = 0;
			for (const m of list) {
				try {
					const r = engine.save({ ...m, source: "import" });
					r.action === "created" ? created++ : merged++;
				} catch (e) {
					failed++;
					console.warn(`跳过：${/** @type {any} */ (e).message} — ${String(m.content).slice(0, 40)}`);
				}
			}
			console.log(`导入完成：新增 ${created}，合并 ${merged}，跳过 ${failed}`);
			break;
		}
		case "compact": {
			engine.store.maybeCompact(true);
			console.log("已压缩，备份在 memories.jsonl.bak");
			break;
		}
		default:
			console.log(HELP);
	}
} catch (e) {
	console.error(`错误：${/** @type {any} */ (e).message}`);
	process.exitCode = 1;
} finally {
	engine.close();
}
