# dsh-mcp-workspace

Expose each DSH **Workspace** (project) as an **MCP server** (Streamable HTTP)
so external MCP clients can drive that project's DSH sessions, plus an admin
endpoint to create projects and mint their tokens.

A pure DSH plugin: one prefix route on the existing web server, prepended
listeners on the approval / user-question waterfalls, and in-process calls to
host services. No harness source changes.

## Endpoints

```
POST <dsh-web-origin>/mcp/<workspaceId>     project endpoint  (project token or admin token)
POST <dsh-web-origin>/mcp/_admin            admin endpoint    (admin token)
Authorization: Bearer <token>
```

A project token only reaches its own project; session tools refuse session ids
outside it.

## Project tools

| Area | Tool | Notes |
|---|---|---|
| discovery | `project_info` | directory, session counts, agent modes, permission presets, default model |
| | `list_models` | provider / model ids and reasoning efforts |
| | `list_sessions` | newest first; `query` searches (index, or a scan when the deployment disables the index); `includeArchived` |
| sessions | `create_session` | `mode` (agent preset: ptc / standard / minimal / cordis), `permission`, `model`, `title` |
| | `update_session` | permission, model (this session only — the web UI default is untouched), title |
| | `fork_session`, `archive_session` | |
| conversation | `send_message` | new or existing session; `delivery` `queue` (next turn) or `steer` (into the running turn); waits ≤45s by default |
| | `wait_for_result` | keep waiting on long tasks; returns `completed` / `running` / `input-required` / the turn's end reason (`aborted`, `max-tokens`, `error` …) |
| | `get_status` | running, queue, pending approvals/questions, mode, permission, model, goal, plan mode, tokens, latest turn |
| | `get_latest_result`, `get_transcript` | transcript pages backwards (`beforeSeq`) and can include tool-call lines |
| | `cancel`, `manage_queue` | stop the running turn; remove / steer / edit a queued message |
| human-in-the-loop | `answer_approval`, `answer_question` | approvals and `ask_user` questions (incl. plan review) of MCP-driven sessions come to the MCP client first; unanswered ones fall back to the web UI after `interactionFallbackSeconds` |
| modes | `goal` | goal mode: set / get / edit / pause / resume / complete / clear |
| | `list_commands`, `run_command` | slash commands, e.g. `/compact`, `/plan <task>` (plan mode), `/plan off` |

## Admin tools

`list_projects`, `create_project` (optionally `createDirectory`, restricted to
`projectRoots`; returns the project endpoint and a token shown once),
`issue_project_token`, `list_project_tokens`, `revoke_project_token`.
Minted tokens are stored as SHA-256 digests in `$DSH_HOME/mcp-workspace/tokens.json` (0600).

## Configure

Add the package to the profile and override its row in the profile's
`cordis.patch.yml` (tokens are stored only as SHA-256 hex):

```yaml
- id: mcp-workspace
  config:
    endpoints:                       # optional static project tokens
      - workspace: <workspace id or path>
        tokenSha256: <sha256 hex>
        label: kcall
    adminTokenSha256: <sha256 hex>   # enables /mcp/_admin; also opens every project
    projectRoots: [/srv/projects]    # where create_project may register directories
    publicOrigin: https://example.com
    # defaultWaitSeconds: 45  maxWaitSeconds: 600  interactionFallbackSeconds: 900
```

Generate a token: `openssl rand -hex 24 | tee token | tr -d '\n' | sha256sum`.

Client example (Claude Code):

```
claude mcp add --transport http dsh-kcall https://<host>/mcp/<workspaceId> \
  --header "Authorization: Bearer <token>"
```

## Checks

- `scripts/e2e-check.mjs <base-url>/mcp <admin-token-file> [other-project-id other-token-file]` — 56 end-to-end checks
- `scripts/plan-check.mjs <project-url> <token-file>` — plan mode review flow and `/compact`
- `scripts/demo-client.mjs`, `scripts/call.mjs` — demo and ad-hoc calls

## Security notes

Sessions run with the chosen permission preset (default: the profile default).
With `danger-full-access` a token holder can run arbitrary commands in the
project directory — treat tokens as shell credentials and prefer
`workspace-write` (outside-project writes then need `answer_approval`).
