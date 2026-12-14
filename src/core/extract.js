// @ts-check
// 自动提取：对话告一段落后，让模型从最近的对话里挑出“值得长期记住”的内容。
// 走任意 OpenAI 兼容的 chat/completions 接口，默认 DeepSeek 官方 API。

import { TYPES } from "./engine.js";

export const EXTRACT_SYSTEM = `你是一个“长期记忆整理员”。阅读一段用户与 AI 助手的对话，挑出以后的对话里仍然有用的信息。

只提取这些：
- profile：用户稳定的个人情况（职业、所在地、使用的设备/技术栈、家庭/宠物等用户主动提到的事）
- preference：用户明确表达的喜好、厌恶、习惯、对回答风格的要求
- fact：关于用户的项目、工作、人际关系的重要事实与决定
- episode：值得记住的经历或事件（写清楚时间）
- lesson：踩过的坑、得出的经验教训
- skill：用户认可的固定做法/流程
- todo：用户约定以后要做、或希望 AI 以后提醒的事

不要提取：寒暄、一次性的问题本身、AI 自己说的话（除非用户确认）、可以从代码/文件直接看到的内容、
密码/密钥/证件号/银行卡号等敏感信息、对第三方的隐私细节。

要求：
- 每条只写一件事，用第三人称完整句子（例如“用户在杭州做前端开发”），能脱离上下文独立看懂。
- 相对时间改成绝对日期（今天是 {{TODAY}}）。
- 已有记忆里有的不要重复；如果新信息推翻了已有记忆，用 replaces 填写旧记忆的 id。
- importance 1-5：5=核心身份/强烈偏好，3=一般有用，1=可有可无。
- scope：只和当前项目有关填 "project"，否则填 "global"。
- 没有值得记的就返回空数组。宁缺毋滥。

只输出 JSON：{"memories":[{"type":"...","content":"...","importance":3,"scope":"global","tags":["..."],"replaces":"可选的旧id"}]}`;

/**
 * @param {{role:string, text:string}[]} messages
 * @param {string[]} existingLines
 * @param {string} today
 */
export function buildExtractMessages(messages, existingLines, today) {
	const convo = messages
		.map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.text.slice(0, 2000)}`)
		.join("\n\n");
	const existing = existingLines.length ? existingLines.join("\n") : "（无）";
	return [
		{ role: "system", content: EXTRACT_SYSTEM.replace("{{TODAY}}", today) },
		{ role: "user", content: `【已有相关记忆】\n${existing}\n\n【最近对话】\n${convo}` },
	];
}

/**
 * 解析模型输出，容忍 ```json 包裹与多余文字。
 * @param {string} text
 * @returns {{type:string, content:string, importance:number, scope:string, tags:string[], replaces?:string}[]}
 */
export function parseExtraction(text) {
	const s = String(text ?? "");
	const start = s.indexOf("{");
	const end = s.lastIndexOf("}");
	if (start < 0 || end <= start) return [];
	let json;
	try {
		json = JSON.parse(s.slice(start, end + 1));
	} catch {
		return [];
	}
	const list = Array.isArray(json?.memories) ? json.memories : [];
	return list
		.filter((m) => m && typeof m.content === "string" && m.content.trim().length >= 4)
		.map((m) => ({
			type: TYPES.includes(m.type) ? m.type : "fact",
			content: m.content.trim(),
			importance: Number(m.importance) || 3,
			scope: m.scope === "project" ? "project" : "global",
			tags: Array.isArray(m.tags) ? m.tags.map(String) : [],
			replaces: typeof m.replaces === "string" && m.replaces ? m.replaces : undefined,
		}))
		.slice(0, 12);
}

/**
 * @param {{baseURL:string, apiKey:string, model:string, timeoutMs?:number}} llm
 * @param {{role:string, content:string}[]} messages
 * @param {AbortSignal} [signal]
 */
export async function chatJson(llm, messages, signal) {
	const timeout = AbortSignal.timeout(llm.timeoutMs ?? 60000);
	const res = await fetch(`${llm.baseURL.replace(/\/+$/, "")}/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${llm.apiKey}` },
		body: JSON.stringify({
			model: llm.model,
			messages,
			temperature: 0.2,
			max_tokens: 1500,
			response_format: { type: "json_object" },
		}),
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	if (!res.ok) throw new Error(`chat HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
	const json = await res.json();
	return String(json.choices?.[0]?.message?.content ?? "");
}
