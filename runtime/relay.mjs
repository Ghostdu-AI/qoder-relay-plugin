#!/usr/bin/env node
/**
 * 通用 OpenAI 兼容中继。
 *
 * 目标不是绑定某一家网关，而是把「上游地址、会话请求头、附加请求头、错误兼容」
 * 全部变成可配置项。默认预设是 OpenCode Go，但换成任何 OpenAI 兼容服务都可以。
 *
 * 特性：
 *  - 监听本机回环地址，把 /v1/... 透传到配置的上游根地址；
 *  - 按配置注入会话请求头（固定值 / 客户端标识 / 首条 user 消息指纹 / 关闭）；
 *  - 支持附加自定义请求头，热加载配置；
 *  - 其余请求头、请求体、SSE 流、状态码、usage 全部透传；
 *  - 可选的 Qoder 错误兼容：把额度类 429 改写成 Qoder 能立即显示的 402 + code 116。
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import {
  BLOCKED_CONFIG_HEADERS,
  CONFIG_FILE,
  HOP_BY_HOP,
  LOG_FILE,
  PID_FILE,
  VERSION,
  loadConfig,
  normalizeConfig,
  saveConfig,
} from "./config.mjs";

fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });

const SESSION_BY_FINGERPRINT = new Map();
const MAX_TRACKED = 512;

const QUOTA_PATTERN =
  /usage limit|insufficient_quota|exceeded your current quota|credit balance|payment required|go_usage_limit|GoUsageLimitError|quota exceeded|out of credits|no available credit|billing_hard_limit|billing not active/i;

let configState = {
  config: null,
  error: null,
  loadedAt: 0,
};

function logLine(obj) {
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + "\n");
  } catch {
    /* 日志写不了不影响转发 */
  }
}

function currentConfig() {
  return configState.config;
}

function loadConfigState(reason) {
  try {
    const config = loadConfig();
    configState = { config, error: null, loadedAt: Date.now() };
    logLine({
      event: "config_loaded",
      reason,
      path: CONFIG_FILE,
      upstream: config.upstream,
      port: config.listen.port,
      session_header: config.session.header,
      session_mode: config.session.mode,
      headers: Object.keys(config.headers),
    });
    return true;
  } catch (error) {
    configState.error = String(error?.message || error);
    logLine({ event: "config_load_error", reason, path: CONFIG_FILE, error: configState.error });
    return false;
  }
}

function rememberSession(fingerprint) {
  const cached = SESSION_BY_FINGERPRINT.get(fingerprint);
  if (cached) return cached;
  const digest = crypto.createHash("sha256").update(fingerprint).digest("hex").slice(0, 24);
  const config = currentConfig();
  const id = config.session.prefix ? `${config.session.prefix}-${digest}` : digest;
  if (SESSION_BY_FINGERPRINT.size >= MAX_TRACKED) {
    SESSION_BY_FINGERPRINT.delete(SESSION_BY_FINGERPRINT.keys().next().value);
  }
  SESSION_BY_FINGERPRINT.set(fingerprint, id);
  return id;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("\n");
  }
  return "";
}

function sanitizeSessionPart(value) {
  return String(value).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64);
}

function explicitSession(payload) {
  return (
    payload?.session_id ||
    payload?.conversation_id ||
    payload?.metadata?.session_id ||
    payload?.metadata?.conversation_id ||
    payload?.user
  );
}

/** 会话头取值：配置决定是否注入、以及用哪种策略。 */
function sessionValue(payload) {
  const config = currentConfig();
  const session = config.session;
  if (!session.header || session.mode === "off") return null;
  if (session.mode === "fixed") return session.fixed;

  const explicit = explicitSession(payload);
  if (typeof explicit === "string" && explicit.trim()) {
    const part = sanitizeSessionPart(explicit);
    if (!part) return null;
    return session.prefix ? `${session.prefix}-${part}` : part;
  }
  if (session.mode === "client") return null;

  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const firstUser = messages.find((message) => message?.role === "user");
  if (!firstUser) return session.prefix ? `${session.prefix}-no-messages` : "no-messages";
  const body = textOf(firstUser.content).slice(0, 4000);
  return rememberSession(`${session.prefix}|${body}`);
}

function forwardHeaders(req) {
  const out = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    if (value === undefined) continue;
    out[key] = Array.isArray(value) ? value.join(", ") : value;
  }
  const ua = req.headers["user-agent"];
  out["user-agent"] =
    ua && !/undici|node/i.test(String(ua))
      ? String(ua)
      : `qoder-relay-plugin/${VERSION} (generic openai-compatible relay)`;
  return out;
}

function applyConfiguredHeaders(out) {
  const config = currentConfig();
  for (const [name, value] of Object.entries(config.headers)) {
    if (BLOCKED_CONFIG_HEADERS.has(name)) continue;
    if (name === config.session.header) continue;
    out[name] = value;
  }
  return out;
}

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

/** 把上游错误改写成 Qoder 能立刻显示的形状。返回 { status, body, kind, contentType }。 */
function rewriteUpstreamError(status, rawText, upstreamType) {
  const config = currentConfig();
  const text = String(rawText || "");
  if (!config.qoderCompat.rewriteQuotaErrors) {
    return { status, kind: "passthrough", body: text, contentType: upstreamType || "text/plain" };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* 非 JSON（HTML 错误页之类），下面兜底包一层 */
  }

  const errObj = parsed && typeof parsed.error === "object" && parsed.error ? parsed.error : parsed;
  const type = String(errObj?.type || parsed?.type || "").trim();
  const code = errObj?.code ?? parsed?.code;
  const message =
    String(errObj?.message || parsed?.message || text || "").trim() ||
    `upstream returned HTTP ${status}`;
  const clipped = message.slice(0, 1200);
  const haystack = `${type} ${code ?? ""} ${clipped}`;

  if (QUOTA_PATTERN.test(haystack)) {
    return {
      status: 402,
      kind: "quota_exhausted",
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        error: {
          code: "116",
          type: type || "insufficient_quota",
          message: `上游额度已用完：${clipped}`,
          retryable: false,
        },
      }),
    };
  }

  if (parsed) return { status, kind: "passthrough", body: text, contentType: upstreamType || "application/json" };
  return {
    status,
    kind: "wrapped",
    contentType: "application/json; charset=utf-8",
    body: JSON.stringify({ error: { type: type || "UpstreamError", message: clipped } }),
  };
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error(`request body too large (> ${maxBytes} bytes)`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", (error) => reject(error));
    req.on("aborted", () => reject(new Error("client aborted while sending request body")));
  });
}

function adminAllowed(req) {
  const origin = String(req.headers.origin || "");
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)) return false;
  return String(req.headers["x-relay-admin"] || "") === "1";
}

function healthPayload() {
  const config = currentConfig();
  return {
    ok: true,
    instance: "qoder-relay-plugin",
    version: VERSION,
    upstream: config.upstream,
    port: config.listen.port,
    pid: process.pid,
    uptime_s: Math.round(process.uptime()),
    sessions: SESSION_BY_FINGERPRINT.size,
    headers: Object.keys(config.headers).length,
    headerNames: Object.keys(config.headers),
    sessionHeader: config.session.header,
    sessionMode: config.session.mode,
    configPath: CONFIG_FILE,
    logFile: LOG_FILE,
    startedAt: STARTED_AT,
  };
}

function statusPayload() {
  return {
    ...healthPayload(),
    preset: currentConfig().preset,
    listen: currentConfig().listen,
    request: currentConfig().request,
    qoderCompat: currentConfig().qoderCompat,
    configUpdatedAt: configState.loadedAt,
    configError: configState.error,
  };
}

function tailLogs(limit) {
  const max = Math.min(1000, Math.max(1, Number(limit) || 200));
  try {
    const text = fs.readFileSync(LOG_FILE, "utf8");
    const lines = text.trimEnd().split(/\r?\n/);
    return { file: LOG_FILE, lines: lines.slice(-max) };
  } catch (error) {
    return { file: LOG_FILE, lines: [], error: String(error?.message || error) };
  }
}

function stripPrefix(pathname) {
  const prefixes = currentConfig().path.stripPrefixes || [];
  for (const prefix of prefixes) {
    if (pathname === prefix) return "/";
    if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length);
  }
  return pathname;
}

function targetUrl(url) {
  const config = currentConfig();
  return config.upstream.replace(/\/+$/, "") + stripPrefix(url.pathname) + url.search;
}

let seq = 0;
const STARTED_AT = new Date().toISOString();

async function handle(req, res) {
  const started = Date.now();
  const id = ++seq;

  req.on("error", (error) => logLine({ event: "req_socket_error", id, error: String(error?.message || error) }));
  res.on("error", (error) => logLine({ event: "res_socket_error", id, error: String(error?.message || error) }));

  let url;
  try {
    url = new URL(req.url, "http://127.0.0.1");
  } catch {
    url = new URL("http://127.0.0.1/");
  }

  if (url.pathname === "/healthz") {
    sendJson(res, 200, healthPayload());
    return;
  }

  if (url.pathname.startsWith("/admin/")) {
    if (!adminAllowed(req)) {
      sendJson(res, 403, { ok: false, error: "forbidden" });
      return;
    }
    if (url.pathname === "/admin/status" && req.method === "GET") {
      sendJson(res, 200, { ok: true, ...statusPayload() });
      return;
    }
    if (url.pathname === "/admin/config" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        config: currentConfig(),
        configPath: CONFIG_FILE,
        updatedAt: configState.loadedAt,
        configError: configState.error,
      });
      return;
    }
    if (url.pathname === "/admin/config" && req.method === "PUT") {
      try {
        const raw = await readBody(req, 256 * 1024);
        const parsed = JSON.parse(raw.toString("utf8") || "{}");
        const next = normalizeConfig(parsed?.config ?? parsed, currentConfig());
        const listenChanged =
          next.listen.host !== currentConfig().listen.host ||
          next.listen.port !== currentConfig().listen.port;
        saveConfig(next);
        configState = { config: next, error: null, loadedAt: Date.now() };
        logLine({
          event: "config_saved",
          path: CONFIG_FILE,
          listenChanged,
          upstream: next.upstream,
          session_header: next.session.header,
          headers: Object.keys(next.headers),
        });
        sendJson(res, 200, {
          ok: true,
          config: next,
          restartRequired: listenChanged,
          configPath: CONFIG_FILE,
          updatedAt: configState.loadedAt,
        });
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String(error?.message || error) });
      }
      return;
    }
    if (url.pathname === "/admin/logs" && req.method === "GET") {
      sendJson(res, 200, { ok: true, ...tailLogs(url.searchParams.get("tail")) });
      return;
    }
    sendJson(res, 405, { ok: false, error: "method not allowed" });
    return;
  }

  logLine({
    event: "req_start",
    id,
    method: req.method,
    path: url.pathname,
    from: `${req.socket.remoteAddress}:${req.socket.remotePort}`,
    content_type: req.headers["content-type"],
    content_length: req.headers["content-length"],
    accept: String(req.headers["accept"] || "").slice(0, 40),
    ua: String(req.headers["user-agent"] || "").slice(0, 60),
  });

  const abort = new AbortController();
  let clientGone = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      clientGone = true;
      abort.abort();
      logLine({ event: "client_closed", id, ms: Date.now() - started, bytes_written: res.bytesWritten });
    }
  });

  let payload = null;
  let body;
  try {
    const t0 = Date.now();
    body = await readBody(req, currentConfig().request.maxBodyBytes);
    if (body.length && String(req.headers["content-type"] || "").includes("json")) {
      try {
        payload = JSON.parse(body.toString("utf8"));
      } catch (error) {
        logLine({ event: "body_json_error", id, error: String(error?.message || error) });
      }
    }
    logLine({ event: "body_read", id, bytes: body.length, ms: Date.now() - t0 });
  } catch (error) {
    if (/too large/.test(String(error?.message))) {
      if (!res.headersSent) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "RelayError", message: String(error.message) } }));
      }
      logLine({ event: "body_too_large", id, error: String(error?.message || error) });
      return;
    }
    logLine({ event: "body_error", id, ms: Date.now() - started, error: String(error?.message || error) });
    if (clientGone || res.destroyed) return;
    body = Buffer.alloc(0);
  }
  if (!body) body = Buffer.alloc(0);
  if (clientGone) {
    logLine({ event: "aborted_before_upstream", id, ms: Date.now() - started });
    return;
  }

  const session = sessionValue(payload);
  const target = targetUrl(url);
  const headers = applyConfiguredHeaders(forwardHeaders(req));
  if (session && currentConfig().session.header) headers[currentConfig().session.header] = session;

  const idleTimer = setTimeout(() => {
    logLine({ event: "idle_abort", id, idle_ms: currentConfig().request.idleMs });
    abort.abort();
  }, currentConfig().request.idleMs);
  const resetIdle = () => idleTimer.refresh();

  try {
    const upstreamStarted = Date.now();
    const upstreamRes = await fetch(target, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      signal: abort.signal,
    });
    logLine({
      event: "upstream_head",
      id,
      status: upstreamRes.status,
      ttfb_ms: Date.now() - upstreamStarted,
      session,
      model: payload?.model,
      stream: payload?.stream === true,
      bytes_in: body.length,
    });

    if (upstreamRes.status >= 400) {
      let rawText = "";
      try {
        rawText = await upstreamRes.text();
      } catch (error) {
        logLine({
          event: "upstream_error_unreadable",
          id,
          status: upstreamRes.status,
          error: String(error?.message || error),
        });
      }
      const rewritten = rewriteUpstreamError(
        upstreamRes.status,
        rawText,
        upstreamRes.headers.get("content-type"),
      );
      logLine({
        event: "error_rewritten",
        id,
        from_status: upstreamRes.status,
        to_status: rewritten.status,
        kind: rewritten.kind,
        bytes_out: Buffer.byteLength(rewritten.body),
      });

      if (!res.headersSent && !res.destroyed) {
        const errorHeaders = {
          "content-type": rewritten.contentType,
          "content-length": Buffer.byteLength(rewritten.body),
          "cache-control": "no-store",
        };
        if (rewritten.kind !== "quota_exhausted") {
          const retryAfter = upstreamRes.headers.get("retry-after");
          if (retryAfter) errorHeaders["retry-after"] = retryAfter;
          const requestId = upstreamRes.headers.get("x-request-id");
          if (requestId) errorHeaders["x-request-id"] = requestId;
        }
        res.writeHead(rewritten.status, errorHeaders);
        res.flushHeaders?.();
        res.end(rewritten.body);
      }
      logLine({
        event: "done",
        id,
        method: req.method,
        path: url.pathname,
        status: rewritten.status,
        ms: Date.now() - started,
        session,
        model: payload?.model,
        stream: payload?.stream === true,
        bytes_in: body.length,
        bytes_out: Buffer.byteLength(rewritten.body),
        chunks: 1,
        client_gone: clientGone,
        rewritten: rewritten.kind,
      });
      return;
    }

    const outHeaders = {};
    for (const [key, value] of upstreamRes.headers) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP.has(lower)) continue;
      if (lower === "content-encoding" || lower === "content-length") continue;
      outHeaders[key] = value;
    }
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(upstreamRes.status, outHeaders);
      res.flushHeaders?.();
    }

    let chunks = 0;
    let bytesOut = 0;
    if (upstreamRes.body) {
      for await (const chunk of upstreamRes.body) {
        resetIdle();
        if (clientGone || res.destroyed || res.writableEnded) break;
        chunks += 1;
        bytesOut += chunk.length;
        let ok = true;
        try {
          ok = res.write(chunk);
        } catch (error) {
          logLine({ event: "write_failed", id, error: String(error?.message || error) });
          break;
        }
        if (!ok) {
          await new Promise((resolve) => {
            const done = () => resolve();
            res.once("drain", done);
            res.once("close", done);
            res.once("error", done);
          });
        }
      }
    }
    if (!res.writableEnded && !res.destroyed) res.end();

    logLine({
      event: "done",
      id,
      method: req.method,
      path: url.pathname,
      status: upstreamRes.status,
      ms: Date.now() - started,
      session,
      model: payload?.model,
      stream: payload?.stream === true,
      bytes_in: body.length,
      bytes_out: bytesOut,
      chunks,
      client_gone: clientGone,
    });
  } catch (error) {
    const aborted = clientGone || abort.signal.aborted;
    const status = aborted ? 499 : error.name === "TimeoutError" ? 504 : 502;
    if (!res.headersSent && !res.destroyed) {
      try {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "RelayError", message: String(error?.message || error) } }));
      } catch {
        /* 客户端已走 */
      }
    }
    logLine({
      event: "error",
      id,
      method: req.method,
      path: url.pathname,
      status,
      ms: Date.now() - started,
      session,
      error: String(error?.message || error),
      error_name: error?.name,
      client_gone: clientGone,
    });
  } finally {
    clearTimeout(idleTimer);
  }
}

if (!loadConfigState("startup")) {
  process.exit(1);
}

const initial = currentConfig();
fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
try {
  fs.writeFileSync(PID_FILE, String(process.pid));
} catch {
  /* 忽略 */
}

const servers = [];
const s = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    logLine({ event: "handler_crash", error: String(error?.stack || error) });
    try {
      res.destroy();
    } catch {
      /* 忽略 */
    }
  });
});
s.keepAliveTimeout = 120000;
s.headersTimeout = 125000;
s.requestTimeout = 0;
s.on("clientError", (error, socket) => {
  logLine({ event: "client_error", error: String(error?.message || error) });
  try {
    socket.destroy();
  } catch {
    /* 忽略 */
  }
});
s.on("error", (error) => {
  logLine({ event: "listen_error", host: initial.listen.host, error: String(error?.message || error) });
});
s.listen(initial.listen.port, initial.listen.host, () => {
  const line = `[${new Date().toISOString()}] relay listening http://${initial.listen.host}:${initial.listen.port} -> ${initial.upstream}`;
  console.log(line);
  logLine({
    event: "listen",
    host: initial.listen.host,
    port: initial.listen.port,
    upstream: initial.upstream,
    pid: process.pid,
    config: CONFIG_FILE,
  });
});
servers.push(s);

// 配置文件被外部修改时热加载；listen 变化需要重启，其他字段立即生效。
try {
  fs.watchFile(CONFIG_FILE, { interval: 2000 }, (current, previous) => {
    if (current.mtimeMs === previous.mtimeMs && current.size === previous.size) return;
    const before = currentConfig();
    if (!loadConfigState("file_changed")) return;
    const after = currentConfig();
    if (before.listen.host !== after.listen.host || before.listen.port !== after.listen.port) {
      logLine({
        event: "restart_required",
        reason: "listen_changed",
        from: before.listen,
        to: after.listen,
      });
    }
  });
} catch {
  /* 热加载失败不影响主流程 */
}

process.on("uncaughtException", (error) => logLine({ event: "uncaught", error: String(error?.stack || error) }));
process.on("unhandledRejection", (error) => logLine({ event: "unhandled_rejection", error: String(error?.stack || error) }));

function shutdown(signal) {
  logLine({ event: "shutdown", signal });
  try {
    fs.rmSync(PID_FILE, { force: true });
  } catch {
    /* 忽略 */
  }
  for (const server of servers) server.close();
  setTimeout(() => process.exit(0), 200);
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => shutdown(signal));
}
