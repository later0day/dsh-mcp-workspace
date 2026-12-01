# dsh-mcp-workspace

Expose each DSH **Workspace** (project) as an **MCP server** (Streamable HTTP)
so external MCP clients can drive that project's DSH sessions.

A pure DSH plugin: one prefix route on the existing web server plus in-process
calls to the `sessionController` / `workspaceRegistry` services. No harness
source changes.

## Endpoint

```
POST <dsh-web-origin>/mcp/<workspaceId>
Authorization: Bearer <token>
```

Each endpoint has its own token; a token only reaches its own Workspace.
Requests for another Workspace's endpoint get 404, and session tools refuse
session ids outside the Workspace.

## Tools

| Tool | What it does |
|---|---|
| `workspace_info` | project id, title, directory, session count |
| `list_sessions` | the project's sessions, newest first |
| `create_session` | new empty session in the project directory (optional title) |
| `send_message` | prompt a session (or a new one) and wait for the final answer (`completed` / `running` / `input-required`) |
| `get_status` | running / pending-input state |
| `get_transcript` | user prompts and assistant answers |
| `cancel` | stop a running session |

## Configure

Add the package to the profile and override its row in the profile's
`cordis.patch.yml` (tokens are stored only as SHA-256 hex):

```yaml
- id: mcp-workspace
  config:
    endpoints:
      - workspace: fa0453a8-2475-4795-9975-224b3578014a   # id, or the project path
        tokenSha256: <sha256 hex of the token>
        label: kcall
    # pathPrefix: /mcp
    # defaultWaitSeconds: 120
    # maxWaitSeconds: 600
```

Generate a token: `openssl rand -hex 24 | tee token | tr -d '\n' | sha256sum`.

Client example (Claude Code):

```
claude mcp add --transport http dsh-kcall https://<host>/mcp/<workspaceId> \
  --header "Authorization: Bearer <token>"
```

`scripts/demo-client.mjs <url> <token-file>` runs an end-to-end demo.

## Security notes

Sessions run with the profile's default permission preset. With
`danger-full-access` a token holder can run arbitrary commands in the project
directory — treat tokens as shell credentials.
