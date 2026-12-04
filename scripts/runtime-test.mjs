import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "qoder-relay-runtime-"));
const CONFIG = path.join(TMP, "config.json");
const DATA = path.join(TMP, "data");
const LOG = path.join(DATA, "relay.log");
const RELAY_PORT = 18787;
const UPSTREAM_PORT = 18788;

fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(
  CONFIG,
  JSON.stringify(
    {
      version: 1,
      preset: "custom",
      listen: { host: "127.0.0.1", port: RELAY_PORT },
      upstream: `http://127.0.0.1:${UPSTREAM_PORT}`,
      session: { header: "x-test-session", mode: "fixed", prefix: "test", fixed: "fixed-session" },
      headers: { "x-custom": "yes" },
      request: { timeoutMs: 30000, idleMs: 15000, maxBodyBytes: 1048576 },
      path: { stripPrefixes: ["/zen/go"] },
      qoderCompat: { rewriteQuotaErrors: false },
    },
    null,
    2,
  ),
);

const seen = [];
const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const payload = {
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    };
    seen.push(payload);
    const text = JSON.stringify(payload);
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  });
});

await new Promise((resolve) => upstream.listen(UPSTREAM_PORT, "127.0.0.1", resolve));

const relay = spawn(process.execPath, [path.join(ROOT, "runtime", "relay.mjs")], {
  cwd: ROOT,
  env: {
    ...process.env,
    QODER_RELAY_CONFIG: CONFIG,
    QODER_RELAY_DATA_DIR: DATA,
    QODER_RELAY_LOG: LOG,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
relay.stdout.on("data", (chunk) => process.stdout.write(`[relay] ${chunk}`));
relay.stderr.on("data", (chunk) => process.stderr.write(`[relay] ${chunk}`));

async function waitHealth() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${RELAY_PORT}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return res.json();
    } catch {
      /* 继续等 */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("relay health timeout");
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  const health = await waitHealth();
  assert(health.ok === true, "healthz 不 ok");
  assert(health.upstream === `http://127.0.0.1:${UPSTREAM_PORT}`, "healthz upstream 不对");
  console.log("healthz:", health.upstream, health.port);

  const first = await fetch(`http://127.0.0.1:${RELAY_PORT}/v1/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }] }),
  });
  const firstData = await first.json();
  assert(firstData.url === "/v1/chat", `路径未透传：${firstData.url}`);
  assert(firstData.headers["x-test-session"] === "fixed-session", "固定会话头未注入");
  assert(firstData.headers["x-custom"] === "yes", "自定义请求头未注入");
  console.log("request 1: path", firstData.url, "session", firstData.headers["x-test-session"]);

  const stripped = await fetch(`http://127.0.0.1:${RELAY_PORT}/zen/go/v1/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const strippedData = await stripped.json();
  assert(strippedData.url === "/v1/chat", `路径剥离失败：${strippedData.url}`);
  console.log("request 2: stripped path", strippedData.url);

  const admin = await fetch(`http://127.0.0.1:${RELAY_PORT}/admin/config`, {
    headers: { "x-relay-admin": "1" },
  });
  const adminData = await admin.json();
  assert(adminData.ok === true, "admin/config 读取失败");
  assert(adminData.config.session.fixed === "fixed-session", "admin/config 内容不对");
  console.log("admin/config: ok");

  const updated = await fetch(`http://127.0.0.1:${RELAY_PORT}/admin/config`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-relay-admin": "1" },
    body: JSON.stringify({ config: { ...adminData.config, headers: { "x-custom": "changed" } } }),
  });
  const updatedData = await updated.json();
  assert(updatedData.ok === true, "admin/config 保存失败");
  const after = await fetch(`http://127.0.0.1:${RELAY_PORT}/v1/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  const afterData = await after.json();
  assert(afterData.headers["x-custom"] === "changed", "配置热加载未生效");
  console.log("admin/config: hot reload ok");

  assert(seen.length === 3, `上游收到请求数不对：${seen.length}`);
  console.log("runtime test passed");
} finally {
  relay.kill();
  upstream.close();
  await new Promise((resolve) => setTimeout(resolve, 300));
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* 忽略 */
  }
}
