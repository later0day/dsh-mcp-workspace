# dsh-mcp-workspace 中文文档

[English](README.md)

这是一个纯 DSH 插件：把每个 DSH Workspace（项目）暴露为 MCP
Streamable HTTP 端点，并提供一个平台管理端点，让外部 agent 通过一次
MCP 连接创建项目、操作项目文件和管理长生命周期的 DSH 会话。

插件只使用 DSH 已公开的服务和 Web 路由扩展点，不修改 Harness 源码。

## 主要能力

- 平台入口 `/mcp/_admin`：一次连接管理所有项目。
- 项目入口 `/mcp/<workspaceId>`：项目 Token 只能访问一个项目。
- 创建、重命名、取消登记项目；签发和吊销项目 Token。
- 创建和驱动长对话会话，选择 agent preset、权限和模型。
- 排队、插话（steer）、编辑/删除排队消息、取消任务。
- 查看当前运行的工具、最新一轮结果和分页对话记录。
- 通过 MCP 回答审批、`ask_user` 问题和计划审阅。
- 使用 goal mode、plan mode 和 `/compact` 等 DSH 命令。
- 安全读取项目文件；写操作仍交给 DSH 会话执行并保留沙箱、审批和审计。
- 通过可选的 `dsh-remote-hub` 插件接入远程主机和远程 Workspace。

## 环境要求

- DSH `>=0.2.3-alpha.3 <0.4.0`、`0.4.0-alpha.1`、`0.4.0-alpha.2` 或 `0.4.0-rc.1`（当前隔离适配版本，非生产部署）
- Node.js `^24.22.3 || >=26.13.1`
- 提供 `webServer`、`workspaceRegistry` 和 `sessionController` 的 DSH profile
  （标准 Web profile 已包含）

## 安装

在 **DSH → Plugins → Add plugin** 填写：

```text
github:later0day/dsh-mcp-workspace#v0.5.1
```

等价的 profile 依赖：

```json
{
  "dependencies": {
    "dsh-mcp-workspace": "github:later0day/dsh-mcp-workspace#v0.5.1"
  }
}
```

发布 tag 已包含 `lib/index.js`，下载安装时不需要 TypeScript 编译器，也不需要
批准构建脚本。包内的 `dsh.bundle.patch` 会自动增加 `mcp-workspace` 插件行。

公开仓库：<https://github.com/later0day/dsh-mcp-workspace>

## 快速开始

### 1. 生成管理 Token

```bash
umask 077
mkdir -p ~/.dsh/mcp-workspace
TOKEN="dshmcp_$(openssl rand -hex 24)"
printf '%s' "$TOKEN" > ~/.dsh/mcp-workspace/admin.token
HASH=$(printf '%s' "$TOKEN" | sha256sum | cut -d' ' -f1)
printf 'admin token hash: %s\n' "$HASH"
```

明文 Token 只放在权限为 0600 的文件或密钥管理系统里；DSH 配置只写哈希。

### 2. 配置插件

在 profile 的 `cordis.patch.yml` 中覆盖插件行：

```yaml
- id: mcp-workspace
  config:
    adminTokenSha256: <上一步的 HASH>
    projectRoots:
      - /root/projects
    publicOrigin: https://dsh.example.com
    defaultPermission: workspace-write
```

重新加载或重启 profile。

### 3. 接入外部 agent

Claude Code 示例：

```bash
claude mcp add --transport http dsh \
  https://dsh.example.com/mcp/_admin \
  --header "Authorization: Bearer $(cat ~/.dsh/mcp-workspace/admin.token)"
```

然后可以直接告诉外部 agent：

> 列出 DSH 项目。创建 `/root/projects/demo`，在里面建立 workspace-write
> 会话，让 DSH agent 检查项目并汇报结果。

平台入口包含项目管理和所有项目工具。项目工具在平台入口多一个必填
`projectId`，所以外部 agent 创建项目后无需重连 MCP，立即就能操作。

## 远程 Workspace

`dsh-remote-hub` 可以扩展同一个 `/mcp/_admin` 端点，无需修改 DSH 核心或
本插件源码。它会增加主机注册、主机清单、命令/文件/PTY 和远程项目工具。
Hub 需要单独安装配置；每台远程 Linux/macOS 机器只运行
`dsh-remote-daemon`。

`list_projects` 返回的远程项目包含 `kind: "remote"`、原生 DSH Workspace ID、
主机 ID 和远程路径。现有 `project_info`、`list_files`、`read_file`、项目 Token
及会话工具继续使用该 Workspace ID。Standard 模式会话的文件与 Shell 工具通过
远程主机的出站 WSS 连接执行，不会把项目文件写入本地 Workspace 占位目录。

远程会话未指定 `mode` 时默认使用 Standard；明确请求 PTC 会直接拒绝，直到远程
PTC 运行时实现。`delete_project` 会完成远程项目生命周期清理：归档会话、吊销项目
Token、取消原生 Workspace 登记，并只删除本地绑定；不会删除远程目录或项目文件。

Alpha.2 下，`delete_project` 会在移除环境之前保存 Workspace 路径。本地和远程
项目删除成功后均能正常返回结果并记录日志，避免再次读取已失效的 `Workspace.path`。

Hub 会增加以下平台工具：

- 注册/清单：`create_host_enrollment`、`list_host_enrollments`、
  `cancel_host_enrollment`、`list_hosts`、`get_host`、`revoke_host`；
- 操作：`remote_exec`、`remote_read_file`、`remote_write_file` 和
  `remote_terminal_*` PTY 工具；
- 项目：`create_remote_project`、`list_remote_projects`。

中心端配置见 `dsh-remote-hub` README；Linux/macOS 安装流程见
`dsh-remote-daemon` README。配置 Hub 的 `distributionDir` 后，一键安装地址会分发
经过校验的包。私有 CA 环境下，首次 `curl` 必须先信任同一个 CA，并把它通过
`--ca-file` 传给安装器；不得用永久 `curl -k` 或 `NODE_TLS_REJECT_UNAUTHORIZED=0`
替代证书校验。

## 地址与鉴权

```text
POST <公网地址>/mcp/_admin         平台入口（管理 Token）
POST <公网地址>/mcp/<workspaceId>  单项目入口（项目 Token 或管理 Token）
Authorization: Bearer <token>
```

- 管理 Token 能访问所有项目和平台管理工具。
- 项目 Token 只能访问自己的 Workspace。
- 所有会话工具都会校验会话是否属于指定项目。
- Token 缺失或错误时返回原始 HTTP 401，不跳转登录页。

## 工具一览

### 平台管理

| 工具 | 用途 |
|---|---|
| `list_projects` | 列出项目 ID、标题、目录、会话数和端点 |
| `create_project` | 注册目录；`createDirectory` 可顺带建目录，`issueToken` 可签发项目 Token |
| `rename_project` | 修改项目标题 |
| `delete_project` | 取消项目登记、归档会话、吊销 Token；保留磁盘文件 |
| `issue_project_token` | 签发一个只显示一次的项目 Token |
| `list_project_tokens` | 列出 Token ID/标签，不返回明文 |
| `revoke_project_token` | 立即吊销项目 Token |

平台入口还包含下面全部项目工具，并要求传 `projectId`。

### 项目、文件和模型

| 工具 | 用途 |
|---|---|
| `project_info` | 项目目录、会话数、agent 模式、权限 preset 和默认模型 |
| `list_models` | 可用 provider/model ID 和 reasoning effort |
| `list_sessions` | 列出/搜索会话，可包含归档会话 |
| `list_files` | 只读目录列表，可限制递归深度 |
| `read_file` | 按行读取文本文件 |

文件读取被限制在 Workspace 的真实路径内：绝对路径、`..`、指向项目外的符号链接、
二进制文件均拒绝。插件故意不提供直接写文件工具；写操作由 DSH 会话执行，才能保留
沙箱、审批、工具日志和对话审计。

### 会话和对话

| 工具 | 用途 |
|---|---|
| `create_session` | 创建空会话，可选 mode、permission、model、title |
| `update_session` | 修改已有会话的权限、模型或标题 |
| `fork_session` | 分叉对话历史 |
| `archive_session` | 归档或恢复会话 |
| `send_message` | 新建/复用会话，queue 或 steer 消息，并可等待结果 |
| `wait_for_result` | 等待任务完成、超时或需要输入 |
| `get_status` | 运行状态、当前工具、队列、交互、模式、最新一轮 |
| `get_latest_result` | 最新一轮的结束原因、回答和工具调用数 |
| `get_transcript` | 分页读取对话，可带工具调用摘要 |
| `cancel` | 中止当前轮，保留队列消息 |
| `manage_queue` | 编辑、删除排队消息，或把它转为 steer |

### 人机交互和高级模式

| 工具 | 用途 |
|---|---|
| `answer_approval` | 单次允许或拒绝待审批操作 |
| `answer_question` | 回答 `ask_user` 和计划审阅 |
| `goal` | set/get/edit/pause/resume/complete/clear goal mode |
| `list_commands` | 列出会话可用的 slash command |
| `run_command` | 执行 `/compact`、`/plan <任务>`、`/plan off` 等 |

## 常用调用

以下参数均以平台入口为例。

### 获取模型列表

```json
{
  "projectId": "<项目 UUID>"
}
```

### 创建会话并立即发任务

```json
{
  "projectId": "<项目 UUID>",
  "title": "实现功能 X",
  "mode": "ptc",
  "permission": "workspace-write",
  "model": {
    "provider": "qwen",
    "model": "kimi-k3"
  },
  "message": "检查项目并实现功能 X，最后运行测试。"
}
```

不传 `sessionId` 时 `send_message` 自动创建会话。已有长对话则传
`sessionId`，不要再传只允许创建时选择的 `mode`。

### 长任务

```json
{
  "projectId": "<项目 UUID>",
  "message": "运行完整测试并修复失败。",
  "wait": false
}
```

保存返回的 `sessionId` 和 `cursor`，调用 `wait_for_result` 并把 cursor 作为
`afterSeq`；状态还是 `running` 就继续调用。

### 计划模式

1. `run_command` 执行 `/plan <任务>`。
2. `wait_for_result` 等到返回 `kind: question` 的 interaction。
3. `plan-review` 用 `answer_question` 选择 `Approve` 或 `Keep planning`。
4. 再调用 `wait_for_result` 等计划执行完。

每个 interaction 都含有 `answerWith`，会直接说明应该调用哪个回答工具以及参数形状。

## 状态和长对话语义

- `completed`：这一轮正常结束。
- `running`：本次等待先到期；继续调用 `wait_for_result`。
- `input-required`：根据 `interactions` 调用 `answer_approval` 或
  `answer_question`。
- `aborted`、`error`、`max-tokens` 等：DSH 真实的 `turn/end` 原因，不会误报完成。
- 默认单次等待 45 秒，避免常见 MCP 客户端约 60 秒超时。
- 用上次返回的 cursor 作为 `afterSeq`，避免再次拿到旧回答。
- `get_transcript` 使用 `beforeSeq` / `nextBeforeSeq` 向前翻页。
- agent preset（ptc/standard/minimal/cordis）在创建会话时选择，第一条消息后锁定。
- plan mode 和 goal mode 不是 agent preset。
- ptc 的一个 `run_code` step 可能打包多个工具；steer 在下一个 step 边界生效。
  需要更细粒度插话时用 standard，或直接 cancel。
- goal 轮次异步启动；`goal set/resume` 会等第一轮开始，`wait_for_result`
  会跟踪后续已 armed 的轮次。

## 配置字段

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `adminTokenSha256` | 关闭 | 启用平台入口；管理 Token 也能访问项目入口 |
| `endpoints` | `[]` | 静态项目 Token（workspace、tokenSha256、label） |
| `projectRoots` | `[]` | `create_project` 允许注册的绝对根目录；空表示不限 |
| `publicOrigin` | 请求来源 | 平台工具返回端点 URL 时使用的 origin |
| `pathPrefix` | `/mcp` | MCP 路由前缀 |
| `defaultPermission` | `danger-full-access` | MCP 新会话未指定权限时使用的 preset |
| `defaultWaitSeconds` | `45` | 单次默认等待时间 |
| `maxWaitSeconds` | `600` | 客户端允许请求的最大等待时间 |
| `interactionFallbackSeconds` | `900` | MCP 未回答审批/问题后转交网页端的时间 |
| `tokenStorePath` | `$DSH_HOME/mcp-workspace/tokens.json` | Token 哈希存储；驱动会话列表保存在同目录 |

完整示例：

```yaml
- id: mcp-workspace
  config:
    adminTokenSha256: <sha256 hex>
    projectRoots:
      - /root/projects
    publicOrigin: https://dsh.example.com
    defaultPermission: workspace-write
    defaultWaitSeconds: 45
    maxWaitSeconds: 600
    interactionFallbackSeconds: 900
    endpoints:
      - workspace: <项目 ID 或绝对路径>
        tokenSha256: <sha256 hex>
        label: automation
```

## HTTPS 和反向代理

插件复用 DSH 的 HTTP 服务，不自行终止 TLS。远程使用必须放在 HTTPS 后面。
反向代理对 `/mcp/*` 必须：

- 保留 POST body 和 `Authorization`；
- 关闭响应缓冲，支持流式返回；
- 不把 MCP 的 401/403/404 重写或跳转到登录页；
- 保留 JSON 和 `text/event-stream` Content-Type。

Caddy 示例：

```caddyfile
handle /mcp/* {
  reverse_proxy 127.0.0.1:3080 {
    flush_interval -1
  }
}
```

客户端必须信任 HTTPS 证书。生产环境应导入私有 CA/自签证书，不建议关闭 TLS 校验。

## 安全说明

- 管理 Token 和项目 Token 都应按可执行命令的服务器凭据保管。
- 明文 Token 放权限 0600 的文件或密钥管理系统；DSH 配置只放 SHA-256。
- 不可信自动化建议用 `workspace-write`。`danger-full-access` 可以不经审批执行任意主机命令。
- 普通沙箱拒绝会直接作为错误返回给 DSH agent；只有 agent 主动请求越权时才出现审批。
- MCP 驱动会话的审批/问题归属在 DSH 重启后仍保留；超时后转交网页端。
- `projectRoots` 只限制项目注册路径，不能限制 danger-full-access 会话本身。
- 只需操作单项目的客户端，应签发单独项目 Token，不要给管理 Token。

## 升级和卸载

把依赖改为新的精确 tag，然后 reload/restart profile：

```text
github:later0day/dsh-mcp-workspace#v0.5.1
```

卸载时禁用/删除 bundle 和配置行。确认客户端都已吊销后，可选删除
`$DSH_HOME/mcp-workspace/tokens.json` 和 `driven-sessions.json`。卸载插件不会删除
Workspace 文件或 DSH 会话历史。

## 验证脚本

- `tests/admin-delete.test.ts`：通过真实 MCP 传输层回归本地和远程删除后的路径失效、
  Token 隔离、文件保留、运行中会话拒绝，以及删除失败后的归档回滚。

- `scripts/e2e-check.mjs`：鉴权、隔离、模型/权限/模式、对话、计划/目标、审批/问题。
- `scripts/e2e-extra.mjs`：文件、队列 edit/steer、goal 生命周期、项目 rename/delete、
  交互 fallback、并发。
- `scripts/plan-check.mjs`：计划审阅和 `/compact`。
- `scripts/demo-client.mjs`、`scripts/call.mjs`：演示和临时调用。

开发部署已通过两套验收、计划模式、重启路由以及真实 Claude Code agent
仅使用 MCP 管理 DSH 的测试。

## License

MIT
