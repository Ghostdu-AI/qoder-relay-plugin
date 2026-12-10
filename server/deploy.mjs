/**
 * 部署与修复：把插件包里的 runtime 复制到稳定目录，生成启动器，
 * 注册计划任务（失败回退 Startup），启动并做健康检查。
 *
 * 这里只使用 Windows 自带的 PowerShell / taskkill / wscript，不依赖第三方包。
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONFIG_FILE,
  DATA_DIR,
  LOG_DIR,
  LOG_FILE,
  RUNTIME_DIR,
  STARTUP_LNK,
  STARTUP_VBS,
  SUPERVISOR_PID_FILE,
  TASK_NAME,
  VERSION,
  configPaths,
  loadConfig,
  saveConfig,
} from "../runtime/config.mjs";

const IS_WINDOWS = process.platform === "win32";
const LAUNCHER = path.join(RUNTIME_DIR, "launch.vbs");
const NODE_RUNTIME_FILE = path.join(RUNTIME_DIR, "node-runtime.txt");
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEGACY_TASK_NAME = process.env.QODER_RELAY_LEGACY_TASK || "opencode-go-relay";
const RELAY_INSTANCE = "qoder-relay-plugin";

function execFileSafe(file, args, options = {}) {
  try {
    const stdout = execFileSync(file, args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: options.timeout || 60000,
      stdio: options.stdio || ["ignore", "pipe", "pipe"],
      env: options.env || process.env,
    });
    return { ok: true, stdout: String(stdout || ""), stderr: "" };
  } catch (error) {
    return {
      ok: false,
      stdout: String(error?.stdout || ""),
      stderr: String(error?.stderr || ""),
      error: String(error?.message || error),
    };
  }
}

function psString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function shortError(value, max = 400) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function runPowerShell(script, timeout = 120000) {
  if (!IS_WINDOWS) return Promise.resolve({ ok: false, error: "仅支持 Windows" });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const file = path.join(DATA_DIR, `.deploy-${process.pid}-${Date.now()}.ps1`);
  const body = [
    "$ErrorActionPreference = 'Stop'",
    "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}",
    script,
  ].join("\r\n");
  // PowerShell 5 只有带 BOM 的 UTF-8 才能正确处理中文路径。
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, "utf8")]));
  try {
    const result = execFileSafe(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file],
      { timeout },
    );
    return Promise.resolve(result);
  } finally {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* 忽略 */
    }
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probeHealth(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/healthz", method: "GET", timeout: timeoutMs },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve({ ok: res.statusCode === 200, raw: body.slice(0, 200) });
          }
        });
      },
    );
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

async function waitForHealth(port, expectedConfig, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await probeHealth(port);
    if (last?.ok) {
      return {
        health: last,
        mismatch: Boolean(expectedConfig && (!last.configPath || last.configPath !== expectedConfig)),
      };
    }
    await wait(500);
  }
  return { health: last, mismatch: false, timedOut: true };
}

function nodeVersion(command, electron) {
  const env = { ...process.env };
  if (electron) env.ELECTRON_RUN_AS_NODE = "1";
  const result = execFileSafe(command, ["--version"], { timeout: 8000, env });
  if (!result.ok) return null;
  const match = result.stdout.match(/v?(\d+\.\d+\.\d+)/);
  return match ? match[1] : null;
}

function nodeMajor(version) {
  const major = parseInt(String(version || "").split(".")[0], 10);
  return Number.isInteger(major) ? major : 0;
}

function candidateNode(command, electron, source) {
  if (!command) return null;
  const absolute = path.isAbsolute(command) ? command : command;
  if (path.isAbsolute(absolute)) {
    try {
      if (!fs.statSync(absolute).isFile()) return null;
    } catch {
      return null;
    }
  }
  const version = nodeVersion(absolute, electron);
  if (!version && !electron) return null;
  if (!electron && nodeMajor(version) < 18) return null;
  return { command: absolute, electron, version: version || "unknown", source };
}

export function detectNode() {
  const candidates = [];

  // 1. 系统 Node 最稳定，不随 Qoder 升级搬家。
  if (IS_WINDOWS) {
    const where = execFileSafe("where.exe", ["node"], { timeout: 5000 });
    if (where.ok) {
      for (const line of where.stdout.split(/\r?\n/)) {
        const value = line.trim();
        if (value) candidates.push(candidateNode(value, false, "where.exe"));
      }
    }
  }

  // 2. 当前 MCP Server 的运行时（可能是 node.exe，也可能是 Qoder 的 Electron）。
  const execBase = path.basename(process.execPath || "").toLowerCase();
  if (execBase === "node.exe" || execBase === "node") {
    candidates.push(candidateNode(process.execPath, false, "mcp-runtime"));
  }

  // 3. Qoder 自带运行时：用 Electron 的 run-as-node 能力。
  const qoderPaths = [];
  const localPrograms = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "Programs", "Qoder CN")
    : null;
  if (localPrograms) {
    qoderPaths.push(path.join(localPrograms, "Qoder CN.exe"));
    const versionsDir = path.join(localPrograms, ".qoder-versions");
    try {
      const versions = fs
        .readdirSync(versionsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const version of versions) qoderPaths.push(path.join(versionsDir, version, "Qoder CN.exe"));
    } catch {
      /* 忽略 */
    }
  }
  if (process.env.QODER_NODE_RUNTIME) qoderPaths.push(process.env.QODER_NODE_RUNTIME);
  if (/qoder/i.test(execBase)) qoderPaths.push(process.execPath);
  qoderPaths.push("C:\\Program Files\\Qoder CN\\Qoder CN.exe");

  for (const candidate of qoderPaths) {
    if (!candidate) continue;
    const found = candidateNode(candidate, true, "qoder-runtime");
    if (found) candidates.push(found);
  }

  // 最后兜底：当前 MCP Server 本身就跑在某个 JS 运行时里。
  // 即使它的文件名不是 node.exe / Qoder CN.exe，也尝试用 run-as-node 启动。
  const found = candidates.find(Boolean);
  if (!found && process.execPath) {
    const fallback = candidateNode(process.execPath, true, "mcp-runtime-fallback");
    if (fallback) candidates.push(fallback);
  }

  return candidates.find(Boolean) || null;
}

function copyRuntime() {
  const root = path.resolve(HERE, "..");
  const runtimeSource = path.join(root, "runtime");
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  fs.cpSync(runtimeSource, RUNTIME_DIR, {
    recursive: true,
    force: true,
  });
  return RUNTIME_DIR;
}

function renderLauncher() {
  return [
    "Option Explicit",
    "Dim sh, fso, here, f, nodeCmd, nodeElectron, env",
    'Set sh = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    "here = fso.GetParentFolderName(WScript.ScriptFullName)",
    "sh.CurrentDirectory = here",
    'If Not fso.FileExists(here & "\\supervise.mjs") Then WScript.Quit 1',
    'If Not fso.FileExists(here & "\\node-runtime.txt") Then WScript.Quit 1',
    'Set f = fso.OpenTextFile(here & "\\node-runtime.txt", 1, False, -1)',
    "nodeCmd = f.ReadLine",
    "nodeElectron = f.ReadLine",
    "f.Close",
    'If nodeElectron = "1" Then',
    '  Set env = sh.Environment("PROCESS")',
    '  env("ELECTRON_RUN_AS_NODE") = "1"',
    "End If",
    'sh.Run """" & nodeCmd & """ """ & here & "\\supervise.mjs""", 0, False',
  ].join("\r\n") + "\r\n";
}

function writeLauncher(node) {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  // 路径不写进 VBS：VBS 用自身所在目录 + UTF-16 的 node-runtime.txt，
  // 这样中文用户名、带空格路径都不会被 ANSI 编码破坏。
  fs.writeFileSync(
    NODE_RUNTIME_FILE,
    Buffer.from(`\uFEFF${node.command}\r\n${node.electron ? "1" : "0"}\r\n`, "utf16le"),
  );
  fs.writeFileSync(LAUNCHER, renderLauncher(), "ascii");
  return LAUNCHER;
}
