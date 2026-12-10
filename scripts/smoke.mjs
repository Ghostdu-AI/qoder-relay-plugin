import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SERVER = path.join(ROOT, "server", "index.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "qoder-relay-smoke-"));

const env = {
  ...process.env,
  QODER_RELAY_DATA_DIR: path.join(TMP, "data"),
  QODER_RELAY_CONFIG_DIR: path.join(TMP, "config"),
  QODER_RELAY_CONFIG: path.join(TMP, "config", "config.json"),
  QODER_RELAY_LOG: path.join(TMP, "data", "relay.log"),
};

const child = spawn(process.execPath, [SERVER], {
  cwd: ROOT,
  env,
  stdio: ["pipe", "pipe", "pipe"],
});

const pending = new Map();
let nextId = 1;
const rl = readline.createInterface({ input: child.stdout });
rl.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    console.error("非 JSON 输出:", line.slice(0, 200));
    return;
  }
  if (message.id !== undefined && pending.has(message.id)) {
    const entry = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  }
});
child.stderr.on("data", (chunk) => process.stderr.write(`[server] ${chunk}`));

function request(method, params = {}, timeout = 45000) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} 超时`));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

function notify(method, params = {}) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}

function fail(message) {
  console.error("冒烟失败:", message);
  child.kill();
  process.exit(1);
}

try {
  const init = await request("initialize", {
    protocolVersion: "2026-01-26",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0.0.1" },
  });
  notify("notifications/initialized");
  console.log("initialize:", init.serverInfo.name, init.protocolVersion);

  const tools = await request("tools/list");
  const names = tools.tools.map((tool) => tool.name);
  console.log("tools:", names.join(", "));
  for (const required of [
    "open_relay_console",
    "relay_status",
    "relay_config_get",
    "relay_config_set",
    "relay_deploy",
    "relay_stop",
    "relay_uninstall",
  ]) {
    if (!names.includes(required)) fail(`缺少工具 ${required}`);
  }
  const consoleTool = tools.tools.find((tool) => tool.name === "open_relay_console");
  if (!consoleTool?._meta?.ui?.resourceUri) fail("open_relay_console 缺少 ui.resourceUri");
  if (!consoleTool?.icons?.some((icon) => icon.src?.startsWith("data:image/png;base64,"))) {
    fail("open_relay_console 缺少侧栏图标");
  }
  if (!consoleTool?._meta?.["qoder/ui"]?.entrypoints?.some((entry) => entry.type === "global")) {
    fail("open_relay_console 缺少 global 入口");
  }
  const settingsTool = tools.tools.find((tool) => tool.name === "relay_settings");
  if (!settingsTool?._meta?.["qoder/ui"]?.entrypoints?.some((entry) => entry.type === "settings")) {
    fail("relay_settings 缺少 settings 入口");
  }

  const resources = await request("resources/list");
  const uiResource = resources.resources?.find((resource) => resource.uri.startsWith("ui://"));
  if (!uiResource) fail("resources/list 没有 ui:// 资源");
  const resource = await request("resources/read", { uri: uiResource.uri });
  const html = resource.contents?.[0]?.text || "";
  if (!html.includes("中继控制台")) fail("UI HTML 内容异常");
  if (!html.includes("relay_config_get")) fail("UI 没有调用配置工具");
  if (!html.includes('id="stop"')) fail("UI 缺少停止按钮");
  if (!html.includes("relay_stop")) fail("UI 没有调用停止工具");
  console.log("resources/read:", resource.contents[0].mimeType, html.length, "chars");

  const configResult = await request("tools/call", { name: "relay_config_get", arguments: {} });
  const configData = configResult.structuredContent;
  if (!configData?.config) fail("relay_config_get 未返回 config");
  if (!configData.presets?.["opencode-go"]) fail("relay_config_get 未返回预设");
  console.log("config:", configData.config.upstream, configData.config.listen.port, Object.keys(configData.config.headers).length, "headers");

  const saved = await request("tools/call", {
    name: "relay_config_set",
    arguments: {
      config: {
        ...configData.config,
        listen: { host: "127.0.0.1", port: 18787 },
        headers: { "x-test-header": "smoke" },
      },
    },
  });
  if (!saved.structuredContent?.ok) fail("relay_config_set 未成功");
  const written = JSON.parse(fs.readFileSync(env.QODER_RELAY_CONFIG, "utf8"));
  if (written.listen.port !== 18787) fail("配置未写入端口");
  if (written.headers["x-test-header"] !== "smoke") fail("配置未写入请求头");
  console.log("config_set: ok, restartRequired =", saved.structuredContent.restartRequired);

  const status = await request("tools/call", { name: "relay_status", arguments: {} }, 60000);
  if (!status.structuredContent || typeof status.structuredContent.running !== "boolean") {
    fail("relay_status 未返回运行状态");
  }
  console.log("status:", status.structuredContent.running ? "running" : "stopped", status.structuredContent.deployed ? "deployed" : "not-deployed");

  const logs = await request("tools/call", { name: "relay_logs", arguments: { tail: 5 } });
  if (!logs.structuredContent || !Array.isArray(logs.structuredContent.lines)) fail("relay_logs 未返回 lines");
  console.log("logs:", logs.structuredContent.lines.length, "lines");

  console.log("冒烟通过");
  child.kill();
  process.exit(0);
} catch (error) {
  fail(error.message);
}
