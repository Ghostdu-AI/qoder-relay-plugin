#!/usr/bin/env node
/**
 * 通用中继配置模型。
 *
 * 这份文件同时被 MCP Server 和部署后的中继运行时使用，所以只依赖 Node 内置模块，
 * 不读取插件目录，也不做任何 I/O 之外的副作用。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const APP_ID = "qoder-relay-plugin";
export const VERSION = "1.1.3";

const LOCAL = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
const ROAMING = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
const HOME = os.homedir();

export const DATA_DIR = process.env.QODER_RELAY_DATA_DIR || path.join(LOCAL, APP_ID);
export const RUNTIME_DIR = path.join(DATA_DIR, "runtime");
export const LOG_DIR = path.join(DATA_DIR, "logs");
export const LOG_FILE = process.env.QODER_RELAY_LOG || path.join(LOG_DIR, "relay.log");
export const PID_FILE = path.join(DATA_DIR, "relay.pid");
export const SUPERVISOR_PID_FILE = path.join(DATA_DIR, "supervisor.pid");
export const CONFIG_DIR = process.env.QODER_RELAY_CONFIG_DIR || path.join(ROAMING, APP_ID);
export const CONFIG_FILE = process.env.QODER_RELAY_CONFIG || path.join(CONFIG_DIR, "config.json");
export const TASK_NAME = process.env.QODER_RELAY_TASK_NAME || APP_ID;
const STARTUP_DIR = path.join(
  ROAMING,
  "Microsoft",
  "Windows",
  "Start Menu",
  "Programs",
  "Startup",
);
export const STARTUP_LNK = path.join(STARTUP_DIR, `${APP_ID}.lnk`);
// 兼容旧版本部署留下的 vbs；新部署只创建 .lnk。
export const STARTUP_VBS = path.join(STARTUP_DIR, `${APP_ID}.vbs`);

export const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "expect",
]);

export const BLOCKED_CONFIG_HEADERS = new Set([...HOP_BY_HOP, "cookie"]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_CONFIG_HEADERS = 64;
const MAX_CONFIG_HEADER_VALUE = 8192;

export const PRESETS = {
  "opencode-go": {
    label: "OpenCode Go",
    description: "给 OpenCode Go 网关补 x-opencode-session，错误按 Qoder 兼容形状改写。",
    config: {
      preset: "opencode-go",
      upstream: "https://opencode.ai/zen/go",
      session: {
        header: "x-opencode-session",
        mode: "fingerprint",
        prefix: "qoder",
        fixed: "",
      },
      path: { stripPrefixes: ["/zen/go", "/inference/go/openai"] },
      qoderCompat: { rewriteQuotaErrors: true },
    },
  },
  openai: {
    label: "OpenAI",
    description: "标准 OpenAI API，不注入会话头，错误原样透传。",
    config: {
      preset: "openai",
      upstream: "https://api.openai.com",
      session: {
        header: "",
        mode: "off",
        prefix: "",
        fixed: "",
      },
      path: { stripPrefixes: [] },
      qoderCompat: { rewriteQuotaErrors: false },
    },
  },
  custom: {
    label: "自定义",
    description: "自行填写上游地址、会话头与路径规则。",
    config: {
      preset: "custom",
    },
  },
};

export const DEFAULT_CONFIG = {
  version: 1,
  preset: "opencode-go",
  listen: {
    host: "127.0.0.1",
    port: 8787,
  },
  upstream: "https://opencode.ai/zen/go",
  session: {
    header: "x-opencode-session",
    mode: "fingerprint",
    prefix: "qoder",
    fixed: "",
  },
  headers: {},
  request: {
    timeoutMs: 900000,
    idleMs: 180000,
    maxBodyBytes: 268435456,
  },
  path: {
    stripPrefixes: ["/zen/go", "/inference/go/openai"],
  },
  qoderCompat: {
    rewriteQuotaErrors: true,
  },
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const SESSION_MODES = new Set(["off", "client", "fingerprint", "fixed"]);

const clone = (value) => JSON.parse(JSON.stringify(value));

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function merge(base, patch) {
  if (!isPlainObject(patch)) return clone(base);
  const out = isPlainObject(base) ? clone(base) : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = merge(out[key], value);
    else out[key] = clone(value);
  }
  return out;
}

function normalizeHeaders(input, sessionHeader) {
  const out = {};
  if (!input) return out;
  const entries = Array.isArray(input)
    ? input.map((item) => [item?.name, item?.value])
    : Object.entries(input);
  for (const [rawName, rawValue] of entries) {
    const name = String(rawName ?? "").trim().toLowerCase();
    if (!name) continue;
    if (!HEADER_NAME_RE.test(name)) throw new Error(`非法请求头名称：${name}`);
    if (BLOCKED_CONFIG_HEADERS.has(name)) throw new Error(`不允许配置逐跳请求头：${name}`);
    if (sessionHeader && name === sessionHeader) {
      throw new Error(`会话头 ${sessionHeader} 由会话配置管理，不能放进自定义请求头`);
    }
    const value = String(rawValue ?? "").trim();
    if (/[\r\n]/.test(value)) throw new Error(`请求头 ${name} 的值包含换行`);
    if (value.length > MAX_CONFIG_HEADER_VALUE) throw new Error(`请求头 ${name} 的值过长`);
    if (!value) continue;
    if (Object.keys(out).length >= MAX_CONFIG_HEADERS) {
      throw new Error(`请求头数量不能超过 ${MAX_CONFIG_HEADERS} 个`);
    }
    out[name] = value;
  }
  return out;
}

function normalizeStripPrefixes(input) {
  if (input === undefined) return clone(DEFAULT_CONFIG.path.stripPrefixes);
  if (!Array.isArray(input)) throw new Error("path.stripPrefixes 必须是数组");
  const out = [];
  for (const item of input) {
    const value = String(item ?? "").trim();
    if (!value) continue;
    if (!value.startsWith("/")) throw new Error(`路径前缀必须以 / 开头：${value}`);
    if (value === "/") throw new Error("路径前缀不能是根路径 /");
    if (out.length >= 10) throw new Error("路径前缀最多 10 个");
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

export function normalizeConfig(input, base = DEFAULT_CONFIG) {
  const provided = isPlainObject(input) ? input : {};
  const merged = merge(base, provided);
  const config = {
    version: 1,
    preset: String(merged.preset || "custom").trim() || "custom",
    listen: {
      host: String(merged?.listen?.host || DEFAULT_CONFIG.listen.host).trim(),
      port: Number(merged?.listen?.port),
    },
    upstream: String(merged.upstream || "").trim().replace(/\/+$/, ""),
    session: {
      header: String(merged?.session?.header || "").trim().toLowerCase(),
      mode: String(merged?.session?.mode || "off").trim(),
      prefix: String(merged?.session?.prefix || "").trim(),
      fixed: String(merged?.session?.fixed || "").trim(),
    },
    headers: {},
    request: {
      timeoutMs: Number(merged?.request?.timeoutMs),
      idleMs: Number(merged?.request?.idleMs),
      maxBodyBytes: Number(merged?.request?.maxBodyBytes),
    },
    path: {
      stripPrefixes: normalizeStripPrefixes(merged?.path?.stripPrefixes),
    },
    qoderCompat: {
      rewriteQuotaErrors: merged?.qoderCompat?.rewriteQuotaErrors !== false,
    },
  };

  if (!LOOPBACK_HOSTS.has(config.listen.host)) {
    throw new Error("listen.host 只能是 127.0.0.1、::1 或 localhost");
  }
  if (!Number.isInteger(config.listen.port) || config.listen.port < 1 || config.listen.port > 65535) {
    throw new Error("listen.port 必须是 1-65535 的整数");
  }

  let upstream;
  try {
    upstream = new URL(config.upstream);
  } catch {
    throw new Error("upstream 必须是合法的 http/https 地址");
  }
  if (!/^https?:$/.test(upstream.protocol)) throw new Error("upstream 只支持 http/https");
  if (upstream.username || upstream.password) throw new Error("upstream 不能包含用户名或密码");

  if (!SESSION_MODES.has(config.session.mode)) {
    throw new Error("session.mode 必须是 off、client、fingerprint 或 fixed");
  }
  if (config.session.header && !HEADER_NAME_RE.test(config.session.header)) {
    throw new Error("session.header 不是合法的请求头名称");
  }
  if (BLOCKED_CONFIG_HEADERS.has(config.session.header)) {
    throw new Error("session.header 不能是逐跳请求头");
  }
  if (!config.session.header) config.session.mode = "off";
  if (config.session.mode === "fixed" && !config.session.fixed) {
    throw new Error("session.mode 为 fixed 时必须填写 session.fixed");
  }
  if (config.session.prefix && !/^[A-Za-z0-9_.-]{1,32}$/.test(config.session.prefix)) {
    throw new Error("session.prefix 只能包含字母、数字、点、下划线和短横线，最多 32 位");
  }

  for (const key of ["timeoutMs", "idleMs"]) {
    const value = config.request[key];
    if (!Number.isFinite(value) || value < 1000 || value > 86400000) {
      throw new Error(`request.${key} 必须是 1000-86400000 之间的毫秒数`);
    }
  }
  if (
    !Number.isInteger(config.request.maxBodyBytes) ||
    config.request.maxBodyBytes < 1024 ||
    config.request.maxBodyBytes > 1073741824
  ) {
    throw new Error("request.maxBodyBytes 必须是 1024-1073741824 之间的整数");
  }

  config.headers = normalizeHeaders(
    Object.hasOwn(provided, "headers") ? provided.headers : merged.headers,
    config.session.header,
  );
  return config;
}

export function loadConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_FILE, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return normalizeConfig(DEFAULT_CONFIG);
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`配置文件不是合法 JSON：${error.message}`);
  }
  return normalizeConfig(parsed, DEFAULT_CONFIG);
}

export function saveConfig(input) {
  const config = normalizeConfig(input, DEFAULT_CONFIG);
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
  const text = JSON.stringify(config, null, 2) + "\n";
  fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(tmp, CONFIG_FILE);
  } catch {
    fs.rmSync(CONFIG_FILE, { force: true });
    fs.renameSync(tmp, CONFIG_FILE);
  }
  return config;
}

export function configPaths() {
  return {
    appId: APP_ID,
    version: VERSION,
    configFile: CONFIG_FILE,
    configDir: CONFIG_DIR,
    dataDir: DATA_DIR,
    runtimeDir: RUNTIME_DIR,
    logFile: LOG_FILE,
    taskName: TASK_NAME,
    startupLnk: STARTUP_LNK,
    startupVbs: STARTUP_VBS,
    platform: process.platform,
    home: HOME,
  };
}

export function presetConfig(name) {
  const preset = PRESETS[name];
  if (!preset) throw new Error(`未知预设：${name}`);
  return normalizeConfig(merge(DEFAULT_CONFIG, preset.config), DEFAULT_CONFIG);
}
