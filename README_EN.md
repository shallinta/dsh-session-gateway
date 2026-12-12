# DSH Session Gateway

[中文](README.md) | English

Expose **existing** DeepSeek Harness (DSH) sessions to external agents through authorization cards.

External agents can read authorized sessions, dispatch input, and wait for results over HTTP or MCP. You decide who can connect, which sessions they can reach, and what they can do — and you can revoke access at any time.

> Version 0.2.1: queue dispatch and task settlement work; steer and delegated approvals are not implemented yet.

## What it does

DSH sessions are normally used by a human in the app. This plugin adds a second path: let Codex, Claude Code, scripts, or other agents pick up work in a session you already have.

- **Attach to existing sessions.** No new session, no copied context. The external agent sees the session you authorized and dispatches input into it.
- **Per-source authorization.** One source, one card, one token. Each source gets its own set of sessions, scopes, and in-flight limit.
- **HTTP and MCP.** HTTP fits scripts and automation; MCP fits agent clients. Both share the same authorization and task model.
- **Traceable results.** Every dispatch returns a task id. Status, turn result, and failure reason can be queried by task id, or awaited with `wait=true`.
- **Local-first.** Tokens are stored as hashes; token files are mode 0600; connection records keep metadata, not message bodies. The default posture is local use.
- **An agent skill.** One click installs the integration guide under `~/.agents/skills/dsh-session-gateway`, so external agents know how to get a token, call the API, and handle errors.

Good fits:

- Let an external coding agent continue a session you started in DSH.
- Give an automation script a scoped entry point that only touches the sessions you approve.
- Wire DSH sessions into another agent workflow while keeping task and result records.

Not a good fit:

- Public multi-tenant hosting: there is no remote identity system; the token is the whole authorization.
- Creating sessions, managing plugins, or clicking the UI for a human: this gateway only dispatches input and reads results.
- Bypassing DSH's own permissions: it can only reach the sessions you granted to that token.

### Current limitations

- `steer` delivery is not implemented; the API returns `501 steer-not-implemented`. Queue only.
- The approval mode field is reserved. The gateway does not take over DSH approval requests yet; approvals still go through the DSH UI.
- It does not create sessions or attach to subagent sessions.
- It targets DSH 0.2.x internal APIs and may need adaptation after a DSH upgrade.

### Why steer and delegated approvals are not implemented

- **steer**: the underlying API accepts `mode: 'steer'`, but a steer message joins the current turn's next step instead of starting a new turn. The gateway settles tasks by `requestId → rpcId → its own turn → turn/end`; applying that directly to steer could attribute the running turn's result to the steer message. It returns `501` until it has its own settlement and tests.
- **Delegated approvals**: approval requests are DSH pending remote events (`approval/request`), not part of the prompt response. Taking them over means subscribing to the events, routing them by source, persisting pending state, and writing the decision back. That is a separate authorization surface; today the card only records the approval mode and approvals still go through the DSH UI.

## Install

### Requirements

- DSH 0.2.x (desktop or web profile).
- Node.js 20+ for the MCP bridge.
- No npm release yet; install from source or a local directory.

### From source

Keep the code **outside `~/.dsh`**, for example `~/src/dsh-session-gateway`:

```sh
git clone git@github.com:shallinta/dsh-session-gateway.git
cd dsh-session-gateway
```

Install the bundle in DSH:

- Plugin Manager → add a local plugin → choose this directory; or
- use the DSH CLI:

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-session-gateway
```

Reload the profile or restart DSH afterwards. Toggling the enabled switch alone does not guarantee a fresh `apply`; ESM modules are cached.

### Verify

```sh
curl -s http://127.0.0.1:<port>/api/session-gateway/admin/status
```

The admin surface is protected by DSH browser authentication; an unauthenticated 401 is expected. After creating a token on the page, verify v1:

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/me"
```

### Where data lives

Code and runtime data are separate:

| Content | Location |
|---|---|
| Plugin code | the directory you cloned, e.g. `~/src/dsh-session-gateway` |
| Runtime state, tasks, logs | `~/.dsh/session-gateway/` |
| Token config files | `~/.dsh/session-gateway/tokens/` |
| Agent skill | `~/.agents/skills/dsh-session-gateway/` |

Override the state directory with `DSH_SESSION_GATEWAY_DIR`. The repository contains no user data; `.gitignore` excludes `.env`, logs, and `node_modules`.

## Usage

### 1. Install the agent skill

**Install skill** in the service module writes the bundled skill to:

```
~/.agents/skills/dsh-session-gateway/SKILL.md
```

That is the shared agent-skill directory; other agent apps can discover it. When the plugin version changes, the button becomes **Update skill**.

### 2. Create an authorization card

Open **Settings → DSH Session Gateway**, or the sidebar entry with the same name.

Click **New authorization** and fill in:

- **Source name**, for example `Codex Desktop`.
- **Description**, optional, to tell sources apart.
- **TTL (hours)**, blank means never expires.
- **Scopes**: read sessions, dispatch input, read tasks, approval decisions.

The raw token is shown once. A config file is created as well:

```
~/.dsh/session-gateway/tokens/dsh-gateway-<source>-<suffix>.env
```

It contains one line:

```sh
export DSH_GATEWAY_TOKEN=dsg_...
```

The card's **Copy config file name** button copies the file name; hover to see the full name. Read the token from that file instead of pasting it into a chat.

### 3. Authorize sessions

Click **Add session** inside a card. The picker groups sessions by workspace in tabs. Archived and blank sessions are hidden.

Per session you can set:

- **Allow steer**: reserved for a later version; currently has no effect.
- **Approval**: reserved for a later version; currently has no effect.
- **Pending per source**: how many unfinished tasks one source may have in this session. Default 3.

### 4. HTTP

Get the address from **Service info**, or read `~/.dsh/session-gateway/endpoint.json`:

```sh
. ~/.dsh/session-gateway/tokens/<file>.env
export DSH_GATEWAY_URL="$(node -e 'const e=require(process.env.HOME+"/.dsh/session-gateway/endpoint.json");process.stdout.write(e.origin+e.api)')"
```

Read the source and authorized sessions:

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/me"
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" "$DSH_GATEWAY_URL/v1/sessions"
```

Dispatch input:

```sh
curl -X POST \
  -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"Continue with step 3","deliver":"queue"}' \
  "$DSH_GATEWAY_URL/v1/sessions/<sessionId>/messages"
```

The response is `202` with a `taskId`. Wait for the result:

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  "$DSH_GATEWAY_URL/v1/tasks/<taskId>?wait=true&timeoutMs=60000"
```

Only `completed` counts as success. `failed` carries `error`; `unknown` carries `resend: false` — do not resend.

### 5. MCP

Add a stdio server to your MCP client:

```json
{
  "mcpServers": {
    "dsh-session-gateway": {
      "command": "node",
      "args": ["/absolute/path/to/dsh-session-gateway/mcp/gateway-mcp.mjs"],
      "env": {
        "DSH_GATEWAY_URL": "http://127.0.0.1:<port>/api/session-gateway",
        "DSH_GATEWAY_TOKEN": "<value read from the .env file>"
      }
    }
  }
}
```

Or let a wrapper read the file on each start, so the token is not copied again:

```json
{
  "mcpServers": {
    "dsh-session-gateway": {
      "command": "/bin/sh",
      "args": [
        "-c",
        ". \"$HOME/.dsh/session-gateway/tokens/<file>\" && exec node \"/absolute/path/to/dsh-session-gateway/mcp/gateway-mcp.mjs\""
      ],
      "env": {
        "DSH_GATEWAY_URL": "http://127.0.0.1:<port>/api/session-gateway"
      }
    }
  }
}
```

Tools:

| Tool | Purpose |
|---|---|
| `gateway_me` | Current source and scopes |
| `gateway_sessions` | Authorized sessions |
| `gateway_send` | Dispatch input, returns a task id; `wait: true` waits for the turn |
| `gateway_task` | Read a task by id; supports `wait` |

### 6. Errors

| Response | Meaning | Action |
|---|---|---|
| 401 `token-required` / `invalid-token` | Missing, invalid, revoked, or expired token | Rotate the token on the card and re-read the `.env` file |
| 403 `scope-required` | Token lacks a scope | Add the scope to the card |
| 404 `session-not-authorized` | This source is not authorized for that session | Add the session on the card |
| 404 `task-not-found` | No such task, or it belongs to another source | Check the task id |
| 409 `session-source-busy` | Another source owns the queue | Wait until its tasks finish |
| 409 `session-not-activatable` | The session is not activated in DSH | Open it once in DSH first |
| 409 `session-archived` | The session is archived | Unarchive it or pick another session |
| 429 `source-queue-full` | Per-source pending cap reached | Wait for existing tasks |
| 429 `rate-limited` / `too-many-failures` | Rate limited or auth backoff | Back off and retry |
| 501 `steer-not-implemented` | Steer is not implemented | Use queue |

## How it works

### Pieces

- **Host plugin** (`index.js` + `lib/`): rides DSH's `webServer`, serves the admin and v1 APIs, and calls DSH's `sessionController` service (`@deepseek-ai/dsh-api-session-controller`), `sessionQuery.readSession()`, and other host services in-process.
- **Client plugin** (`client.js`): the settings page and sidebar panel that manage cards, session grants, and connection records.
- **MCP bridge** (`mcp/gateway-mcp.mjs`): a zero-dependency stdio process that forwards MCP tool calls to the same HTTP API.
- **Agent skill** (`skill/`): installed into `~/.agents/skills` for external agents.

### Authorization model

- One **source** maps to one authorization card.
- A source has one active token at a time. The raw token is returned once; the server stores only a `sha256` digest.
- Every issue/rotation writes a token file: `export DSH_GATEWAY_TOKEN=...`, mode 0600.
- A **grant** belongs to a source and authorizes one `sessionId`.

### Dispatch and settlement

1. `POST /v1/sessions/:id/messages` checks scopes, the session grant, and the per-source pending cap.
2. It creates a task id, records the task, then calls:

```js
sessionController.prompt({
  requestId: taskId,
  sessionId,
  mode: 'queue',
  content: [{ type: 'text', text }],
})
```

3. DSH queues the input in the session's durable queue.
4. Every 2 seconds (and on each status read) the gateway reads the session log and correlates `requestId → user/message.source.rpcId → its own turn → turn/end`:
   - Only `turn/end.reason.kind === 'completed'` counts as success.
   - Any other kind is a failure with a reason.
   - Without evidence the task stays unconfirmed; the gateway does not guess.
5. `GET /v1/tasks/:id?wait=true` polls within the same request until a terminal state or timeout.

The queue is **source-owned**: while source A has unfinished tasks in a session, source B gets 409 until A's queue drains. A source may queue several tasks, bounded by the card's pending limit.

### Skill installation

The installer copies `skill/dsh-session-gateway/SKILL.md` to `~/.agents/skills/dsh-session-gateway/SKILL.md` and records the version in `~/.dsh/session-gateway/skill-state.json`. The page compares the installed and bundled versions and offers an update.

### Security boundaries

- **The token is the boundary.** Anyone with a token can operate that source's authorized sessions. If DSH's webServer is exposed to the internet, enable TLS; otherwise the token travels in cleartext.
- Origins are not restricted by IP. The admin surface relies on DSH browser authentication; v1 only accepts tokens.
- Token files are local, mode 0600; connection records keep metadata, not message bodies.
- Any local process that can read files can read the token file. This layer stops overreach and mistakes, not a shell-capable agent.

## Repository layout

```
index.js                 Host plugin entry
client.js                Settings page / sidebar panel
lib/store.js             Sources, tokens, grants, connection records
lib/tasks.js             Task table
lib/gateway.js           HTTP routes, dispatch, settlement
lib/tokenfile.js         Token config files
lib/skill.js             Skill installer
mcp/gateway-mcp.mjs      MCP stdio bridge
skill/                   Agent skill
docs/SPEC.md             Design spec
test/                    node:test suite
```

## License

MIT
