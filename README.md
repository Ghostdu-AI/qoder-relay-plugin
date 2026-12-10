# 中继控制台（qoder-relay-plugin）

一个装在 Qoder 里的通用 OpenAI 兼容 API 中继插件。它解决的是「客户端不会发某个自定义请求头」这类问题，但不绑定 OpenCode：上游地址、会话头、附加请求头、路径剥离规则、错误兼容都可以配置。

插件本身不承担中继运行时。它负责：

- 首次打开时自动部署，也可一键部署 / 修复中继；
- 启停、状态与日志；
- 编辑上游、会话头、请求头；
- 只读检查 Qoder 当前 provider 的 Base URL。

中继本体被复制到 `%LOCALAPPDATA%\qoder-relay-plugin\runtime`，由计划任务或登录启动项拉起。这样插件升级、页面关闭、Qoder 重载都不会带走中继。

## 为什么这样拆分

如果把中继塞进插件的 MCP Server 进程：

- MCP Server 可能是按连接拉起的多进程，8787 只能有一个监听者；
- 页面关闭、会话结束、插件重载都可能触发进程退出；
- 插件缓存目录是版本化的，升级/更新会换目录。

把运行时复制到稳定目录、交给计划任务，才能同时满足「Qoder 一开就可用」和「重装后一键恢复」。

## 目录

```text
qoder-relay-plugin/
├── .qoder-plugin/plugin.json   # 插件清单
├── .mcp.json                   # MCP Server 启动配置
├── server/
│   ├── index.mjs               # MCP 协议、工具、UI 资源
│   └── deploy.mjs              # 部署/修复/卸载/日志/Qoder provider 只读
├── runtime/
│   ├── relay.mjs               # 通用中继本体
│   ├── supervise.mjs           # 守护进程
│   └── config.mjs              # 配置模型（Server 与 runtime 共用）
├── ui/index.html               # 中继控制台（MCP App 单文件页面）
├── assets/                     # 侧栏图标（单色 PNG，与 Qoder 图标同色）
├── scripts/
│   ├── smoke.mjs               # MCP 协议冒烟
│   ├── runtime-test.mjs        # 中继运行时集成测试
│   ├── make-icons.ps1          # 重新生成侧栏图标
│   └── pack.mjs                # 打包 zip
└── README.md
```

## 安装

1. 打包：
   ```bash
   node scripts/pack.mjs
   ```
   产物在 `dist/qoder-relay-plugin-<version>.zip`。
2. Qoder 打开 **扩展 → 插件 → 添加插件 → 导入插件**，选择 zip。
3. 启用后重载插件或重启 Qoder。
4. 打开左下角 **更多 → 中继控制台**。
5. 首次打开控制台会自动部署；如果自动部署失败，再点 **一键部署 / 修复**。

部署会做这些事：

- 把 `runtime/` 复制到 `%LOCALAPPDATA%\qoder-relay-plugin\runtime`；
- 生成 `launch.vbs` 和 `node-runtime.txt`；
- 注册计划任务 `qoder-relay-plugin`（登录时 + 每分钟检查一次）；
- 如果计划任务注册失败，回退到 Startup 登录快捷方式；
- 如果计划任务/WMI 都没有拉起中继，会直接从当前进程启动一个脱离的中继进程；
- 启动中继并做 `/healthz` 健康检查。

计划任务注册通常不需要管理员；如果企业策略阻止，会回退到登录启动项，并继续尝试直接启动。两种常驻方式都有单实例守卫，不会重复监听。

## 重装电脑后的恢复流程

插件不可能在 Qoder 安装之前自我恢复，所以完整流程是：

1. 安装 Qoder；
2. 从仓库或云盘导入 `qoder-relay-plugin-<version>.zip`；
3. 打开 **中继控制台**（首次打开会自动部署；失败时点 **一键部署 / 修复**）；
4. 在 Qoder 的自定义 OpenAI Compatible 供应商里，把 Base URL 指到控制台显示的 `http://127.0.0.1:8787/v1`；
5. API Key 仍由用户填写（插件不保存、不打包凭据）；
6. 重启 Qoder 或重载插件。

能恢复：运行时、启动项、默认配置、健康检查、Base URL 提示。
不能自动恢复：Qoder 本体、插件 zip、API Key、用户自定义的私有请求头（除非提前导出）。

## 停止与卸载

- **停止中继**：只停止本插件的进程和计划任务，保留运行时与配置，可再次“启动 / 重启”。
- **停止并卸载**：停止中继、移除计划任务和登录启动项，默认保留运行时、日志和配置。
- 如果端口被旧的中继占用，状态会显示 **端口被占用**，并出现 **强制停止旧中继**。该操作会结束旧中继进程树，并移除旧任务 `opencode-go-relay`（如果存在），然后才能部署本插件的中继。
- 如果旧中继没有 `configPath`（老版本），插件不会再“误判为本实例”而跳过停止；会明确提示并要求强制停止。

## 常见问题

### 新电脑安装后一直显示“未部署 / 未启动”

1. 打开 **中继控制台**。首次打开会自动尝试部署。
2. 看状态卡片：
   - **Node 运行时**为“未检测”：安装 Node.js 18+，或确认 Qoder 安装目录可访问，再点 **一键部署 / 修复**。
   - **计划任务**未注册：通常是企业策略阻止，插件会回退到 Startup 并直接启动；如果仍失败，日志会给出原因。
   - **端口被占用**：点 **强制停止旧中继**，再点 **一键部署 / 修复**。
3. 如果自动部署失败，展开“查看日志”，把错误发给维护者。

### 为什么不能停止 / 卸载

旧版本在端口被其他中继占用时会跳过结束进程，但界面仍显示“已停止”。1.1.2 起：
- 状态会区分本插件实例和外部中继；
- 卸载在端口被外部占用时会返回失败，并要求二次确认强制停止；
- 强制停止会清理旧任务 `opencode-go-relay` 和它的守护进程链，避免停掉后又自动拉起。

## 配置

配置文件：`%APPDATA%\qoder-relay-plugin\config.json`

主要字段：

| 字段 | 说明 |
| --- | --- |
| `preset` | `opencode-go` / `openai` / `custom`，只影响控制台预设 |
| `upstream` | 上游根地址，不要带 `/v1` |
| `listen.host` / `listen.port` | 只允许回环地址，默认 `127.0.0.1:8787` |
| `session.header` | 要注入的会话头名称；留空表示不注入 |
| `session.mode` | `fingerprint`（首条 user 消息指纹）、`client`（客户端自带 ID）、`fixed`、`off` |
| `session.prefix` | 会话 ID 前缀 |
| `session.fixed` | `fixed` 模式下的固定值 |
| `headers` | 附加请求头；不能配置逐跳头、Cookie 或会话头本身 |
| `request.timeoutMs` | 单请求总超时 |
| `request.idleMs` | 上游空闲超时 |
| `request.maxBodyBytes` | 请求体上限 |
| `path.stripPrefixes` | 需要从入站路径剥离的前缀，例如 `/zen/go` |
| `qoderCompat.rewriteQuotaErrors` | 把额度类 429 改写成 Qoder 可显示的 402 + `code:"116"` |

会话头策略：

- `fingerprint`：优先用客户端 `session_id` / `conversation_id` / `user`，没有就用首条 user 消息的 sha256 指纹。多轮对话里稳定，便于上游做路由亲和和 prompt cache。
- `client`：只用客户端自带 ID，没有就不发。
- `fixed`：始终发固定值，排障用。
- `off`：不注入。

预设：

- **OpenCode Go**：上游 `https://opencode.ai/zen/go`，会话头 `x-opencode-session`，剥离 `/zen/go`、`/inference/go/openai`。
- **OpenAI**：上游 `https://api.openai.com`，不注入会话头，关闭 Qoder 错误兼容。
- **自定义**：自己填。

## 管理接口

中继只监听回环地址，管理接口要求 `x-relay-admin: 1`：

- `GET /healthz`
- `GET /admin/status`
- `GET /admin/config`
- `PUT /admin/config`
- `GET /admin/logs?tail=200`

控制台页面不直接访问 8787，而是通过 MCP 工具代理，避免 CORS/CSP 问题。

## 自检

```bash
node scripts/smoke.mjs
node scripts/runtime-test.mjs
```

`smoke` 会启动 MCP Server，检查工具、UI 资源、配置读写和日志工具；`runtime-test` 会起一个本地回显上游，验证路径透传、会话头注入、路径剥离和配置热加载。两个测试都使用临时目录，不会改动真实配置。

单独验证中继运行时：

```powershell
$env:QODER_RELAY_CONFIG="$env:TEMP\relay-test\config.json"
$env:QODER_RELAY_DATA_DIR="$env:TEMP\relay-test\data"
$env:QODER_RELAY_LOG="$env:TEMP\relay-test\data\relay.log"
node runtime/relay.mjs
# 另开一个终端
curl.exe http://127.0.0.1:8787/healthz
```

## 已知边界

- 只支持 Windows（计划任务、Startup、taskkill 都是 Windows 路径）。
- 监听地址限制在回环地址，避免把中继暴露到局域网。
- 插件 zip 不包含任何密钥；API Key 始终在 Qoder 里。
- 中继默认常驻，Qoder 关闭后仍在运行。若需要「Qoder 退出即停」，可后续增加进程探测，但当前版本优先保证可用性和可恢复性。
- 若 8787 已被旧的中继占用，控制台会提示“端口被占用”，不会静默杀未知进程；需要点 **强制停止旧中继** 后重试。
- 首次打开控制台会自动部署；如果 Qoder 启动时还没有人打开控制台，中继可能尚未启动。安装后建议先打开一次控制台完成部署，之后由计划任务/登录启动项常驻。
- Node 运行时优先用系统 `node`，其次用 Qoder 的 Electron run-as-node。新机器如果两者都没有，需要先安装 Node.js 18+。
- Qoder 升级后如果安装目录变化，部署记录里的 Node 路径可能失效；重新点一次 **一键部署 / 修复** 即可刷新。
- 插件卸载时默认保留配置与日志；只有勾选清理或手动删除才会移除。
