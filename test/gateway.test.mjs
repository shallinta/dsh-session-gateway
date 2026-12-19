import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createStore } from '../lib/store.js'
import { createGateway } from '../lib/gateway.js'
import { createSkillInstaller } from '../lib/skill.js'
import { createTokenFileWriter } from '../lib/tokenfile.js'

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))

const setup = async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-gw-'))
  const store = createStore({ dir })
  let seq = 0
  const nextSeq = () => (seq += 1)
  const logs = new Map()
  for (const id of ['session-1', 'session-2', 'session-3', 'session-4']) logs.set(id, [])
  const prompts = []
  const autoComplete = { value: true }
  const services = {
    sessionQuery: {
      listSessions: async () => ([
        { id: 'session-1', header: { id: 'session-1', cwd: '/tmp/one' }, persisted: true },
        { id: 'session-2', header: { id: 'session-2', cwd: '/tmp', origin: 'subagent' }, persisted: true },
        { id: 'session-3', header: { id: 'session-3', cwd: '/tmp/one' }, persisted: true },
        { id: 'session-4', header: { id: 'session-4', cwd: '/tmp/other' }, persisted: true },
        { id: 'session-5', header: { id: 'session-5', cwd: '/tmp/other' }, persisted: true },
      ]),
      readSession: async (sessionId) => ({ session: { id: sessionId }, events: logs.get(sessionId) || [] }),
      readTitleSnapshots: async (ids) => ids.map((id) => ({
        sessionId: id,
        status: 'fulfilled',
        value: {
          session: { id },
          title: id === 'session-1' ? { title: 'First session' }
            : id === 'session-2' ? { title: 'Subagent work' }
              : id === 'session-3' ? { title: 'Archived session' }
                : id === 'session-4' ? { title: 'Other session' }
                  : id === 'session-5' ? { title: 'Blank session' }
                    : undefined,
        },
      })),
    },
    agents: { list: () => [{ id: 'session-1' }], get: () => undefined },
    sessionController: {
      list: async () => ({ items: [
        { sessionId: 'session-1', blank: false },
        { sessionId: 'session-2', blank: false },
        { sessionId: 'session-3', blank: false },
        { sessionId: 'session-4', blank: false },
        { sessionId: 'session-5', blank: true },
      ] }),
      prompt: async (request) => {
        prompts.push(request)
        const list = logs.get(request.sessionId)
        if (Array.isArray(list) && request.mode === 'steer') {
          const turn = [...list].reverse().find((event) => event.type === 'turn/start')?.data?.turn ?? 1
          list.push({ type: 'user/message', seq: nextSeq(), data: { turn, source: { kind: 'user', rpcId: request.requestId }, message: { role: 'user', content: [{ type: 'text', text: 'steer' }] } } })
          return { accepted: true }
        }
        if (autoComplete.value) {
          if (Array.isArray(list)) {
            const turn = list.filter((event) => event.type === 'turn/start').length + 1
            list.push({ type: 'turn/start', seq: nextSeq(), data: { turn } })
            list.push({ type: 'user/message', seq: nextSeq(), data: { source: { kind: 'user', rpcId: request.requestId }, message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } } })
            list.push({ type: 'assistant/message', seq: nextSeq(), data: { turn, step: 1, message: { content: [{ type: 'text', text: 'done' }] } } })
            list.push({ type: 'turn/end', seq: nextSeq(), data: { turn, reason: { kind: 'completed' } } })
          }
        }
        return { accepted: true }
      },
    },
    workspaceRegistry: {
      list: () => ([{ id: 'ws-1', title: 'Workspace One', path: '/tmp/one', sessionIds: ['session-1', 'session-3'] }]),
      archivedSessionIds: ['session-3'],
      pinnedSessionIds: [],
    },
    workspaceController: {
      follow: async function* (signal) {
        yield {
          type: 'baseline',
          value: {
            items: [{ workspaceId: 'ws-1', title: 'Workspace One', path: '/tmp/one', sessionIds: ['session-1', 'session-3'] }],
            archivedSessionIds: ['session-3'],
            pinnedSessionIds: [],
          },
        }
        await new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }) })
      },
    },
  }
  const approvalListeners = []
  const ctx = {
    get: (name) => services[name],
    webServer: { getOrigin: () => 'http://127.0.0.1:1' },
    on: (event, listener) => {
      if (event === 'approval/request') approvalListeners.push(listener)
      return () => {
        const index = approvalListeners.indexOf(listener)
        if (index !== -1) approvalListeners.splice(index, 1)
      }
    },
    emitApproval: (request) => {
      const listener = approvalListeners[approvalListeners.length - 1]
      if (listener === undefined) return Promise.resolve('unavailable')
      return listener(request, () => Promise.resolve('human'))
    },
  }
  const skillSource = path.join(dir, 'skill-source.md')
  fs.writeFileSync(skillSource, '---\nname: dsh-session-gateway\ndescription: test skill\n---\n\nbody\n')
  const skillsRoot = path.join(dir, 'skills')
  const skillState = path.join(dir, 'skill-state.json')
  const skill = createSkillInstaller({ sourcePath: skillSource, skillsRoot, statePath: skillState, version: 'test' })
  const tokenFileDir = path.join(dir, 'skill-dir')
  const tokenFile = createTokenFileWriter({ dir: tokenFileDir })
  const gateway = createGateway({ ctx, store, config: {}, version: 'test', mcpPath: '/tmp/gateway-mcp.mjs', skill, tokenFile })
  gateway.start()
  const v1 = http.createServer((req, res) => gateway.v1(req, res))
  const admin = http.createServer((req, res) => gateway.admin(req, res, { principal: { kind: 'owner' } }))
  const [v1Port, adminPort] = await Promise.all([listen(v1), listen(admin)])
  return {
    dir, store, gateway, ctx, skillSource, skillsRoot, skillState, tokenFileDir,
    logs, prompts, autoComplete, nextSeq,
    v1: 'http://127.0.0.1:' + v1Port,
    admin: 'http://127.0.0.1:' + adminPort,
    close: async () => {
      gateway.stop()
      await new Promise((resolve) => v1.close(resolve))
      await new Promise((resolve) => admin.close(resolve))
      store.close()
    },
  }
}

const call = async (base, pathname, { method = 'GET', token, body } = {}) => {
  const response = await fetch(base + pathname, {
    method,
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const json = await response.json().catch(() => ({}))
  return { status: response.status, json }
}

test('v1 rejects missing and invalid tokens', async () => {
  const env = await setup()
  try {
    assert.equal((await call(env.v1, '/me')).status, 401)
    assert.equal((await call(env.v1, '/me', { token: 'dsg_nope' })).status, 401)
  } finally { await env.close() }
})

test('v1 returns the source behind the token', async () => {
  const env = await setup()
  try {
    const created = env.store.createSource({ name: 'Test source', origin: 'thread-9' })
    const response = await call(env.v1, '/me', { token: created.raw })
    assert.equal(response.status, 200)
    assert.equal(response.json.source.name, 'Test source')
    assert.equal(response.json.source.origin, 'thread-9')
    assert.deepEqual(response.json.scopes, created.token.scopes)
  } finally { await env.close() }
})

test('v1 lists only the sessions granted to that source', async () => {
  const env = await setup()
  try {
    const created = env.store.createSource({ name: 'Reader' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const response = await call(env.v1, '/sessions', { token: created.raw })
    assert.equal(response.status, 200)
    assert.equal(response.json.items.length, 1)
    assert.equal(response.json.items[0].sessionId, 'session-1')
    assert.equal(response.json.items[0].title, 'First session')
    assert.equal(response.json.items[0].allowSteer, false)
    assert.equal(response.json.items[0].approvalMode, 'delegated')
    assert.equal(response.json.items[0].maxPendingPerSource, 3)
  } finally { await env.close() }
})

test('two sources never see each other grants', async () => {
  const env = await setup()
  try {
    const a = env.store.createSource({ name: 'A' })
    const b = env.store.createSource({ name: 'B' })
    env.store.addGrant(a.source.id, { sessionId: 'session-1' })
    env.store.addGrant(b.source.id, { sessionId: 'session-2' })

    const fromA = await call(env.v1, '/sessions', { token: a.raw })
    const fromB = await call(env.v1, '/sessions', { token: b.raw })
    assert.deepEqual(fromA.json.items.map((item) => item.sessionId), ['session-1'])
    assert.deepEqual(fromB.json.items.map((item) => item.sessionId), ['session-2'])

    const cross = await call(env.v1, '/sessions/session-2/messages', { method: 'POST', token: a.raw, body: { text: 'hi' } })
    assert.equal(cross.status, 404)
    assert.equal(cross.json.code, 'session-not-authorized')
  } finally { await env.close() }
})

test('v1 enforces scopes and session authorization before dispatch', async () => {
  const env = await setup()
  try {
    const readOnly = env.store.createSource({ name: 'Reader', scopes: ['sessions:read'] })
    env.store.addGrant(readOnly.source.id, { sessionId: 'session-1' })
    const denied = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: readOnly.raw, body: { text: 'hi' } })
    assert.equal(denied.status, 403)

    const sender = env.store.createSource({ name: 'Sender' })
    const unauthorized = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: sender.raw, body: { text: 'hi' } })
    assert.equal(unauthorized.status, 404)

    env.store.addGrant(sender.source.id, { sessionId: 'session-1' })
    const accepted = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: sender.raw, body: { text: 'hi' } })
    assert.equal(accepted.status, 202)
    assert.equal(accepted.json.task.status, 'queued')
  } finally { await env.close() }
})

test('v1 dispatches and settles a queued input from the session log', async () => {
  const env = await setup()
  try {
    const created = env.store.createSource({ name: 'Sender' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })

    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    assert.equal(send.status, 202)
    assert.match(send.json.task.taskId, /^tsk_/)
    assert.equal(send.json.task.status, 'queued')
    assert.equal(env.prompts.length, 1)
    assert.equal(env.prompts[0].requestId, send.json.task.taskId)
    assert.equal(env.prompts[0].sessionId, 'session-1')
    assert.equal(env.prompts[0].mode, 'queue')

    const task = await call(env.v1, '/tasks/' + send.json.task.taskId, { token: created.raw })
    assert.equal(task.status, 200)
    assert.equal(task.json.task.status, 'completed')
    assert.equal(task.json.task.result, 'done')

    const waited = await call(env.v1, '/tasks/' + send.json.task.taskId + '?wait=true&timeoutMs=1000', { token: created.raw })
    assert.equal(waited.status, 200)
    assert.equal(waited.json.task.status, 'completed')
  } finally { await env.close() }
})

test('v1 rejects another source while one source owns the queue', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const a = env.store.createSource({ name: 'Source A', origin: 'thread-a' })
    const b = env.store.createSource({ name: 'Source B' })
    env.store.addGrant(a.source.id, { sessionId: 'session-1' })
    env.store.addGrant(b.source.id, { sessionId: 'session-1' })

    const first = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: a.raw, body: { text: 'from A' } })
    assert.equal(first.status, 202)

    const second = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: b.raw, body: { text: 'from B' } })
    assert.equal(second.status, 409)
    assert.equal(second.json.code, 'session-source-busy')
    assert.equal(second.json.owner.name, 'Source A')
    assert.equal(second.json.owner.origin, 'thread-a')
    assert.equal(second.json.activeTasks, 1)

    const tasks = await call(env.v1, '/tasks/' + first.json.task.taskId, { token: a.raw })
    assert.equal(tasks.json.task.status, 'queued')
  } finally { await env.close() }
})

test('v1 enforces the per-source pending cap', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Capped' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    env.store.updateGrant(created.source.id, 'session-1', { maxPendingPerSource: 1 })

    const first = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'one' } })
    assert.equal(first.status, 202)
    const second = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'two' } })
    assert.equal(second.status, 429)
    assert.equal(second.json.code, 'source-queue-full')
    assert.equal(second.json.limit, 1)
  } finally { await env.close() }
})

test('v1 idempotency key returns the same task', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Idempotent' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })

    const first = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'once', idempotencyKey: 'key-1' } })
    assert.equal(first.status, 202)
    const second = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'ignored', idempotencyKey: 'key-1' } })
    assert.equal(second.status, 200)
    assert.equal(second.json.idempotent, true)
    assert.equal(second.json.task.taskId, first.json.task.taskId)
    assert.equal(env.prompts.length, 1)
  } finally { await env.close() }
})

test('v1 keeps tasks private to the source that dispatched them', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const a = env.store.createSource({ name: 'Owner' })
    const b = env.store.createSource({ name: 'Other' })
    env.store.addGrant(a.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: a.raw, body: { text: 'private' } })
    const peek = await call(env.v1, '/tasks/' + send.json.task.taskId, { token: b.raw })
    assert.equal(peek.status, 404)
  } finally { await env.close() }
})

const runningTask = async (env, source, sessionId = 'session-1') => {
  const send = await call(env.v1, '/sessions/' + sessionId + '/messages', { method: 'POST', token: source.raw, body: { text: 'parent' } })
  assert.equal(send.status, 202)
  const taskId = send.json.task.taskId
  const list = env.logs.get(sessionId)
  const turn = 1
  list.push({ type: 'turn/start', seq: env.nextSeq(), data: { turn } })
  list.push({ type: 'user/message', seq: env.nextSeq(), data: { turn, source: { rpcId: taskId }, message: { role: 'user', content: [] } } })
  const settled = await call(env.v1, '/tasks/' + taskId, { token: source.raw })
  assert.equal(settled.json.task.status, 'running')
  return { taskId, turn }
}

test('v1 injects a steer into a running parent turn', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Steer' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    env.store.updateGrant(created.source.id, 'session-1', { allowSteer: true })
    const parent = await runningTask(env, created)

    const send = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST',
      token: created.raw,
      body: { text: '补充一句', deliver: 'steer', parentTaskId: parent.taskId },
    })
    assert.equal(send.status, 202)
    assert.equal(send.json.task.deliver, 'steer')
    assert.equal(send.json.task.parentTaskId, parent.taskId)
    assert.equal(send.json.task.resultScope, 'parent-task')
    assert.equal(send.json.task.receiptState, 'pending')
    assert.equal(env.prompts[1].mode, 'steer')

    const settled = await call(env.v1, '/tasks/' + send.json.task.taskId, { token: created.raw })
    assert.equal(settled.json.task.status, 'completed')
    assert.equal(settled.json.task.receiptState, 'observed')
    assert.equal(settled.json.task.result, null)

    const parentAfter = await call(env.v1, '/tasks/' + parent.taskId, { token: created.raw })
    assert.equal(parentAfter.json.task.status, 'running')
  } finally { await env.close() }
})

test('steer requires allowSteer and an open parent turn', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Steer guards' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const parent = await runningTask(env, created)

    const disabled = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'x', deliver: 'steer', parentTaskId: parent.taskId },
    })
    assert.equal(disabled.status, 403)
    assert.equal(disabled.json.code, 'steer-disabled')

    env.store.updateGrant(created.source.id, 'session-1', { allowSteer: true })
    const noParent = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'x', deliver: 'steer' } })
    assert.equal(noParent.status, 400)
    assert.equal(noParent.json.code, 'parent-required')

    env.logs.get('session-1').push({ type: 'turn/end', seq: env.nextSeq(), data: { turn: parent.turn, reason: { kind: 'completed' } } })
    const closed = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'x', deliver: 'steer', parentTaskId: parent.taskId },
    })
    assert.equal(closed.status, 409)
    assert.equal(closed.json.code, 'parent-turn-closed')
  } finally { await env.close() }
})

test('delegated approvals list, decide, and resolve the approval waterfall', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Approver' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    await runningTask(env, created)

    const pending = env.ctx.emitApproval({
      callId: 'call-1',
      toolName: 'shell',
      reason: 'run tests',
      agent: { id: 'session-1' },
    })
    const listed = await call(env.v1, '/approvals?state=pending', { token: created.raw })
    assert.equal(listed.status, 200)
    assert.equal(listed.json.items.length, 1)
    const approvalId = listed.json.items[0].approvalId
    assert.equal(listed.json.items[0].toolName, 'shell')

    const decided = await call(env.v1, '/approvals/' + approvalId + '/decide', { method: 'POST', token: created.raw, body: { decision: 'approve' } })
    assert.equal(decided.status, 200)
    assert.equal(decided.json.approval.state, 'decided')
    assert.equal(decided.json.approval.outcome, 'allowed-once')
    assert.equal(await pending, 'allowed-once')

    const again = await call(env.v1, '/approvals/' + approvalId + '/decide', { method: 'POST', token: created.raw, body: { decision: 'reject' } })
    assert.equal(again.status, 409)
    assert.equal(again.json.code, 'approval-not-pending')
  } finally { await env.close() }
})

test('human approval mode falls through to the next answerer', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Human approval' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    env.store.updateGrant(created.source.id, 'session-1', { approvalMode: 'human' })
    await runningTask(env, created)

    const outcome = await env.ctx.emitApproval({
      callId: 'call-human',
      toolName: 'shell',
      reason: 'human decides',
      agent: { id: 'session-1' },
    })
    assert.equal(outcome, 'human')
    const listed = await call(env.v1, '/approvals', { token: created.raw })
    assert.equal(listed.json.items.length, 0)
  } finally { await env.close() }
})

test('task stream emits progress and the final result', { timeout: 10000 }, async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Streamer' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const parent = await runningTask(env, created)
    const list = env.logs.get('session-1')
    list.push({ type: 'assistant/message', seq: env.nextSeq(), data: { turn: parent.turn, step: 1, message: { content: [{ type: 'text', text: 'first' }] } } })
    await call(env.v1, '/tasks/' + parent.taskId, { token: created.raw })

    const response = await fetch(env.v1 + '/tasks/' + parent.taskId + '/stream', { headers: { authorization: 'Bearer ' + created.raw } })
    assert.equal(response.status, 200)
    const textPromise = response.text()
    await new Promise((resolve) => setTimeout(resolve, 300))
    list.push({ type: 'assistant/message', seq: env.nextSeq(), data: { turn: parent.turn, step: 2, message: { content: [{ type: 'text', text: ' second' }] } } })
    await new Promise((resolve) => setTimeout(resolve, 1300))
    list.push({ type: 'turn/end', seq: env.nextSeq(), data: { turn: parent.turn, reason: { kind: 'completed' } } })
    const text = await textPromise
    assert.match(text, /event: status/)
    assert.match(text, /event: progress/)
    assert.match(text, /event: result/)
    assert.match(text, /"result":"first second"/)
  } finally { await env.close() }
})

test('admin lists sessions grouped by workspace and hides archived ones', async () => {
  const env = await setup()
  try {
    const response = await call(env.admin, '/sessions')
    assert.equal(response.status, 200)
    assert.deepEqual(response.json.items.map((item) => item.id).sort(), ['session-1', 'session-4'])
    assert.equal(response.json.groups.length, 2)
    const workspace = response.json.groups.find((group) => group.id === 'ws-1')
    assert.deepEqual(workspace.sessions.map((item) => item.id), ['session-1'])
    const ungrouped = response.json.groups.find((group) => group.ungrouped === true)
    assert.deepEqual(ungrouped.sessions.map((item) => item.id), ['session-4'])
  } finally { await env.close() }
})

test('admin reports status', async () => {
  const env = await setup()
  try {
    const status = await call(env.admin, '/status')
    assert.equal(status.status, 200)
    assert.equal(status.json.ok, true)
    assert.equal(status.json.version, 'test')
    assert.equal(status.json.dir, env.dir)
    assert.equal(status.json.mcpPath, '/tmp/gateway-mcp.mjs')
    assert.equal(status.json.counts.sources, 0)
    assert.equal(status.json.counts.grants, 0)
  } finally { await env.close() }
})

test('admin creates a source and grants sessions per source', async () => {
  const env = await setup()
  try {
    const created = await call(env.admin, '/sources', { method: 'POST', body: { name: 'Codex', origin: 'thread-1' } })
    assert.equal(created.status, 201)
    assert.match(created.json.credential.token, /^dsg_/)
    assert.equal(created.json.source.name, 'Codex')
    assert.deepEqual(created.json.source.grants, [])
    const sourceId = created.json.source.id

    const fileName = created.json.credential.tokenFile.fileName
    assert.match(fileName, /^dsh-gateway-codex-/)
    assert.equal(created.json.source.tokenFile.fileName, fileName)
    assert.equal(
      fs.readFileSync(path.join(env.tokenFileDir, fileName), 'utf8'),
      'export DSH_GATEWAY_TOKEN=' + created.json.credential.token + '\n',
    )

    const granted = await call(env.admin, '/sources/' + sourceId + '/sessions', { method: 'POST', body: { sessionId: 'session-1' } })
    assert.equal(granted.status, 201)
    assert.equal(granted.json.grant.title, 'First session')
    assert.equal(granted.json.grant.maxPendingPerSource, 3)

    const patched = await call(env.admin, '/sources/' + sourceId + '/sessions/session-1', { method: 'PATCH', body: { allowSteer: true, approvalMode: 'human', maxPendingPerSource: 5 } })
    assert.equal(patched.status, 200)
    assert.equal(patched.json.grant.allowSteer, true)
    assert.equal(patched.json.grant.approvalMode, 'human')
    assert.equal(patched.json.grant.maxPendingPerSource, 5)

    const listed = await call(env.admin, '/sources/' + sourceId + '/sessions')
    assert.equal(listed.status, 200)
    assert.equal(listed.json.items.length, 1)
    assert.equal(listed.json.items[0].title, 'First session')

    const sources = await call(env.admin, '/sources')
    assert.equal(sources.json.items[0].grants.length, 1)

    const v1 = await call(env.v1, '/me', { token: created.json.credential.token })
    assert.equal(v1.status, 200)

    await new Promise((resolve) => setTimeout(resolve, 30))
    const connections = await call(env.admin, '/connections')
    assert.ok(connections.json.items.length >= 1)
    assert.equal(connections.json.items[0].sourceId, sourceId)
  } finally { await env.close() }
})

test('token file follows rotation, revocation, and deletion', async () => {
  const env = await setup()
  try {
    const created = await call(env.admin, '/sources', { method: 'POST', body: { name: 'File card' } })
    const sourceId = created.json.source.id
    const fileName = created.json.credential.tokenFile.fileName
    const filePath = path.join(env.tokenFileDir, fileName)
    assert.ok(fs.existsSync(filePath))

    const rotated = await call(env.admin, '/sources/' + sourceId + '/rotate', { method: 'POST', body: {} })
    assert.equal(rotated.json.credential.tokenFile.fileName, fileName)
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'export DSH_GATEWAY_TOKEN=' + rotated.json.credential.token + '\n')

    const listed = await call(env.admin, '/sources')
    assert.equal(listed.json.items[0].tokenFile.fileName, fileName)
    assert.equal(listed.json.items[0].tokenFile.exists, true)

    const revoked = await call(env.admin, '/sources/' + sourceId + '/revoke', { method: 'POST', body: '{}' })
    assert.equal(revoked.json.revoked, true)
    assert.equal(revoked.json.source.tokenFile, null)
    assert.equal(fs.existsSync(filePath), false)

    const reissued = await call(env.admin, '/sources/' + sourceId + '/rotate', { method: 'POST', body: {} })
    assert.equal(reissued.json.credential.tokenFile.fileName, fileName)
    assert.ok(fs.existsSync(filePath))
    const deleted = await call(env.admin, '/sources/' + sourceId, { method: 'DELETE' })
    assert.equal(deleted.status, 200)
    assert.equal(fs.existsSync(filePath), false)
  } finally { await env.close() }
})

test('admin refuses to grant a subagent session', async () => {
  const env = await setup()
  try {
    const created = await call(env.admin, '/sources', { method: 'POST', body: { name: 'Codex' } })
    const response = await call(env.admin, '/sources/' + created.json.source.id + '/sessions', { method: 'POST', body: { sessionId: 'session-2' } })
    assert.equal(response.status, 400)
    assert.equal(response.json.code, 'session-not-exposable')
  } finally { await env.close() }
})

test('admin revokes the active token without deleting the source or grants', async () => {
  const env = await setup()
  try {
    const created = await call(env.admin, '/sources', { method: 'POST', body: { name: 'Revocable' } })
    const sourceId = created.json.source.id
    const token = created.json.credential.token
    await call(env.admin, '/sources/' + sourceId + '/sessions', { method: 'POST', body: { sessionId: 'session-1' } })
    assert.equal((await call(env.v1, '/me', { token })).status, 200)

    const revoked = await call(env.admin, '/sources/' + sourceId + '/revoke', { method: 'POST', body: '{}' })
    assert.equal(revoked.status, 200)
    assert.equal(revoked.json.revoked, true)
    assert.equal((await call(env.v1, '/me', { token })).status, 401)

    const sources = await call(env.admin, '/sources')
    assert.equal(sources.json.items.length, 1)
    assert.equal(sources.json.items[0].activeToken, null)
    assert.equal(sources.json.items[0].grants.length, 1)
  } finally { await env.close() }
})

test('admin installs the bundled agent skill and reports updates', async () => {
  const env = await setup()
  try {
    const before = await call(env.admin, '/skill')
    assert.equal(before.status, 200)
    assert.equal(before.json.installed, false)
    assert.equal(before.json.bundledVersion, 'test')

    const installed = await call(env.admin, '/skill/install', { method: 'POST', body: '{}' })
    assert.equal(installed.status, 200)
    assert.equal(installed.json.installed, true)
    assert.equal(installed.json.installedVersion, 'test')
    assert.equal(installed.json.updateAvailable, false)
    assert.ok(fs.existsSync(path.join(env.skillsRoot, 'dsh-session-gateway', 'SKILL.md')))

    const updater = createSkillInstaller({ sourcePath: env.skillSource, skillsRoot: env.skillsRoot, statePath: env.skillState, version: 'test2' })
    const next = updater.status()
    assert.equal(next.updateAvailable, true)
    assert.equal(next.bundledVersion, 'test2')

    const after = await call(env.admin, '/skill')
    assert.equal(after.json.installed, true)
    assert.equal(after.json.installedVersion, 'test')
  } finally { await env.close() }
})

test('admin returns 404 for unknown endpoints', async () => {
  const env = await setup()
  try {
    const response = await call(env.admin, '/nope')
    assert.equal(response.status, 404)
  } finally { await env.close() }
})
