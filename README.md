# dsh-mcp-workspace

[中文文档](README.zh-CN.md)

A DSH plugin that exposes every DSH **Workspace** (project) as an MCP
Streamable HTTP endpoint, and exposes one platform endpoint through which an
external agent can create projects and operate all their long-lived DSH
sessions.

This is a pure plugin: it registers one route on the existing DSH web server,
uses public DSH services in process, and changes no harness source.

## Highlights

- One platform connection can manage every project: `/mcp/_admin`.
- Optional project-scoped connections: `/mcp/<workspaceId>`.
- Create, rename and unregister projects; mint and revoke project tokens.
- Create and drive long-lived sessions, including model, agent preset and
  permission selection.
- Queue, steer, edit or cancel work; inspect current activity and final turn
  outcomes.
- Handle approvals, `ask_user` questions and plan reviews through MCP.
- Use DSH goal mode, plan mode and slash commands such as `/compact`.
- Read project files without giving the MCP controller a direct write API.
- Integrate remote hosts and remote Workspaces through the optional `dsh-remote-hub` plugin.
- Bearer-token authentication and per-project session isolation.

## Requirements

- DSH `>=0.2.3-alpha.3 <0.4.0`, `0.4.0-alpha.1` or `0.4.0-alpha.2`
- Node.js `^24.22.3 || >=26.13.1`
- A DSH profile that provides `webServer`, `workspaceRegistry` and
  `sessionController` (the normal Web profile does)

## Install

In **DSH → Plugins → Add plugin**, enter the exact public Git release:

```text
github:later0day/dsh-mcp-workspace#v0.5.1
```

Equivalent profile dependency:

```json
{
  "dependencies": {
    "dsh-mcp-workspace": "github:later0day/dsh-mcp-workspace#v0.5.1"
  }
}
```

The tagged repository includes `lib/index.js`, so installation needs no local
compiler or build-script approval. Its `dsh.bundle.patch` automatically adds
the `mcp-workspace` plugin row.

Repository: <https://github.com/later0day/dsh-mcp-workspace>

## Quick start

### 1. Create the admin token

Generate a token, store the clear value in a mode-0600 file, and calculate the
SHA-256 value that goes into DSH config:

```bash
umask 077
mkdir -p ~/.dsh/mcp-workspace
TOKEN="dshmcp_$(openssl rand -hex 24)"
printf '%s' "$TOKEN" > ~/.dsh/mcp-workspace/admin.token
HASH=$(printf '%s' "$TOKEN" | sha256sum | cut -d' ' -f1)
printf 'admin token hash: %s\n' "$HASH"
```

The plugin never needs the clear admin token in its config.

### 2. Configure the plugin row

Add an override to the profile's `cordis.patch.yml`:

```yaml
- id: mcp-workspace
  config:
    adminTokenSha256: <HASH from step 1>
    projectRoots:
      - /srv/projects
    publicOrigin: https://dsh.example.com
    defaultPermission: workspace-write
```

Reload or restart the profile.

### 3. Connect an external agent

Claude Code example:

```bash
claude mcp add --transport http dsh \
  https://dsh.example.com/mcp/_admin \
  --header "Authorization: Bearer $(cat ~/.dsh/mcp-workspace/admin.token)"
```

Then ask the external agent, for example:

> List the DSH projects. Create `/srv/projects/demo` if it does not exist, open
> a workspace-write session in it, ask the DSH agent to inspect the project,
> and report the session result.

The platform endpoint includes project management and all project tools. Each
project tool on this endpoint takes a required `projectId`, so an agent can
create a project and use it immediately without reconnecting MCP.

## Remote Workspaces

`dsh-remote-hub` can extend the same `/mcp/_admin` endpoint without modifying
DSH core or this plugin. It adds host enrollment, inventory, command/file/PTY,
and remote-project tools. Install and configure the hub separately; only
`dsh-remote-daemon` runs on each remote Linux or macOS machine.

A remote project is returned by `list_projects` with `kind: "remote"`, a native
DSH Workspace id, its host id and its remote path. Existing `project_info`,
`list_files`, `read_file`, project-token and session tools continue to use that
Workspace id. Standard-mode Session file and shell tools are routed over the
host's outbound WSS connection; no project files are written into the local
Workspace placeholder.

Remote Sessions default to Standard mode when `mode` is omitted. Explicit PTC
requests fail closed until a remote PTC runtime exists. `delete_project` performs
the complete remote lifecycle operation: archive Sessions, revoke project
tokens, unregister the native Workspace and remove only the local binding. It
never deletes the remote directory or its files.

On Alpha.2, `delete_project` snapshots the Workspace path before removing its
environment. Local and remote deletion therefore return their successful result
and audit log without reading an invalidated `Workspace.path` projection.

The hub adds these platform tools:

- enrollment/inventory: `create_host_enrollment`, `list_host_enrollments`,
  `cancel_host_enrollment`, `list_hosts`, `get_host`, `revoke_host`;
- operations: `remote_exec`, `remote_read_file`, `remote_write_file` and the
  `remote_terminal_*` PTY tools;
- projects: `create_remote_project` and `list_remote_projects`.

See the `dsh-remote-hub` README for central configuration and the
`dsh-remote-daemon` README for the current Linux/macOS installation procedure.
When the Hub's `distributionDir` is configured, its documented one-command
installer URL serves the checksum-verified package. For a private CA, trust the
same CA during the initial `curl` and pass it with `--ca-file`; never substitute
permanent `curl -k` or `NODE_TLS_REJECT_UNAUTHORIZED=0`.

## Endpoints and authentication

```text
POST <origin>/mcp/_admin         platform endpoint (admin token)
POST <origin>/mcp/<workspaceId>  one-project endpoint (project token or admin token)
Authorization: Bearer <token>
```

- The admin token reaches every project and the project-management tools.
- A project token reaches only its Workspace endpoint.
- Session-addressed tools verify that the session belongs to the selected
  Workspace.
- Missing/wrong credentials return an unmodified HTTP 401 with
  `WWW-Authenticate: Bearer`.

## Tools

### Platform tools

| Tool | Purpose |
|---|---|
| `list_projects` | List project ids, titles, directories, session counts and endpoint URLs |
| `create_project` | Register an existing directory, or create it with `createDirectory`; optionally mint a project token with `issueToken` |
| `rename_project` | Change the DSH project title |
| `delete_project` | Unregister a project, archive its sessions and revoke its tokens; files stay on disk |
| `issue_project_token` | Mint a token shown once for one project |
| `list_project_tokens` | List token ids and labels (never clear token values) |
| `revoke_project_token` | Revoke a minted project token immediately |

`/mcp/_admin` also exposes every tool below with a required `projectId`.

### Project discovery and files

| Tool | Purpose |
|---|---|
| `project_info` | Directory, session counts, modes, permission presets and default model |
| `list_models` | Available provider/model ids and reasoning efforts |
| `list_sessions` | List/search sessions; optionally include archived sessions |
| `list_files` | Read-only directory listing with bounded recursion |
| `read_file` | Read a text file by line range |

File access is confined to the Workspace real path. Absolute paths, `..`,
symlinks that escape the Workspace, and binary reads are refused. The plugin
intentionally has no direct file-write tool: writes go through a DSH session so
sandbox policy, approvals, tool logs and conversation audit all remain intact.

### Session lifecycle and conversation

| Tool | Purpose |
|---|---|
| `create_session` | New empty session with optional agent preset, permission, model and title |
| `update_session` | Change an existing session's permission, model or title |
| `fork_session` | Fork a completed conversation prefix |
| `archive_session` | Archive or restore a session |
| `send_message` | Create/use a session, queue or steer a prompt, and optionally wait |
| `wait_for_result` | Wait up to the configured bound for work or input requirements |
| `get_status` | Running state, current tool activity, queue, interactions, modes and latest turn |
| `get_latest_result` | Latest turn status, final answer and tool-call count |
| `get_transcript` | Paged conversation history, optionally including tool-call summaries |
| `cancel` | Abort the running turn while retaining queued messages |
| `manage_queue` | Edit, remove or steer a queued message |

### Human interaction and modes

| Tool | Purpose |
|---|---|
| `answer_approval` | Allow once or reject a parked operation approval |
| `answer_question` | Answer `ask_user` questions and plan reviews |
| `goal` | Set/get/edit/pause/resume/complete/clear goal mode |
| `list_commands` | List slash commands available to a session |
| `run_command` | Run commands such as `/compact`, `/plan <task>` and `/plan off` |

## Common call shapes

Examples below show tool arguments on the platform endpoint.

### List models

```json
{
  "projectId": "<workspace uuid>"
}
```

### Create and prompt in one call

```json
{
  "projectId": "<workspace uuid>",
  "title": "Implement feature X",
  "mode": "ptc",
  "permission": "workspace-write",
  "model": {
    "provider": "qwen",
    "model": "kimi-k3"
  },
  "message": "Inspect the codebase and implement feature X. Run the tests."
}
```

Omit `sessionId` to create a session. For an existing long conversation, pass
its `sessionId` and omit create-time-only `mode`.

### Start a long task without holding one MCP request

```json
{
  "projectId": "<workspace uuid>",
  "message": "Run the full test suite and fix failures.",
  "wait": false
}
```

Save the returned `sessionId` and `cursor`, then call `wait_for_result` with
`afterSeq: <cursor>`. Repeat while status is `running`.

### Plan review

1. `run_command` with `command: "/plan <task>"`.
2. Call `wait_for_result` until it returns an interaction of kind `question`.
3. For a `plan-review` question, call `answer_question` with selected
   `"Approve"` or `"Keep planning"`.
4. Call `wait_for_result` again for execution.

Every returned interaction contains `answerWith`, a concrete hint showing the
correct answer tool and shape.

## Status and long-conversation semantics

- `completed`: the turn ended normally.
- `running`: the wait bound ended before the turn; call `wait_for_result` again.
- `input-required`: answer `interactions` with `answer_approval` or
  `answer_question`.
- `aborted`, `error`, `max-tokens`, etc.: the actual DSH `turn/end` reason; the
  plugin does not misreport these as completed.
- Default wait is 45 seconds because many MCP clients time out near 60 seconds.
- `afterSeq` excludes old answers; use the cursor returned by an earlier call.
- `get_transcript` pages backwards with `beforeSeq` / `nextBeforeSeq`.
- Agent preset (`ptc`, `standard`, `minimal`, `cordis`) is selected when a
  session is created and locks after its first prompt.
- Plan mode (`/plan`) and goal mode (`goal`) are not agent presets.
- In `ptc`, one `run_code` step may bundle multiple tools; steer is applied at
  the next step boundary. Use `standard` for finer-grained steering, or cancel.
- Goal rounds start asynchronously; `goal set/resume` waits until the first
  round starts, and `wait_for_result` follows armed rounds.

## Configuration reference

| Field | Default | Meaning |
|---|---:|---|
| `adminTokenSha256` | disabled | Enables `/mcp/_admin`; admin token also opens project endpoints |
| `endpoints` | `[]` | Optional static project tokens (`workspace`, `tokenSha256`, `label`) |
| `projectRoots` | `[]` | Absolute roots under which `create_project` may register paths; empty permits any path |
| `publicOrigin` | request origin | Origin used in endpoint URLs returned by platform tools |
| `pathPrefix` | `/mcp` | Route prefix |
| `defaultPermission` | `danger-full-access` | Permission preset applied to new MCP sessions when omitted by the client |
| `defaultWaitSeconds` | `45` | Default bounded wait per MCP call |
| `maxWaitSeconds` | `600` | Maximum requested wait |
| `interactionFallbackSeconds` | `900` | Time an MCP-owned approval/question waits before falling back to the Web UI |
| `tokenStorePath` | `$DSH_HOME/mcp-workspace/tokens.json` | SHA-256 token store; driven sessions persist beside it |

Full example:

```yaml
- id: mcp-workspace
  config:
    adminTokenSha256: <sha256 hex>
    projectRoots:
      - /srv/projects
    publicOrigin: https://dsh.example.com
    defaultPermission: workspace-write
    defaultWaitSeconds: 45
    maxWaitSeconds: 600
    interactionFallbackSeconds: 900
    endpoints:
      - workspace: <workspace id or absolute path>
        tokenSha256: <sha256 hex>
        label: automation-readwrite
```

## Reverse proxy and TLS

The plugin serves HTTP through DSH's existing `webServer`; it does not
terminate TLS. For remote use, expose it through HTTPS.

A reverse proxy must pass `/mcp/*` responses through unchanged:

- preserve POST bodies and the `Authorization` header;
- support streaming responses (disable response buffering);
- do not redirect/rewrite MCP 401, 403 or 404 responses to a login page;
- preserve `Content-Type: application/json` and `text/event-stream`.

Caddy sketch:

```caddyfile
handle /mcp/* {
  reverse_proxy 127.0.0.1:3080 {
    flush_interval -1
  }
}
```

Clients must trust the HTTPS certificate. Import a private CA/self-signed cert
instead of disabling TLS verification in production.

## Security

- Treat admin and project tokens as shell-capable credentials.
- Store clear tokens in mode-0600 files or a secret manager; DSH config contains
  only SHA-256 values.
- Prefer `workspace-write` for untrusted automation. The default
  `danger-full-access` allows arbitrary host commands without approval.
- A plain sandbox denial is returned to the DSH agent as an error; an approval
  appears only when an agent explicitly requests an escalation.
- MCP-driven approval/question ownership survives DSH restarts. Unanswered
  interactions fall back to the Web UI after the configured interval.
- Restrict `projectRoots`; it limits project registration, not what
  `danger-full-access` can do.
- Use a distinct project token when a client should not manage the platform.

## Upgrade and removal

Upgrade the dependency to a newer exact tag, then reload/restart the profile:

```text
github:later0day/dsh-mcp-workspace#v0.5.1
```

To remove the plugin, disable/uninstall the bundle and remove its config row.
Optionally remove `$DSH_HOME/mcp-workspace/{tokens.json,driven-sessions.json}`
after revoking clients. Removing the plugin does not delete Workspace files or
DSH session history.

## Verification scripts

- `tests/admin-delete.test.ts`: real MCP transport regressions for local and
  remote deletion after the Workspace path becomes invalid, token isolation,
  file preservation, active-session refusal and failed-deletion rollback.

- `scripts/e2e-check.mjs`: authentication, token isolation, session modes,
  permissions, models, conversation, plan/goal, approvals, questions and guards.
- `scripts/e2e-extra.mjs`: files, queue edit/steer, goal lifecycle, project
  rename/delete, interaction fallback and concurrency.
- `scripts/plan-check.mjs`: plan review and `/compact`.
- `scripts/demo-client.mjs`, `scripts/call.mjs`: demo and ad-hoc calls.

The deployment used to develop this plugin passed both suites, plan-mode checks,
restart-routing checks, and real Claude Code agent trials restricted to MCP
only.

## License

MIT
