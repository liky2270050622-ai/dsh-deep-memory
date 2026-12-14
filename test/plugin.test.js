// 用一个假的 DSH 宿主测试适配层：事件注入、工具读写、自动整理。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { applyPlugin } from "../src/plugin.js";

function fakeHost() {
	const handlers = new Map();
	const tools = new Map();
	const effects = [];
	return {
		handlers,
		tools,
		effects,
		ctx: {
			on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
			effect(fn) { effects.push(fn()); },
			tools: { register(def) { tools.set(def.name, def); } },
		},
	};
}

const userMsg = (text) => ({ role: "user", content: [{ type: "text", text }], source: { kind: "user" } });
const session = (id, cwd) => ({ id, header: { cwd } });
const quiet = () => {};

async function step(host, sess, messages) {
	const pre = host.handlers.get("agent/pre-step");
	return pre({ agent: { session: sess }, signal: new AbortController().signal }, async () => ({ kind: "enter", messages }));
}

test("工具保存 → 新会话开头注入画像，相关消息时注入相关记忆", async () => {
	const host = fakeHost();
	const dir = mkdtempSync(join(tmpdir(), "deepmem-p-"));
	applyPlugin(host.ctx, { dataDir: dir }, { defineTool: (d) => d, log: quiet });
	assert.deepEqual([...host.tools.keys()].sort(), ["memory_forget", "memory_list", "memory_save", "memory_search", "memory_update"]);

	const exec = { agent: { session: session("s1", "/proj/a") } };
	const save = host.tools.get("memory_save").execute;
	assert.match(await save({ content: "用户叫阿青，是一名高中物理老师", type: "profile", importance: 5 }, exec), /已保存/);
	assert.match(await save({ content: "用户的猫叫团子，是一只橘猫", type: "fact" }, exec), /已保存/);
	assert.match(await save({ content: "这个项目用 pnpm 管理依赖", type: "fact", scope: "project" }, exec), /已保存/);
	assert.match(await save({ content: "我的密码是 abc12345678" }, exec), /失败/);

	// 新会话第一步：应带上常驻记忆（画像）+ 使用规则
	const s2 = session("s2", "/proj/b");
	const d1 = await step(host, s2, [userMsg("团子最近老是掉毛怎么办")]);
	assert.equal(d1.kind, "enter");
	const texts = d1.messages.map((m) => m.content[0].text);
	assert.equal(d1.messages.length, 3);
	assert.match(texts[1], /阿青/);
	assert.match(texts[1], /长期记忆使用规则/);
	assert.match(texts[2], /橘猫/);
	assert.doesNotMatch(texts.join(), /pnpm/); // 别的项目的记忆不应出现
	assert.equal(d1.messages[1].source.kind, "deep-memory");
	assert.equal(d1.messages[1].source.form, "notice");
	assert.ok(d1.messages[1].source.summary.length <= 120);

	// 同一条消息的后续步骤（工具调用之后）不重复注入
	const d2 = await step(host, s2, []);
	assert.equal(d2.messages.length, 0);

	// 回到项目 a：项目记忆可检索
	const s3 = session("s3", "/proj/a");
	const d3 = await step(host, s3, [userMsg("用 pnpm 安装依赖报错了")]);
	assert.match(d3.messages.map((m) => m.content[0].text).join(), /pnpm 管理依赖/);
});

test("工具：检索、更新、遗忘、列表", async () => {
	const host = fakeHost();
	applyPlugin(host.ctx, { dataDir: mkdtempSync(join(tmpdir(), "deepmem-p-")) }, { defineTool: (d) => d, log: quiet });
	const t = (n) => host.tools.get(n).execute;
	const exec = { agent: { session: session("s1", "/x") } };
	const saved = await t("memory_save")({ content: "用户住在成都", type: "profile" }, exec);
	const id = saved.match(/(m[0-9a-z]+)/)[1];
	assert.match(await t("memory_search")({ query: "成都" }, exec), /成都/);
	assert.match(await t("memory_update")({ id, content: "用户 2026 年 12 月搬到了重庆" }, exec), /重庆/);
	assert.match(await t("memory_list")({}, exec), /共 1 条/);
	assert.match(await t("memory_forget")({ id }, exec), /已删除/);
	assert.match(await t("memory_search")({ query: "重庆" }, exec), /没有找到/);
});

test("自动整理：turn/end 之后调用模型并写入记忆", async () => {
	// 假的 OpenAI 兼容接口
	let lastBody = null;
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			lastBody = JSON.parse(body);
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({
				choices: [{ message: { content: JSON.stringify({ memories: [
					{ type: "preference", content: "用户喜欢简洁、不带表情的回答", importance: 4, scope: "global" },
					{ type: "fact", content: "用户的银行卡号是 6222 0000 1111 2222", importance: 3, scope: "global" },
				] }) } }],
			}));
		});
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const port = server.address().port;
	process.env.DEEPMEM_TEST_KEY = "test-key";
	try {
		const host = fakeHost();
		const { engine, runExtraction } = applyPlugin(host.ctx, {
			dataDir: mkdtempSync(join(tmpdir(), "deepmem-p-")),
			extraction: { enabled: true, baseURL: `http://127.0.0.1:${port}`, apiKeyEnv: "DEEPMEM_TEST_KEY", debounceMs: 60000 },
		}, { defineTool: (d) => d, log: quiet });
		const ev = host.handlers.get("session/event");
		const s = session("s9", "/x");
		ev(s, { type: "user/message", data: userMsg("以后回答我简洁一点，别带表情符号，看着累") });
		ev(s, { type: "assistant/message", data: { message: { content: [{ type: "text", text: "好的。" }] } } });
		ev(s, { type: "turn/end" });
		await runExtraction("s9"); // 不等 60 秒，直接触发
		assert.equal(lastBody.model, "deepseek-chat");
		assert.match(lastBody.messages[1].content, /别带表情符号/);
		const all = engine.list();
		assert.equal(all.length, 1); // 银行卡那条被敏感过滤拦下
		assert.equal(all[0].source, "auto");
		host.effects.forEach((f) => f?.());
	} finally {
		server.close();
		delete process.env.DEEPMEM_TEST_KEY;
	}
});
