# DSH Session Gateway

[中文](README.md) | English

Expose **existing** DeepSeek Harness (DSH) sessions to external agents through authorization cards.

External agents can read authorized sessions, dispatch input, and wait for results over HTTP or MCP. You decide who can connect, which sessions they can reach, and what they can do — and you can revoke access at any time.

> Version 0.4.1: supports automatic queue/steer dispatch, event-driven task tracking, delegated approvals, and streamed results.

## What it does

DSH sessions are normally used by a human in the app. This plugin adds a second path: let Codex, Claude Code, scripts, or other agents communicate and collaborate in a session you already have.

- **Attach to existing sessions.** No new session, no copied context. The external agent sees the session you authorized and dispatches input into it.
- **Per-source authorization.** One source, one card, one token. Each source gets its own set of sessions, scopes, and in-flight limit.
- **HTTP and MCP.** HTTP fits scripts and automation; MCP fits agent clients. Both share the same authorization and task model.
- **Traceable results.** Every dispatch returns a task id. Status, incremental text, and the final result can be polled or streamed over SSE.
- **Insert into the current turn.** While a parent task is running, a steer message can add input without starting another turn; the parent task keeps the final result.
- **Delegated approvals.** Tool approvals can be handed to an external agent holding the token; if nobody decides, DSH's human approval takes over.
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

- It does not create sessions or attach to subagent sessions.
- Delegated approvals wait 120 seconds by default, then fall back to DSH's human approval. If the external agent is offline, tool calls wait that long first.
- A pending approval carries the tool name and reason, not a full argument snapshot; decide from the tool, reason, and source.
- It targets DSH internal APIs with a minimum-version requirement only; adapt if a later DSH upgrade actually changes an interface.

## Install

### Requirements

- DSH 0.2.3-alpha.2 or newer (desktop or web profile).
- Node.js 20+ for the MCP bridge.

### Install from a DSH session

Send this in a DSH session:

```text
Install the npm package:
Please install the session gateway plugin: dsh-session-gateway
```

### Command line

```bash
dsh plugin add dsh-session-gateway
```

With an explicit profile:

```bash
dsh plugin --profile desktop add dsh-session-gateway
```

### Plugin market

```bash
dsh plugin add dshmarket
```

Then open the market in DSH's plugin page, search for "DSH Session Gateway", and install it once listed.

After installation, a "DSH Session Gateway" entry appears in the sidebar. If it does not, restart DSH or ask the model to check the plugin status.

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
| Plugin code | the directory where you put the plugin code, e.g. `~/src/dsh-session-gateway` |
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

- **Allow mid-turn input (steer)**: let this source insert input while a parent task is running.
- **Approval**: `delegated` hands tool approvals to a source with `approvals:decide`; with no decision for 120 seconds it falls back to DSH's human approval. `human` always uses the DSH UI.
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

`/v1/me` reports steer, delegated approvals, and SSE availability under `features`; `eventFeed` and `taskMonitor` identify native event subscriptions versus the old-host poller.

Omit `deliver` or pass `"auto"`. When mid-turn input is enabled, the gateway steers into this source’s single running parent in the target session. Otherwise it requests a queued turn. Set `deliver: "queue"` for an independent turn. The response reports the actual mode in `task.deliver`.

```sh
curl -X POST \
  -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"Continue with step 3"}' \
  "$DSH_GATEWAY_URL/v1/sessions/<sessionId>/messages"
```

The response is `202` with a `taskId`. Wait for the result:

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  "$DSH_GATEWAY_URL/v1/tasks/<taskId>?wait=true&timeoutMs=60000"
```

Only `completed` counts as success. `failed` carries `error`; `unknown` carries `resend: false` — do not resend.

#### steer

While a parent task is running, inject a follow-up input:

```sh
curl -X POST \
  -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"One more thing","deliver":"steer","parentTaskId":"<parent taskId>"}' \
  "$DSH_GATEWAY_URL/v1/sessions/<sessionId>/messages"
```

The grant must allow mid-turn input (steer), the parent must still be running, and its turn must still be open. The steer task has its own task id; `completed` only means the receipt landed in the parent turn. The result still belongs to the parent task, and `result` is `null`.

#### Delegated approvals

With approval mode `delegated`, tool calls wait for this source:

```sh
curl -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  "$DSH_GATEWAY_URL/v1/approvals?state=pending"

curl -X POST \
  -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"decision":"approve"}' \
  "$DSH_GATEWAY_URL/v1/approvals/<approvalId>/decide"
```

`approve` returns `allowed-once`; `reject` returns `rejected`. Decisions are one-shot. After 120 seconds without a decision, the request goes back to DSH's human approval. Both listing and deciding need `approvals:decide`.

#### Result stream

```sh
curl -N -H "Authorization: Bearer $DSH_GATEWAY_TOKEN" \
  "$DSH_GATEWAY_URL/v1/tasks/<taskId>/stream"
```

Events are `status`, `progress` (incremental text), `approval` (approval state changes), and `result`. The connection ends after `result`. SSE requires an Authorization header; browser `EventSource` cannot set headers, so use `fetch` or curl.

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
| `gateway_send` | Dispatch input, returns a task id; pass `parentTaskId` with `deliver: "steer"`; `wait: true` waits for the turn (or the steer receipt) |
| `gateway_approvals` | List pending or decided delegated approvals |
| `gateway_approval_decide` | Approve or reject a delegated approval |
| `gateway_task` | Read a task by id; supports `wait` |

### 6. Errors

| Response | Meaning | Action |
|---|---|---|
| 401 `token-required` / `invalid-token` | Missing, invalid, revoked, or expired token | Rotate the token on the card and re-read the `.env` file |
| 403 `scope-required` | Token lacks a scope | Add the scope to the card |
| 404 `session-not-authorized` | This source is not authorized for that session | Add the session on the card |
| 404 `task-not-found` / `approval-not-found` | No such task/approval, or it belongs to another source | Check the id |
| 409 `session-source-busy` | Another source owns the queue | Wait until its tasks finish |
| 409 `session-not-activatable` | The session is not activated in DSH | Open it once in DSH first |
| 409 `session-archived` | The session is archived | Unarchive it or pick another session |
| 403 `steer-disabled` | The session grant does not allow mid-turn input | Enable "Allow mid-turn input" on the card |
| 400 `parent-required` | steer without a parent task | Pass `parentTaskId` |
| 409 `parent-invalid` / `parent-not-running` / `parent-turn-closed` / `parent-turn-unknown` | The parent is not this source's running task, its turn is closed, or the parent turn cannot be confirmed | Check the parent task before retrying |
| 409 `approval-not-pending` | The approval was already decided or expired | Re-list approvals |
| 429 `source-queue-full` | Per-source pending cap reached | Wait for existing tasks |
| 429 `rate-limited` / `too-many-failures` | Rate limited or auth backoff | Back off and retry |

## How it works

### Pieces

- **Host plugin** (`index.js` + `lib/`): rides DSH's `webServer`, serves the admin and v1 APIs, and calls DSH's `sessionController` service (`@deepseek-ai/dsh-api-session-controller`), `sessionQuery.observeSession()`, and other host services in-process.
- **Client plugin** (`client.js`): the settings page and sidebar panel that manage cards, session grants, and connection records.
- **MCP bridge** (`mcp/gateway-mcp.mjs`): a zero-dependency stdio process that forwards MCP tool calls to the same HTTP API.
- **Agent skill** (`skill/`): installed into `~/.agents/skills` for external agents.

### Authorization model

- One **source** maps to one authorization card.
- A source has one active token at a time. The raw token is returned once; the server stores only a `sha256` digest.
- Every issue/rotation writes a token file: `export DSH_GATEWAY_TOKEN=...`, mode 0600.
- A **grant** belongs to a source and authorizes one `sessionId`.

### Dispatch, steer, and settlement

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
4. After the task row is persisted and before dispatch, the gateway subscribes with `sessionController.observeEvent`. Events settle tasks sequentially by `seq`. Existing tasks, reconnects, and old hosts read one baseline with `sessionQuery.observeSession({ projectionMode: 'none' })` + `readEvents()`. Settlement still follows `requestId → user/message.source.rpcId → its own turn → turn/end`:
   - Only `turn/end.reason.kind === 'completed'` counts as success.
   - Any other kind is a failure with a reason.
   - Without evidence the task stays unconfirmed; the gateway does not guess.
   - An `agent/inbox/spliced` with `outcome: "canceled"` marks the removed queue task `cancelled` / `inbox-canceled`. Edits, reinserts, claims, and moves to steer are not treated as cancellations.
5. `GET /v1/tasks/:id?wait=true` waits within the same request; `GET /v1/tasks/:id/stream` streams status, progress, and the result over SSE. Both wake on task-table change notifications.

New tasks subscribe and reach `ready` before `prompt`, so no event after dispatch is missed. A first subscription checks `sessionController.state()`: if a local turn or queued input already exists it reads one baseline; an idle session skips it. A healthy subscription never reads session history. Duplicate events are skipped by `seq`; a gap or disconnect re-subscribes and reads one baseline. Buffered subscription events are merged before timeout or terminal decisions. Waiting for `ready` times out at 5 seconds; connection initialization has an overall timeout covering `state` and the baseline too. Repeated subscription failures degrade to a backoff poll, which stops as soon as a connection recovers and merges its baseline; failure counts reset only after the connection has stayed healthy for a stable period. Degraded on-demand reads are checked against the connection generation, so an old snapshot cannot override a recovered baseline. The last terminal task aborts that session's listener; `session/disposed` wakes the live loop even on an iterator that ignores abort, aborts the current subscription and any in-flight baseline read, and discards old cancellation timers. Hosts without `observeEvent` fall back to a 2-second poll, with one catch-up read that bypasses the slow-query cooldown only at the final wait deadline; ordinary waits keep the backoff. Tasks still queued after 60 seconds re-baseline at a 30-second minimum as a slow correction.

If the gateway stops while dispatch is waiting for `ready`, the dispatch rechecks lifecycle before calling `prompt()` and cancels the undispatched task. If `prompt()` throws, the gateway performs a bounded delivery confirmation and log read; when events already confirm that the task started or completed it fills in `delivered` and preserves that state instead of writing `failed`.

The queue is **source-owned**: while source A has unfinished tasks in a session, source B gets 409 until A's queue drains. A source may queue several tasks, bounded by the card's pending limit.

**steer** does not start a turn. It requires the parent task to belong to the same source and session, still be running, and its turn to have no `turn/end`; then it calls `prompt({ mode: 'steer' })`. The steer task is only a receipt: once its own `user/message.data.source.rpcId` appears in the open parent turn it becomes `completed`, `resultScope` is `parent-task`, and the parent still owns the final result. Every steer has its own 30-second deadline; at that point the gateway reads once to confirm the receipt. A receipt whose event time is missing or falls outside the window does not count. Without a receipt, only a snapshot started after the deadline can prove timeout; the confirmation read itself has a timeout and final failure boundary. A failed steer uses `steer-receipt-unconfirmed`.

### Delegated approvals

DSH asks for tool permission through the `approval/request` waterfall. The gateway registers a prepended listener:

```js
ctx.on('approval/request', (req, next) => approvals.handle(req, next), { prepend: true })
```

It takes over only when all of these hold:

- exactly one non-steer task of this source is `running`; a `queued` task has not been admitted by DSH, so it is not used to claim an approval;
- the session grant is `delegated`;
- the source still has an active token with `approvals:decide`;
- the request has a usable `callId`.

The listener then returns a pending Promise and records an `approvalId`. `POST /v1/approvals/:id/decide` resolves it with `approve` or `reject`; DSH receives `allowed-once` or `rejected` and continues. Decisions are one-shot and revalidate that the task is still the unique `running` owner for this source. Timeout, cancellation, or a finished task closes the pending state; a task reverting to `queued` invalidates the approval, and a terminal task calls `next()` to hand it back to the human chain. When ownership cannot be proven, it always calls `next()`.

### Result stream

`GET /v1/tasks/:id/stream` is an SSE view. It listens to task-table changes and emits status changes, `partialResult` deltas, approval state, and the final `result`. With no change it sends a heartbeat every 15 seconds and reads no session log. It does not store extra text; closing the connection stops the stream.

### Skill installation

The installer copies `skill/dsh-session-gateway/SKILL.md` to `~/.agents/skills/dsh-session-gateway/SKILL.md` and records the version in `~/.dsh/session-gateway/skill-state.json`. The page compares the installed and bundled versions and offers an update.

### Security boundaries

- **The token is the boundary.** Anyone with a token can operate that source's authorized sessions. If DSH's webServer is exposed to the internet, enable TLS; otherwise the token travels in cleartext.
- Origins are not restricted by IP. The admin surface relies on DSH browser authentication; v1 only accepts tokens.
- Token files are local, mode 0600; connection records keep metadata, not message bodies.
- `approvals:decide` can release tool execution. Give it only to trusted sources. Decisions are one-shot; timeout or unproven ownership goes back to the human chain.
- Any local process that can read files can read the token file. This layer stops overreach and mistakes, not a shell-capable agent.

## Repository layout

```
index.js                 Host plugin entry
client.js                Settings page / sidebar panel
lib/store.js             Sources, tokens, grants, request counters
lib/records.js           Optional connection and audit records (disable with records: false)
lib/tasks.js             Task table
lib/approvals.js         Delegated approval broker
lib/gateway.js           HTTP routes, dispatch, settlement
lib/tokenfile.js         Token config files
lib/skill.js             Skill installer
mcp/gateway-mcp.mjs      MCP stdio bridge
skill/                   Agent skill
docs/SPEC.md             Design spec
test/                    node:test suite
```

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

MIT
