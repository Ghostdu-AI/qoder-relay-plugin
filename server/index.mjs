#!/usr/bin/env node
/**
 * 中继控制台 MCP Server。
 *
 * 这个进程只做三件事：
 *  1. 给配置页面提供工具（状态、配置读写、部署/修复/卸载、日志、Qoder provider 只读信息）；
 *  2. 把页面请求代理到本机中继的 /admin/* 接口；
 *  3. 返回 MCP App 的 HTML 资源。
 *
 * 中继本体不在这里跑：它部署到 %LOCALAPPDATA%\qoder-relay-plugin\runtime，
 * 由计划任务/Startup 拉起，这样插件升级、页面关闭、Qoder 重载都不会带走中继。
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  CONFIG_FILE,
  DEFAULT_CONFIG,
  PRESETS,
  VERSION,
  configPaths,
  loadConfig,
  normalizeConfig,
  saveConfig,
} from "../runtime/config.mjs";
import {
  deploy,
  readLogs,
  readQoderProviders,
  statusSummary,
  stopRelay,
  uninstall,
} from "./deploy.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SERVER_NAME = "qoder-relay-plugin";
const RESOURCE_URI = `ui://qoder-relay/console/v${VERSION}.html`;

function iconDataUrl(file) {
  try {
    return `data:image/png;base64,${fs.readFileSync(path.join(ROOT, "assets", file)).toString("base64")}`;
  } catch {
    return null;
  }
}

const ICONS = [
  { src: iconDataUrl("icon.png"), mimeType: "image/png", sizes: ["64x64"] },
].filter((icon) => icon.src);

const ICON_META = ICONS.length ? { icons: ICONS } : {};

const emptySchema = { type: "object", properties: {}, additionalProperties: false };

const UI_META = {
  ui: { resourceUri: RESOURCE_URI, visibility: ["app"] },
  "qoder/ui": { entrypoints: [{ type: "global" }] },
};

const APP_ONLY = { ui: { visibility: ["app"] } };

const TOOLS = [
  {
    name: "open_relay_console",
    title: "中继控制台",
    description: "打开中继控制台：部署/修复中继、编辑上游与会话头、查看状态和日志。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    ...ICON_META,
    _meta: UI_META,
  },
  {
    name: "relay_settings",
    title: "中继设置",
    description: "插件配置入口；打开中继控制台的设置页。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    ...ICON_META,
    _meta: {
      ui: { resourceUri: RESOURCE_URI, visibility: ["app"] },
      "qoder/ui": { entrypoints: [{ type: "settings" }] },
    },
  },
  {
    name: "relay_status",
    title: "中继状态",
    description: "查看中继是否运行、上游地址、监听端口、PID、计划任务状态和部署路径。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "relay_config_get",
    title: "读取中继配置",
    description: "读取中继完整配置和预设。仅在本机配置页面使用。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: APP_ONLY,
  },
  {
    name: "relay_config_set",
    title: "保存中继配置",
    description: "保存中继配置。监听地址变化需要重启中继；其他字段立即生效。",
    inputSchema: {
      type: "object",
      properties: {
        config: { type: "object", description: "完整或部分配置对象。" },
      },
      required: ["config"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY,
  },
  {
    name: "relay_deploy",
    title: "部署或修复中继",
    description: "把运行时复制到稳定目录，注册计划任务/登录启动项并启动中继。",
    inputSchema: {
      type: "object",
      properties: {
        restart: { type: "boolean", description: "是否先停止现有实例再启动，默认 true。" },
        force: { type: "boolean", description: "端口被旧中继占用时，强制停止旧中继并接管。" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: APP_ONLY,
  },
  {
    name: "relay_stop",
    title: "停止中继",
    description: "停止本插件的中继进程和计划任务，保留运行时与配置。",
    inputSchema: {
      type: "object",
      properties: {
        force: { type: "boolean", description: "端口被旧中继占用时，强制停止旧中继。" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    _meta: APP_ONLY,
  },
  {
    name: "relay_uninstall",
    title: "停止并卸载中继",
    description: "停止中继、移除计划任务和登录启动项。可选删除运行时与配置。",
    inputSchema: {
      type: "object",
      properties: {
        confirmed: { type: "boolean", description: "必须为 true 才会执行。" },
        purge: { type: "boolean", description: "同时删除运行时、日志和配置。" },
        force: { type: "boolean", description: "端口被旧中继占用时，强制停止旧中继。" },
      },
      required: ["confirmed"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    _meta: APP_ONLY,
  },
  {
    name: "relay_logs",
    title: "中继日志",
    description: "读取中继日志末尾若干行。",
    inputSchema: {
      type: "object",
      properties: {
        tail: { type: "integer", minimum: 1, maximum: 1000, description: "返回末尾多少行，默认 200。" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: APP_ONLY,
  },
  {
    name: "qoder_providers",
    title: "Qoder Provider 状态",
    description: "只读列出 Qoder 当前自定义 provider 的 baseUrl，便于确认是否已指向中继。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: APP_ONLY,
  },
];

function textResult(text, structuredContent) {
  return { content: [{ type: "text", text }], structuredContent };
}

function errorResult(error) {
  return { content: [{ type: "text", text: `操作失败：${error.message}` }], isError: true };
}

async function relayFetch(pathname, options = {}) {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    throw new Error(`配置无效，无法连接中继：${error.message}`);
  }
  const host = config.listen.host === "::1" ? "[::1]" : config.listen.host;
  const base = `http://${host}:${config.listen.port}`;
  let response;
  try {
    response = await fetch(`${base}${pathname}`, {
      ...options,
      headers: {
        "content-type": "application/json",
        "x-relay-admin": "1",
        ...(options.headers || {}),
      },
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    throw new Error(`连接中继失败（${base}）：${error.message}`);
  }
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!response.ok || data.ok === false) {
    throw new Error(data.error || `中继返回 HTTP ${response.status}`);
  }
  return data;
}

async function callTool(name, args = {}) {
  if (name === "open_relay_console" || name === "relay_settings") {
    return textResult("中继控制台已就绪。", { ok: true, opened: true });
  }
  if (name === "relay_status") {
    const data = await statusSummary();
    const state = data.foreign
      ? "端口被其他中继占用"
      : data.running
        ? "运行中"
        : data.deployed
          ? "已部署但未运行"
          : "未部署";
    return textResult(
      `中继${state}${data.health?.upstream ? ` · 上游 ${data.health.upstream}` : ""}${
        data.health?.pid ? ` · PID ${data.health.pid}` : ""
      }`,
      data,
    );
  }
  if (name === "relay_config_get") {
    let config;
    let error = null;
    try {
      config = loadConfig();
    } catch (caught) {
      error = String(caught?.message || caught);
      config = normalizeConfig(DEFAULT_CONFIG);
    }
    const status = await statusSummary();
    return textResult(
      config ? `已读取中继配置：上游 ${config.upstream}，监听 ${config.listen.host}:${config.listen.port}` : `配置读取失败：${error}`,
      {
        ok: !error,
        config,
        configError: error,
        presets: PRESETS,
        paths: configPaths(),
        status,
      },
    );
  }
  if (name === "relay_config_set") {
    if (!args || typeof args.config !== "object" || args.config === null) {
      throw new Error("config 必须是一个对象");
    }
    let base;
    try {
      base = loadConfig();
    } catch {
      base = undefined;
    }
    const saved = normalizeConfig(args.config, base);
    saveConfig(saved);
    const status = await statusSummary();
    const running = Boolean(status.health?.ok);
    const sameInstance = running && status.health.configPath === CONFIG_FILE;
    let restartRequired = false;
    try {
      if (sameInstance) {
        const result = await relayFetch("/admin/config", {
          method: "PUT",
          body: JSON.stringify({ config: saved }),
        });
        restartRequired = Boolean(result.restartRequired);
      } else if (running) {
        restartRequired = true;
      }
    } catch (error) {
      restartRequired = true;
      return textResult(
        `配置已写入 ${CONFIG_FILE}，但热加载失败，需要重启中继：${error.message}`,
        { ok: true, config: saved, restartRequired: true, configPath: CONFIG_FILE, warning: error.message },
      );
    }
    return textResult(
      `配置已保存${restartRequired ? "，监听地址变化需要重启中继" : "并已生效"}。`,
      { ok: true, config: saved, restartRequired, configPath: CONFIG_FILE },
    );
  }
  if (name === "relay_deploy") {
    const result = await deploy({
      restart: args.restart !== false,
      force: args.force === true,
    });
    return textResult(
      result.ok
        ? `部署完成：${result.steps?.slice(-2).join("；") || "中继已启动"}`
        : `部署未完成：${result.error || result.warnings?.join("；") || "请查看日志"}`,
      result,
    );
  }
  if (name === "relay_stop") {
    const result = await stopRelay({ force: args.force === true });
    return textResult(
      result.ok ? "中继已停止。" : `停止未完成：${result.error || "端口仍被占用"}`,
      result,
    );
  }
  if (name === "relay_uninstall") {
    if (args.confirmed !== true) throw new Error("需要 confirmed: true");
    const result = await uninstall({ purge: args.purge === true, force: args.force === true });
    return textResult(
      result.ok ? "中继已停止并移除启动项。" : `卸载未完成：${result.error || "端口仍被占用"}`,
      result,
    );
  }
  if (name === "relay_logs") {
    const result = readLogs(args.tail);
    return textResult(
      result.ok ? `读取 ${result.lines.length} 行日志：${result.file}` : `读取日志失败：${result.error}`,
      result,
    );
  }
  if (name === "qoder_providers") {
    const result = await readQoderProviders();
    const count = result.providers?.length || 0;
    return textResult(
      result.ok
        ? `Qoder 有 ${count} 个 provider；中继期望的 Base URL 是 ${result.expectedBaseUrl}`
        : `读取 Qoder provider 失败：${result.error}`,
      result,
    );
  }
  throw new Error(`未知工具：${name}`);
}

function resourcePayload() {
  const file = path.join(ROOT, "ui", "index.html");
  const html = fs.readFileSync(file, "utf8");
  return {
    contents: [
      {
        uri: RESOURCE_URI,
        name: "中继控制台",
        mimeType: "text/html;profile=mcp-app",
        text: html,
        _meta: {
          ui: {
            prefersBorder: false,
            csp: { frameDomains: [], connectDomains: [], resourceDomains: [] },
          },
          "qoder/ui": {
            availableDisplayModes: ["inline", "fullscreen"],
            preferredDisplayMode: "fullscreen",
          },
        },
      },
    ],
  };
}

async function dispatch(message) {
  if (
    !message ||
    Array.isArray(message) ||
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string"
  ) {
    return null;
  }
  const hasId = Object.hasOwn(message, "id") && message.id !== null;
  const reply = (result) => ({ jsonrpc: "2.0", id: message.id, result });
  const fail = (code, msg) => ({ jsonrpc: "2.0", id: message.id, error: { code, message: msg } });

  try {
    if (message.method === "initialize") {
      return reply({
        protocolVersion: message.params?.protocolVersion || "2025-11-25",
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: { name: SERVER_NAME, version: VERSION },
      });
    }
    if (message.method === "ping") return reply({});
    if (message.method === "tools/list") return reply({ tools: TOOLS });
    if (message.method === "resources/list") {
      return reply({
        resources: [
          {
            uri: RESOURCE_URI,
            name: "中继控制台",
            mimeType: "text/html;profile=mcp-app",
          },
        ],
      });
    }
    if (message.method === "resources/read") {
      const uri = message.params?.uri;
      if (uri !== RESOURCE_URI) return hasId ? fail(-32002, `未知资源：${uri}`) : null;
      return reply(resourcePayload());
    }
    if (message.method === "tools/call") {
      const name = message.params?.name;
      const args = message.params?.arguments || {};
      if (!TOOLS.some((tool) => tool.name === name)) {
        return reply(errorResult(new Error(`未知工具：${name}`)));
      }
      try {
        return reply(await callTool(name, args));
      } catch (error) {
        return reply(errorResult(error));
      }
    }
    if (!hasId) return null;
    return fail(-32601, `未实现的方法：${message.method}`);
  } catch (error) {
    if (!hasId) return null;
    return fail(-32000, error.message);
  }
}

async function runStdio() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (error) {
      process.stderr.write(`[${SERVER_NAME}] 无法解析 JSON-RPC：${error.message}\n`);
      continue;
    }
    const response = await dispatch(message);
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  }
}

runStdio();
