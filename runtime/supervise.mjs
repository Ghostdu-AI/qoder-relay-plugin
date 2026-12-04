#!/usr/bin/env node
/**
 * 中继守护进程：启动 relay.mjs，退出就按指数退避重启（最长 30 秒）。
 *
 * 这个进程由计划任务或 Startup 启动，不依赖 Qoder 是否在前台。
 * 单实例判断用 pidfile + 进程镜像名，避免 pid 被系统复用后无限自旋。
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { LOG_FILE, SUPERVISOR_PID_FILE } from "./config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RELAY = path.join(HERE, "relay.mjs");

fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });

function log(obj) {
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + "\n");
  } catch {
    /* 忽略 */
  }
}

function pidImageName(pid) {
  try {
    const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const match = out.match(/^"([^"]+)"/m);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function otherSupervisorAlive() {
  let pid;
  try {
    pid = parseInt(fs.readFileSync(SUPERVISOR_PID_FILE, "utf8").trim(), 10);
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;

  let alive;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (error) {
    alive = error.code === "EPERM";
  }
  if (!alive) return false;

  const image = pidImageName(pid);
  if (image && !/^(node\.exe|Qoder CN\.exe)$/i.test(image)) {
    log({ event: "supervisor_stale_pidfile", pid, image });
    return false;
  }
  return true;
}

if (otherSupervisorAlive()) {
  log({ event: "supervisor_already_running", pid: process.pid });
  process.exit(0);
}

try {
  fs.writeFileSync(SUPERVISOR_PID_FILE, String(process.pid));
} catch {
  /* 忽略 */
}

let child = null;
let backoff = 1000;
let stopping = false;
let startedAt = 0;

function start() {
  startedAt = Date.now();
  child = spawn(process.execPath, [RELAY], {
    cwd: HERE,
    stdio: "ignore",
    windowsHide: true,
    env: process.env,
  });
  log({ event: "supervisor_spawn", pid: child.pid, exec: process.execPath });

  child.on("exit", (code, signal) => {
    const livedMs = Date.now() - startedAt;
    log({ event: "supervisor_child_exit", pid: child.pid, code, signal, lived_ms: livedMs, restart_in_ms: backoff });
    if (stopping) process.exit(0);
    setTimeout(start, backoff);
    backoff = Math.min(backoff * 2, 30000);
  });
}

function stopAll() {
  stopping = true;
  log({ event: "supervisor_stop" });
  try {
    child?.kill();
  } catch {
    /* 忽略 */
  }
  try {
    fs.rmSync(SUPERVISOR_PID_FILE, { force: true });
  } catch {
    /* 忽略 */
  }
  setTimeout(() => process.exit(0), 500);
}

process.on("SIGINT", stopAll);
process.on("SIGTERM", stopAll);
process.on("uncaughtException", (error) => log({ event: "supervisor_uncaught", error: String(error?.stack || error) }));

// 子进程稳定跑满 60 秒就把退避重置回 1 秒
setInterval(() => {
  if (child && !child.killed && child.exitCode === null) backoff = 1000;
}, 60000).unref?.();

log({ event: "supervisor_start", relay: RELAY, exec: process.execPath });
start();
