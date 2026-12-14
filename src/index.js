// @ts-check
// DeepSeek Harness 插件入口。
import z from "@deepseek-ai/schemastery";
import "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { PLUGIN_NAME, buildConfig, applyPlugin } from "./plugin.js";

export const name = PLUGIN_NAME;
/** 等这些服务就绪后再加载：agents（pre-step 事件）、tools（注册工具） */
export const inject = ["agents", "tools"];
export const Config = buildConfig(z);

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
	applyPlugin(ctx, config, { defineTool });
}
