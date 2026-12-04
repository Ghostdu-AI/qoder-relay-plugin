/**
 * 部署与修复：把插件包里的 runtime 复制到稳定目录，生成启动器，
 * 注册计划任务（失败回退 Startup），启动并做健康检查。
 *
 * 这里只使用 Windows 自带的 PowerShell / taskkill / wscript，不依赖第三方包。
 */

import { execFileSync } from "node:child_process";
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
      return { health: last, mismatch: Boolean(last.configPath && expectedConfig && last.configPath !== expectedConfig) };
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

function copyStartupLauncher() {
  if (!IS_WINDOWS) return false;
  const script = `
$Startup = ${psString(path.dirname(STARTUP_LNK))}
$Lnk = ${psString(STARTUP_LNK)}
$OldVbs = ${psString(STARTUP_VBS)}
New-Item -ItemType Directory -Force -Path $Startup | Out-Null
if (Test-Path $OldVbs) { Remove-Item $OldVbs -Force -ErrorAction SilentlyContinue }
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($Lnk)
$sc.TargetPath = "$env:WINDIR\\System32\\wscript.exe"
$sc.Arguments = '"' + ${psString(LAUNCHER)} + '"'
$sc.WorkingDirectory = ${psString(RUNTIME_DIR)}
$sc.WindowStyle = 7
$sc.Description = 'Qoder relay plugin runtime'
$sc.Save()
Write-Output 'STARTUP_OK'
`;
  const result = execFileSafe(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { timeout: 30000 },
  );
  return result.ok;
}

function renderTaskScript() {
  const launcher = LAUNCHER;
  return `
$TaskName = ${psString(TASK_NAME)}
$Launcher = ${psString(launcher)}
$WorkDir = ${psString(RUNTIME_DIR)}
$Argument = '"' + $Launcher + '"'
$Action = New-ScheduledTaskAction -Execute "$env:WINDIR\\System32\\wscript.exe" -Argument $Argument -WorkingDirectory $WorkDir
$Now = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss')
$UserId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$Logon = New-ScheduledTaskTrigger -AtLogOn -User $UserId
$Repeat = New-ScheduledTaskTrigger -Once -At $Now -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 0
$Principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger @($Logon, $Repeat) -Settings $Settings -Principal $Principal -Description ${psString(`Qoder relay plugin runtime ${VERSION}`)} -Force | Out-Null
$T = Get-ScheduledTask -TaskName $TaskName
$T.Settings.ExecutionTimeLimit = 'PT0S'
$T.Settings.AllowHardTerminate = $false
$T.Settings.DisallowStartIfOnBatteries = $false
$T.Settings.StopIfGoingOnBatteries = $false
Set-ScheduledTask -TaskName $TaskName -Settings $T.Settings | Out-Null
Write-Output 'TASK_OK'
`;
}

async function registerTask() {
  return runPowerShell(renderTaskScript(), 120000);
}

async function taskInfo() {
  if (!IS_WINDOWS) return { registered: false, platform: process.platform };
  const script = `
$TaskName = ${psString(TASK_NAME)}
$t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $t) { Write-Output 'null'; exit 0 }
$i = Get-ScheduledTaskInfo -TaskName $TaskName
@{ state = [string]$t.State; lastResult = $i.LastTaskResult; lastRun = [string]$i.LastRunTime } | ConvertTo-Json -Compress
`;
  const result = await runPowerShell(script, 30000);
  if (!result.ok) return { registered: false, error: result.error || result.stderr };
  const text = result.stdout.replace(/^\uFEFF/, "").trim();
  if (!text || text === "null") return { registered: false };
  try {
    return { registered: true, ...JSON.parse(text) };
  } catch {
    return { registered: false, raw: text };
  }
}

async function scheduledTaskExists(name) {
  if (!IS_WINDOWS) return false;
  const script = `
$t = Get-ScheduledTask -TaskName ${psString(name)} -ErrorAction SilentlyContinue
if ($t) { Write-Output 'YES' } else { Write-Output 'NO' }
`;
  const result = await runPowerShell(script, 15000);
  return result.ok && result.stdout.includes("YES");
}

async function startTask() {
  return runPowerShell(
    `Start-ScheduledTask -TaskName ${psString(TASK_NAME)} -ErrorAction Stop; Write-Output 'STARTED'`,
    30000,
  );
}

async function stopTask() {
  return runPowerShell(
    `Stop-ScheduledTask -TaskName ${psString(TASK_NAME)} -ErrorAction SilentlyContinue; Write-Output 'STOPPED'`,
    30000,
  );
}

async function unregisterTask() {
  return runPowerShell(
    `Unregister-ScheduledTask -TaskName ${psString(TASK_NAME)} -Confirm:$false -ErrorAction SilentlyContinue; Write-Output 'REMOVED'`,
    30000,
  );
}

function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return execFileSafe("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 15000 }).ok;
}

function readPidFile(file) {
  try {
    const pid = parseInt(fs.readFileSync(file, "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function startLauncherViaWmi() {
  const commandLine = `"${path.join(process.env.WINDIR || "C:\\Windows", "System32", "wscript.exe")}" "${LAUNCHER}"`;
  const script = `
$cmd = ${psString(commandLine)}
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
if ($result.ReturnValue -eq 0) { Write-Output 'WMI_STARTED' } else { throw "Win32_Process.Create failed: $($result.ReturnValue)" }
`;
  return runPowerShell(script, 30000);
}

async function stopRuntime(port, expectedConfig = null) {
  const steps = [];
  const task = await stopTask();
  steps.push(`停止计划任务：${task.ok ? "ok" : task.error || "失败"}`);

  const beforeProbe = await probeHealth(port);
  if (
    beforeProbe?.ok &&
    expectedConfig &&
    beforeProbe.configPath !== expectedConfig
  ) {
    steps.push(
      `跳过结束进程：端口 ${port} 上的中继属于 ${beforeProbe.configPath || "另一个安装"}，不是本插件实例`,
    );
    return steps;
  }

  const supervisorPid = readPidFile(SUPERVISOR_PID_FILE);
  if (supervisorPid) {
    steps.push(`结束 supervisor ${supervisorPid}：${killTree(supervisorPid) ? "ok" : "未找到或失败"}`);
  }

  const before = await probeHealth(port);
  if (before?.pid && before.pid !== process.pid) {
    steps.push(`结束 relay ${before.pid}：${killTree(before.pid) ? "ok" : "未找到或失败"}`);
  }

  await wait(700);
  const after = await probeHealth(port);
  if (after?.ok && after.pid && after.pid !== process.pid) {
    steps.push(`二次结束 relay ${after.pid}：${killTree(after.pid) ? "ok" : "未找到或失败"}`);
  }
  return steps;
}

function ensureConfig() {
  const config = loadConfig();
  if (!fs.existsSync(CONFIG_FILE)) saveConfig(config);
  return config;
}

function qoderSettingsCandidates() {
  const home = os.homedir();
  const candidates = [];
  if (process.env.QODER_CONFIG_DIR) candidates.push(path.join(process.env.QODER_CONFIG_DIR, "settings.json"));
  candidates.push(path.join(home, ".qoder-cn", "settings.json"));
  candidates.push(path.join(home, ".qoder", "settings.json"));
  return [...new Set(candidates)];
}

export async function readQoderProviders() {
  let config;
  try {
    config = loadConfig();
  } catch {
    config = { listen: { port: 8787 } };
  }
  const expectedBaseUrl = `http://127.0.0.1:${config.listen.port}/v1`;
  for (const file of qoderSettingsCandidates()) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      const providers = Object.entries(parsed.providers || {}).map(([id, value]) => ({
        id,
        displayName: value?.displayName || id,
        baseUrl: value?.baseUrl || "",
        type: value?.type || "",
        model: value?.model || "",
        protocol: value?.protocol || "",
      }));
      return { ok: true, settingsFile: file, providers, expectedBaseUrl };
    } catch (error) {
      return { ok: false, settingsFile: file, providers: [], expectedBaseUrl, error: String(error?.message || error) };
    }
  }
  return { ok: false, providers: [], expectedBaseUrl, error: "没有找到 Qoder settings.json" };
}

export async function statusSummary() {
  let config;
  let configError = null;
  try {
    config = loadConfig();
  } catch (error) {
    config = null;
    configError = String(error?.message || error);
  }
  const port = config?.listen?.port || 8787;
  const health = await probeHealth(port);
  const [task, node] = await Promise.all([taskInfo(), Promise.resolve(detectNode())]);
  const deployed = fs.existsSync(path.join(RUNTIME_DIR, "relay.mjs"));
  return {
    ok: true,
    running: Boolean(health?.ok),
    deployed,
    health,
    task,
    node,
    configError,
    paths: configPaths(),
  };
}

export async function deploy(options = {}) {
  const restart = options.restart !== false;
  if (!IS_WINDOWS) return { ok: false, error: "当前只支持 Windows" };

  const steps = [];
  const warnings = [];
  let config;
  try {
    config = ensureConfig();
    steps.push(`配置就绪：${CONFIG_FILE}`);
  } catch (error) {
    return { ok: false, error: `配置无效：${error.message}`, steps, warnings };
  }

  try {
    copyRuntime();
    steps.push(`运行时已复制到：${RUNTIME_DIR}`);
  } catch (error) {
    return { ok: false, error: `复制运行时失败：${error.message}`, steps, warnings };
  }

  const node = detectNode();
  if (!node) {
    return {
      ok: false,
      error: "没有找到可用的 Node 运行时。请安装 Node.js 18+，或确认 Qoder 安装目录可访问。",
      steps,
      warnings,
      paths: configPaths(),
    };
  }
  steps.push(`Node 运行时：${node.command}${node.electron ? "（Electron run-as-node）" : ""} v${node.version}`);

  try {
    writeLauncher(node);
    steps.push(`启动器已生成：${LAUNCHER}`);
  } catch (error) {
    return { ok: false, error: `生成启动器失败：${error.message}`, steps, warnings };
  }

  const existing = await probeHealth(config.listen.port);
  if (existing?.ok && existing.configPath !== CONFIG_FILE) {
    return {
      ok: false,
      error:
        `端口 ${config.listen.port} 已被另一个中继占用（配置：${existing.configPath || "未知"}）。` +
        "请先停止旧任务（例如 opencode-go-relay），或在控制台里换一个端口后重试。",
      steps,
      warnings,
      health: existing,
      paths: configPaths(),
    };
  }
  if (await scheduledTaskExists("opencode-go-relay")) {
    warnings.push(
      "检测到旧任务 opencode-go-relay；如果它仍在运行，请先停止或卸载，否则会和新中继抢同一个端口。",
    );
  }

  if (restart) {
    const stopped = await stopRuntime(config.listen.port, CONFIG_FILE);
    steps.push(...stopped);
  }

  const registered = await registerTask();
  let started = false;
  if (registered.ok) {
    steps.push("计划任务已注册");
    const start = await startTask();
    if (start.ok) {
      started = true;
      steps.push("计划任务已启动");
    } else {
      warnings.push(`计划任务启动失败：${start.error || start.stderr}`);
    }
  } else {
    warnings.push(`计划任务注册失败，已回退到 Startup：${registered.error || registered.stderr}`);
  }

  const startupCopied = copyStartupLauncher();
  if (startupCopied) steps.push(`登录启动项已写入：${STARTUP_LNK}`);
  else warnings.push("登录启动项写入失败");

  if (!started) {
    const wmi = await startLauncherViaWmi();
    if (wmi.ok) {
      started = true;
      steps.push("已通过 WMI 启动中继");
    } else {
      warnings.push(`WMI 启动失败：${wmi.error || wmi.stderr}`);
    }
  }

  const waited = await waitForHealth(config.listen.port, CONFIG_FILE, 20000);
  if (!waited.health?.ok) {
    warnings.push("健康检查未通过，请查看日志。");
  } else if (waited.mismatch) {
    warnings.push(
      `端口 ${config.listen.port} 上的中继不是本次部署的实例（配置：${waited.health.configPath}）。`,
    );
  } else {
    steps.push(`健康检查通过：${waited.health.upstream}，PID ${waited.health.pid}`);
  }

  return {
    ok: Boolean(waited.health?.ok && !waited.mismatch),
    steps,
    warnings,
    node,
    health: waited.health,
    paths: configPaths(),
    task: await taskInfo(),
  };
}

export async function uninstall(options = {}) {
  if (!IS_WINDOWS) return { ok: false, error: "当前只支持 Windows" };
  let config;
  try {
    config = loadConfig();
  } catch {
    config = { listen: { port: 8787 } };
  }

  const steps = await stopRuntime(config.listen.port, CONFIG_FILE);
  const removed = await unregisterTask();
  steps.push(`移除计划任务：${removed.ok ? "ok" : removed.error || "失败"}`);

  try {
    fs.rmSync(STARTUP_LNK, { force: true });
    fs.rmSync(STARTUP_VBS, { force: true });
    steps.push("已移除登录启动项");
  } catch (error) {
    steps.push(`移除登录启动项失败：${error.message}`);
  }

  if (options.purge === true) {
    for (const dir of [RUNTIME_DIR, LOG_DIR, path.dirname(CONFIG_FILE)]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        steps.push(`已删除：${dir}`);
      } catch (error) {
        steps.push(`删除失败 ${dir}：${error.message}`);
      }
    }
  }

  return { ok: true, steps, paths: configPaths() };
}

export function readLogs(tail = 200) {
  const max = Math.min(1000, Math.max(1, Number(tail) || 200));
  try {
    const text = fs.readFileSync(LOG_FILE, "utf8");
    const lines = text.trimEnd().split(/\r?\n/);
    return { ok: true, file: LOG_FILE, lines: lines.slice(-max) };
  } catch (error) {
    return { ok: false, file: LOG_FILE, lines: [], error: String(error?.message || error) };
  }
}

export { LAUNCHER };

/** 供冒烟/排障使用：只生成启动器与任务脚本内容，不执行任何系统变更。 */
export function dryRun() {
  return {
    launcher: renderLauncher(),
    taskScript: renderTaskScript(),
    node: detectNode(),
    paths: configPaths(),
  };
}
