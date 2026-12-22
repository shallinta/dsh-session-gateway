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

const setup = async (options = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-gw-'))
  const store = createStore({ dir, records: options.records })
  let seq = -1
  const nextSeq = () => (seq += 1)
  const logs = new Map()
  const subscribers = new Map()
  let readSessionCalls = 0
  const emit = (sessionId, event) => {
    for (const push of subscribers.get(sessionId) || []) push(event)
  }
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
      readSession: async (sessionId) => {
        readSessionCalls += 1
        if (options.readSessionThrows) throw new Error('session read failed')
        return { session: { id: sessionId }, events: logs.get(sessionId) || [] }
      },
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
        const before = Array.isArray(list) ? list.length : 0
        if (Array.isArray(list) && request.mode === 'steer') {
          if (options.steerPromptThrows) throw new Error('steer rejected')
          const turn = [...list].reverse().find((event) => event.type === 'turn/start')?.data?.turn ?? 1
          if (options.steerReceiptTurnOffset) {
            list.push({ type: 'turn/end', seq: nextSeq(), data: { turn, reason: { kind: 'completed' } } })
            list.push({ type: 'turn/start', seq: nextSeq(), data: { turn: turn + options.steerReceiptTurnOffset } })
          }
          list.push({ type: 'user/message', seq: nextSeq(), time: Date.now(),
            data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: [{ type: 'text', text: 'steer' }] } })
          for (let index = before; index < list.length; index += 1) emit(request.sessionId, list[index])
          return { accepted: true }
        }
        if (Array.isArray(list) && options.queueInsertThenThrow) {
          list.push({
            type: 'agent/inbox/spliced', seq: nextSeq(), time: Date.now(),
            data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: request.requestId } }] },
          })
          for (let index = before; index < list.length; index += 1) emit(request.sessionId, list[index])
          throw new Error('host rejected after durable enqueue')
        }
        if (autoComplete.value) {
          if (Array.isArray(list)) {
            const turn = list.filter((event) => event.type === 'turn/start').length + 1
            list.push({ type: 'turn/start', seq: nextSeq(), data: { turn } })
            list.push({ type: 'user/message', seq: nextSeq(), data: { role: 'user', source: { kind: 'user', rpcId: request.requestId }, content: [{ type: 'text', text: 'hello' }] } })
            list.push({ type: 'assistant/message', seq: nextSeq(), data: { turn, step: 1, message: { content: [{ type: 'text', text: 'done' }] } } })
            list.push({ type: 'turn/end', seq: nextSeq(), data: { turn, reason: { kind: options.turnError ? 'error' : 'completed' } } })
          }
        }
        if (Array.isArray(list)) for (let index = before; index < list.length; index += 1) emit(request.sessionId, list[index])
        if (options.promptDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, options.promptDelayMs))
        if (options.promptThrowAfterEvents) throw new Error('host rejected after commit')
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
  if (options.events) {
    services.sessionController.state = async () => {
      if (options.stateDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, options.stateDelayMs))
      return { active: options.stateRunning === true, running: options.stateRunning === true, queue: [], cursor: -1 }
    }
    services.sessionController.observeEvent = async function* (request, signal) {
      const sessionId = request.address.sessionId
      const queue = []
      let waiter = null
      const push = (event) => {
        if (waiter !== null) { const wake = waiter; waiter = null; wake(event) }
        else queue.push(event)
      }
      let set = subscribers.get(sessionId)
      if (set === undefined) { set = new Set(); subscribers.set(sessionId, set) }
      set.add(push)
      try {
        if (options.readyGate) await options.readyGate
        yield { type: 'ready' }
        while (!signal.aborted) {
          const event = await new Promise((resolve) => {
            if (queue.length > 0) return resolve(queue.shift())
            const abort = () => resolve(null)
            signal.addEventListener('abort', abort, { once: true })
            waiter = (value) => { signal.removeEventListener('abort', abort); resolve(value) }
          })
          if (signal.aborted || event === null) break
          yield { type: 'event', event }
        }
      } finally {
        set.delete(push)
      }
    }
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
    logs, prompts, autoComplete, nextSeq, readSessionCalls: () => readSessionCalls,
    subscriberCount: (sessionId) => subscribers.get(sessionId)?.size ?? 0,
    emitEvent: (sessionId, type, data = {}) => {
      const event = { type, seq: nextSeq(), data }
      logs.get(sessionId).push(event)
      emit(sessionId, event)
      return event
    },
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

test('event-mode host settles a waiting task without reading session history', async () => {
  const env = await setup({ events: true })
  try {
    const created = env.store.createSource({ name: 'Event host' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const me = await call(env.v1, '/me', { token: created.raw })
    assert.equal(me.json.features.eventFeed, true)
    assert.equal(me.json.features.taskMonitor, 'event')
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    assert.equal(send.status, 202)
    const waited = await call(env.v1, '/tasks/' + send.json.task.taskId + '?wait=true&timeoutMs=2000', { token: created.raw })
    assert.equal(waited.status, 200)
    assert.equal(waited.json.task.status, 'completed')
    assert.equal(waited.json.task.result, 'done')
    assert.equal(env.readSessionCalls(), 0)
  } finally { await env.close() }
})

test('prompt returning cannot overwrite a task already settled by events', async () => {
  const env = await setup({ events: true, promptDelayMs: 80 })
  try {
    const created = env.store.createSource({ name: 'Prompt race' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    assert.equal(send.status, 202)
    assert.equal(send.json.task.status, 'completed')
    assert.equal(send.json.task.result, 'done')
  } finally { await env.close() }
})

test('stopping while dispatch waits for ready does not call prompt', async () => {
  let releaseReady
  const readyGate = new Promise((resolve) => { releaseReady = resolve })
  const env = await setup({ events: true, readyGate })
  try {
    const created = env.store.createSource({ name: 'Stop during ready' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const pending = call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    env.gateway.stop()
    releaseReady()
    const response = await pending
    assert.equal(response.status, 503)
    assert.equal(response.json.code, 'gateway-stopped')
    assert.equal(env.prompts.length, 0)
    assert.equal((await call(env.v1, '/tasks/' + response.json.task.taskId, { token: created.raw })).json.task.status, 'cancelled')
  } finally { await env.close() }
})

test('revoking a grant while a queue task waits for ready cancels dispatch', async () => {
  let releaseReady
  const readyGate = new Promise((resolve) => { releaseReady = resolve })
  const env = await setup({ events: true, readyGate })
  try {
    const created = env.store.createSource({ name: 'Grant revoked during ready' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const sending = call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    env.store.removeGrant(created.source.id, 'session-1')
    releaseReady()
    const sent = await sending
    assert.equal(sent.status, 404)
    assert.equal(sent.json.code, 'session-not-authorized')
    assert.equal(env.prompts.length, 0)
  } finally { await env.close() }
})

test('a task-create persistence failure prevents dispatch', async () => {
  const env = await setup()
  const originalRename = fs.renameSync
  let failed = false
  fs.renameSync = (from, to) => {
    if (!failed && String(to).endsWith('tasks.json')) {
      failed = true
      throw new Error('simulated task create save failure')
    }
    return originalRename(from, to)
  }
  try {
    const created = env.store.createSource({ name: 'Create save failure' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const sent = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    assert.equal(sent.status, 503)
    assert.equal(sent.json.code, 'task-persist-failed')
    assert.equal(env.prompts.length, 0)
  } finally {
    fs.renameSync = originalRename
    await env.close()
  }
})

test('a deliveryPending persistence failure rolls back and prevents dispatch', async () => {
  const env = await setup()
  const originalRename = fs.renameSync
  let tasksRenames = 0
  fs.renameSync = (from, to) => {
    if (String(to).endsWith('tasks.json')) {
      tasksRenames += 1
      if (tasksRenames === 2) throw new Error('simulated deliveryPending save failure')
    }
    return originalRename(from, to)
  }
  try {
    const created = env.store.createSource({ name: 'Pending save failure' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const sent = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    assert.equal(sent.status, 503)
    assert.equal(sent.json.code, 'task-persist-failed')
    assert.equal(env.prompts.length, 0)
  } finally {
    fs.renameSync = originalRename
    await env.close()
  }
})

test('prompt rejection after committed events preserves the completed task', async () => {
  const env = await setup({ events: true, promptDelayMs: 80, promptThrowAfterEvents: true })
  try {
    const created = env.store.createSource({ name: 'Prompt late rejection' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    assert.equal(send.status, 202)
    assert.equal(send.json.task.delivered, true)
    assert.ok(['running', 'completed'].includes(send.json.task.status))
    const waited = await call(env.v1, '/tasks/' + send.json.task.taskId + '?wait=true&timeoutMs=1000', { token: created.raw })
    assert.equal(waited.json.task.status, 'completed')
    assert.equal(waited.json.task.result, 'done')
  } finally { await env.close() }
})

test('prompt rejection immediately after committed events still confirms delivery', async () => {
  const env = await setup({ events: true, promptThrowAfterEvents: true })
  try {
    const created = env.store.createSource({ name: 'Prompt immediate rejection' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    assert.equal(send.status, 202)
    assert.equal(send.json.task.delivered, true)
    assert.ok(['running', 'completed'].includes(send.json.task.status))
    const waited = await call(env.v1, '/tasks/' + send.json.task.taskId + '?wait=true&timeoutMs=1000', { token: created.raw })
    assert.equal(waited.json.task.status, 'completed')
    assert.equal(waited.json.task.result, 'done')
  } finally { await env.close() }
})

test('slow subscription initialization still confirms delivery after prompt rejection', async () => {
  const env = await setup({ events: true, stateDelayMs: 700, promptThrowAfterEvents: true })
  try {
    const created = env.store.createSource({ name: 'Slow init prompt rejection' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    assert.equal(send.status, 202)
    assert.equal(send.json.task.status, 'completed')
    assert.equal(send.json.task.result, 'done')
    assert.equal(send.json.task.delivered, true)
    for (let i = 0; i < 20 && env.subscriberCount('session-1') > 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(env.subscriberCount('session-1'), 0)
  } finally { await env.close() }
})

test('durable inbox insertion after a prompt rejection keeps queued delivery and source exclusivity', async () => {
  const env = await setup({ events: true, queueInsertThenThrow: true })
  try {
    env.autoComplete.value = false
    const first = env.store.createSource({ name: 'Queued evidence A' })
    env.store.addGrant(first.source.id, { sessionId: 'session-1' })
    const second = env.store.createSource({ name: 'Queued evidence B' })
    env.store.addGrant(second.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: first.raw, body: { text: 'hello' } })
    assert.equal(send.status, 202)
    assert.equal(send.json.task.status, 'queued')
    assert.equal(send.json.task.delivered, true)
    const busy = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: second.raw, body: { text: 'blocked' } })
    assert.equal(busy.status, 409)
    assert.equal(busy.json.code, 'session-source-busy')
  } finally { await env.close() }
})

test('durable inbox evidence still wins when the confirmation read fails', async () => {
  const env = await setup({ events: true, stateDelayMs: 700, queueInsertThenThrow: true, readSessionThrows: true })
  try {
    env.autoComplete.value = false
    const first = env.store.createSource({ name: 'Confirm read failure A' })
    env.store.addGrant(first.source.id, { sessionId: 'session-1' })
    const second = env.store.createSource({ name: 'Confirm read failure B' })
    env.store.addGrant(second.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: first.raw, body: { text: 'hello' } })
    assert.equal(send.status, 202)
    assert.equal(send.json.task.status, 'queued')
    assert.equal(send.json.task.delivered, true)
    const busy = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: second.raw, body: { text: 'blocked' } })
    assert.equal(busy.status, 409)
  } finally { await env.close() }
})

test('a claimed execution that ends in turn-error keeps delivered=true', async () => {
  const env = await setup({ promptThrowAfterEvents: true, turnError: true })
  try {
    const created = env.store.createSource({ name: 'Failed claimed execution' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    assert.equal(send.status, 502)
    assert.equal(send.json.task.status, 'failed')
    assert.equal(send.json.task.error, 'turn-error')
    assert.equal(send.json.task.delivered, true)
    assert.equal(send.json.task.turn, 1)
    assert.equal(env.gateway.tasks.get(send.json.task.taskId).deliveryPending, false)
  } finally { await env.close() }
})

test('an older snapshot cannot overwrite a confirmation result', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Snapshot watermark' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const controller = env.ctx.get('sessionController')
    const normalPrompt = controller.prompt
    let promptRequest = null
    let rejectPrompt
    controller.prompt = async (request) => {
      if (request.mode !== 'queue') return normalPrompt(request)
      promptRequest = request
      return await new Promise((resolve, reject) => { rejectPrompt = reject })
    }
    const sending = call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'hello' },
    })
    for (let i = 0; i < 200 && promptRequest === null; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.ok(promptRequest !== null)
    const query = env.ctx.get('sessionQuery')
    const normalRead = query.readSession
    let holdNext = false
    let releaseHeld = null
    query.readSession = async (sessionId) => {
      if (holdNext) {
        holdNext = false
        const events = [...(env.logs.get(sessionId) || [])]
        return await new Promise((resolve) => {
          releaseHeld = () => resolve({ session: { id: sessionId }, events })
        })
      }
      return normalRead(sessionId)
    }
    holdNext = true
    const reading = call(env.v1, '/tasks/' + promptRequest.requestId, { token: created.raw })
    for (let i = 0; i < 200 && releaseHeld === null; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.ok(releaseHeld !== null)
    const taskId = promptRequest.requestId
    env.emitEvent('session-1', 'turn/start', { turn: 1 })
    env.emitEvent('session-1', 'user/message', { turn: 1, source: { rpcId: taskId }, message: { role: 'user', content: [] } })
    env.emitEvent('session-1', 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'done' }] } })
    env.emitEvent('session-1', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    rejectPrompt(new Error('host rejected after commit'))
    const sent = await sending
    assert.equal(sent.status, 202)
    assert.equal(sent.json.task.status, 'completed')
    releaseHeld()
    const read = await reading
    assert.equal(read.json.task.status, 'completed')
  } finally { await env.close() }
})

test('a slow older baseline cannot revert a running confirmation result or its approval', async () => {
  const env = await setup({ events: true, stateRunning: true })
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Baseline versioned running task' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const query = env.ctx.get('sessionQuery')
    const normalRead = query.readSession
    let holdBaseline = true
    let releaseBaseline = null
    query.readSession = async (sessionId) => {
      if (holdBaseline) {
        holdBaseline = false
        const events = [...(env.logs.get(sessionId) || [])]
        return await new Promise((resolve) => {
          releaseBaseline = () => resolve({ session: { id: sessionId }, events })
        })
      }
      return normalRead(sessionId)
    }
    const controller = env.ctx.get('sessionController')
    let promptRequest = null
    let rejectPrompt = null
    controller.prompt = async (request) => {
      promptRequest = request
      await new Promise((resolve, reject) => { rejectPrompt = reject })
    }
    const sending = call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'hello' },
    })
    for (let i = 0; i < 300 && (promptRequest === null || releaseBaseline === null); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.ok(promptRequest !== null && releaseBaseline !== null)
    const taskId = promptRequest.requestId
    env.emitEvent('session-1', 'turn/start', { turn: 1 })
    env.emitEvent('session-1', 'user/message', { turn: 1, source: { rpcId: taskId } })
    rejectPrompt(new Error('host rejected after commit'))
    const sent = await sending
    assert.equal(sent.status, 202)
    assert.equal(sent.json.task.status, 'running')
    const pending = env.ctx.emitApproval({
      callId: 'call-baseline-version', toolName: 'shell', reason: 'run tests', agent: { id: 'session-1' },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal((await call(env.v1, '/approvals?state=pending', { token: created.raw })).json.items.length, 1)
    releaseBaseline()
    await new Promise((resolve) => setTimeout(resolve, 80))
    const after = await call(env.v1, '/tasks/' + taskId, { token: created.raw })
    assert.equal(after.json.task.status, 'running')
    assert.equal((await call(env.v1, '/approvals?state=pending', { token: created.raw })).json.items.length, 1)
    // The pending approval is still controlled by the gateway; close it below.
    void pending
  } finally { await env.close() }
})

test('lagging live frames cannot revert a confirmed running task or supersede its approval', async () => {
  const env = await setup({ events: true })
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Lagging live confirmation' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const controller = env.ctx.get('sessionController')
    const originalObserve = controller.observeEvent
    let releaseEvents
    const eventGate = new Promise((resolve) => { releaseEvents = resolve })
    controller.observeEvent = (request, signal) => {
      const inner = originalObserve(request, signal)
      return (async function* () {
        for await (const frame of inner) {
          if (frame?.type === 'event') await eventGate
          yield frame
        }
      })()
    }
    controller.prompt = async (request) => {
      env.emitEvent('session-1', 'turn/start', { turn: 1 })
      env.emitEvent('session-1', 'user/message', {
        turn: 1, source: { rpcId: request.requestId }, message: { role: 'user', content: [] },
      })
      throw new Error('host rejected after commit')
    }
    const send = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'hello' },
    })
    assert.equal(send.status, 202)
    assert.equal(send.json.task.status, 'running')
    const pending = env.ctx.emitApproval({
      callId: 'call-lagging-live', toolName: 'shell', reason: 'run tests', agent: { id: 'session-1' },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal((await call(env.v1, '/approvals?state=pending', { token: created.raw })).json.items.length, 1)
    releaseEvents()
    await new Promise((resolve) => setTimeout(resolve, 50))
    const after = await call(env.v1, '/tasks/' + send.json.task.taskId, { token: created.raw })
    assert.equal(after.json.task.status, 'running')
    assert.equal((await call(env.v1, '/approvals?state=pending', { token: created.raw })).json.items.length, 1)
    void pending
  } finally { await env.close() }
})

test('terminal task SSE does not subscribe or read history again', { timeout: 5000 }, async () => {
  const env = await setup({ events: true })
  try {
    const created = env.store.createSource({ name: 'Terminal stream' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    assert.equal(send.status, 202)
    const taskId = send.json.task.taskId
    const waited = await call(env.v1, '/tasks/' + taskId + '?wait=true&timeoutMs=2000', { token: created.raw })
    assert.equal(waited.json.task.status, 'completed')
    const before = env.readSessionCalls()
    for (let i = 0; i < 3; i += 1) {
      const response = await fetch(env.v1 + '/tasks/' + taskId + '/stream', { headers: { authorization: 'Bearer ' + created.raw } })
      assert.equal(response.status, 200)
      const text = await response.text()
      assert.match(text, /event: result/)
      assert.match(text, /"result":"done"/)
    }
    assert.equal(env.readSessionCalls(), before)
  } finally { await env.close() }
})

test('old-host wait completes through a catch-up read within its timeout', { timeout: 5000 }, async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Old wait' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    assert.equal(send.status, 202)
    const taskId = send.json.task.taskId
    const pending = call(env.v1, '/tasks/' + taskId + '?wait=true&timeoutMs=1000', { token: created.raw })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const list = env.logs.get('session-1')
    list.push({ type: 'turn/start', seq: env.nextSeq(), data: { turn: 1 } })
    list.push({ type: 'user/message', seq: env.nextSeq(), data: { turn: 1, source: { rpcId: taskId }, message: { role: 'user', content: [] } } })
    list.push({ type: 'assistant/message', seq: env.nextSeq(), data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'done' }] } } })
    list.push({ type: 'turn/end', seq: env.nextSeq(), data: { turn: 1, reason: { kind: 'completed' } } })
    const waited = await pending
    assert.equal(waited.status, 200)
    assert.equal(waited.json.task.status, 'completed')
    assert.equal(waited.json.task.result, 'done')
  } finally { await env.close() }
})

test('old-host wait bypasses the slow-query cooldown at its final catch-up', { timeout: 5000 }, async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Slow old wait' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'hello' } })
    const taskId = send.json.task.taskId
    const query = env.ctx.get('sessionQuery')
    const original = query.readSession
    let calls = 0
    query.readSession = async (sessionId) => {
      calls += 1
      if (calls === 1) await new Promise((resolve) => setTimeout(resolve, 300))
      return original(sessionId)
    }
    const pending = call(env.v1, '/tasks/' + taskId + '?wait=true&timeoutMs=1000', { token: created.raw })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const list = env.logs.get('session-1')
    list.push({ type: 'turn/start', seq: env.nextSeq(), data: { turn: 1 } })
    list.push({ type: 'user/message', seq: env.nextSeq(), data: { turn: 1, source: { rpcId: taskId }, message: { role: 'user', content: [] } } })
    list.push({ type: 'assistant/message', seq: env.nextSeq(), data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'done' }] } } })
    list.push({ type: 'turn/end', seq: env.nextSeq(), data: { turn: 1, reason: { kind: 'completed' } } })
    const waited = await pending
    assert.equal(waited.status, 200)
    assert.equal(waited.json.task.status, 'completed')
    assert.equal(waited.json.task.result, 'done')
    assert.equal(calls, 2)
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
  list.push({ type: 'user/message', seq: env.nextSeq(), data: { role: 'user', source: { kind: 'user', rpcId: taskId }, content: [] } })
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
    const parent = await runningTask(env, created)
    env.store.updateGrant(created.source.id, 'session-1', { allowSteer: true })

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

test('a rejected steer prompt is not reported as a delivered receipt', async () => {
  const env = await setup({ steerPromptThrows: true })
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Rejected steer' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const parent = await runningTask(env, created)
    env.store.updateGrant(created.source.id, 'session-1', { allowSteer: true })
    const send = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'x', deliver: 'steer', parentTaskId: parent.taskId },
    })
    assert.equal(send.status, 502)
    assert.equal(send.json.task.status, 'failed')
    assert.notEqual(send.json.task.delivered, true)
    assert.equal(send.json.task.receiptState, 'unconfirmed')
  } finally { await env.close() }
})

test('a steer receipt observed in the next turn is not accepted', async () => {
  const env = await setup({ steerReceiptTurnOffset: 1 })
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Next turn steer' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const parent = await runningTask(env, created)
    env.store.updateGrant(created.source.id, 'session-1', { allowSteer: true })
    const send = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'x', deliver: 'steer', parentTaskId: parent.taskId },
    })
    assert.equal(send.status, 202)
    const settled = await call(env.v1, '/tasks/' + send.json.task.taskId, { token: created.raw })
    assert.equal(settled.json.task.status, 'failed')
    assert.equal(settled.json.task.receiptState, 'unconfirmed')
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

test('event-driven running task can use delegated approval', async () => {
  const env = await setup({ events: true, records: false })
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Event approver' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'parent' } })
    const taskId = send.json.task.taskId
    env.emitEvent('session-1', 'turn/start', { turn: 1 })
    env.emitEvent('session-1', 'user/message', { role: 'user', source: { kind: 'user', rpcId: taskId } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const settled = await call(env.v1, '/tasks/' + taskId, { token: created.raw })
    assert.equal(settled.json.task.status, 'running')

    const pending = env.ctx.emitApproval({ callId: 'call-event', toolName: 'shell', reason: 'run tests', agent: { id: 'session-1' } })
    const listed = await call(env.v1, '/approvals?state=pending', { token: created.raw })
    assert.equal(listed.json.items.length, 1)
    const approvalId = listed.json.items[0].approvalId
    const decided = await call(env.v1, '/approvals/' + approvalId + '/decide', { method: 'POST', token: created.raw, body: { decision: 'approve' } })
    assert.equal(decided.status, 200)
    assert.equal(await pending, 'allowed-once')
  } finally { await env.close() }
})

test('finishing a task cancels its pending approval and returns it to the human chain', async () => {
  const env = await setup({ events: true })
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Closing approver' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'parent' } })
    const taskId = send.json.task.taskId
    env.emitEvent('session-1', 'turn/start', { turn: 1 })
    env.emitEvent('session-1', 'user/message', { turn: 1, source: { rpcId: taskId } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const pending = env.ctx.emitApproval({ callId: 'call-close', toolName: 'shell', reason: 'run tests', agent: { id: 'session-1' } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal((await call(env.v1, '/approvals?state=pending', { token: created.raw })).json.items.length, 1)
    env.emitEvent('session-1', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    assert.equal(await pending, 'human')
    assert.equal((await call(env.v1, '/approvals?state=pending', { token: created.raw })).json.items.length, 0)
    assert.equal((await call(env.v1, '/approvals?state=cancelled', { token: created.raw })).json.items.length, 1)
    const finished = await call(env.v1, '/tasks/' + taskId, { token: created.raw })
    assert.equal(finished.json.task.status, 'completed')
    assert.equal(finished.json.task.approval.state, 'cancelled')
  } finally { await env.close() }
})

test('an approval does not revive after a task reverts to queued and then running', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Reverted approver' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const parent = await runningTask(env, created)
    const pending = env.ctx.emitApproval({ callId: 'call-revert', toolName: 'shell', reason: 'run tests', agent: { id: 'session-1' } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const pendingList = await call(env.v1, '/approvals?state=pending', { token: created.raw })
    assert.equal(pendingList.json.items.length, 1)
    const approvalId = pendingList.json.items[0].approvalId

    const queuedPatch = env.gateway.tasks.updateChecked(parent.taskId, { status: 'queued' })
    assert.equal(queuedPatch.ok, true)
    assert.equal(env.gateway.tasks.get(parent.taskId).status, 'queued')
    assert.equal(await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve('timeout'), 500))]), 'human')

    const runningPatch = env.gateway.tasks.updateChecked(parent.taskId, { status: 'running' })
    assert.equal(runningPatch.ok, true)
    assert.equal(env.gateway.tasks.get(parent.taskId).status, 'running')
    assert.equal((await call(env.v1, '/approvals?state=pending', { token: created.raw })).json.items.length, 0)
    const decided = await call(env.v1, '/approvals/' + approvalId + '/decide', { method: 'POST', token: created.raw, body: { decision: 'approve' } })
    assert.equal(decided.status, 409)
    assert.equal(decided.json.code, 'approval-not-pending')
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

test('event-mode task stream wakes on events without reading history', { timeout: 10000 }, async () => {
  const env = await setup({ events: true })
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Event stream' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = await call(env.v1, '/sessions/session-1/messages', { method: 'POST', token: created.raw, body: { text: 'stream' } })
    assert.equal(send.status, 202)
    const taskId = send.json.task.taskId
    env.emitEvent('session-1', 'turn/start', { turn: 1 })
    env.emitEvent('session-1', 'user/message', { turn: 1, source: { rpcId: taskId } })
    await new Promise((resolve) => setTimeout(resolve, 50))

    const response = await fetch(env.v1 + '/tasks/' + taskId + '/stream', { headers: { authorization: 'Bearer ' + created.raw } })
    assert.equal(response.status, 200)
    const textPromise = response.text()
    await new Promise((resolve) => setTimeout(resolve, 50))
    env.emitEvent('session-1', 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'first' }] } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    env.emitEvent('session-1', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    const text = await textPromise
    assert.match(text, /event: progress/)
    assert.match(text, /event: result/)
    assert.match(text, /"result":"first"/)
    assert.equal(env.readSessionCalls(), 0)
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

test('only next-turn requests explicitly cancelled in the inbox leave the queue', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const source = env.store.createSource({ name: 'Queue owner' })
    env.store.addGrant(source.source.id, { sessionId: 'session-1' })
    const send = async () => {
      const response = await call(env.v1, '/sessions/session-1/messages', {
        method: 'POST', token: source.raw, body: { text: 'queued' },
      })
      assert.equal(response.status, 202)
      return response.json.task.taskId
    }
    const [first, second, claimed] = [await send(), await send(), await send()]
    const log = env.logs.get('session-1')
    const splice = (start, removedCount, ids, outcome, target = 'next-turn') => log.push({
      type: 'agent/inbox/spliced', seq: env.nextSeq(),
      data: { target, start, removedCount, inserted: ids.map(rpcId => ({ source: { rpcId } })), outcome },
    })
    splice(0, 0, [first])
    splice(1, 0, [second])
    splice(0, 0, [claimed])
    splice(0, 1, [], 'canceled', 'next-step')
    splice(0, 1, [])
    splice(0, 2, [], 'canceled')
    const lookup = async (id) => (await call(env.v1, '/tasks/' + id, { token: source.raw })).json.task
    for (const id of [first, second]) {
      const result = await lookup(id)
      assert.equal(result.status, 'cancelled')
      assert.equal(result.error, 'inbox-canceled')
      assert.equal(result.delivered, true)
    }
    assert.equal((await lookup(claimed)).status, 'queued')
    log.push(
      { type: 'turn/start', seq: env.nextSeq(), data: { turn: 1 } },
      { type: 'user/message', seq: env.nextSeq(), data: { source: { rpcId: claimed } } },
      { type: 'turn/end', seq: env.nextSeq(), data: { turn: 1, reason: { kind: 'completed' } } },
    )
    assert.equal((await lookup(claimed)).status, 'completed')
    assert.equal(env.prompts.length, 3)
  } finally { await env.close() }
})

test('after a task save failure, health and mutations report the global write stop', async () => {
  const env = await setup()
  const originalRename = fs.renameSync
  let failNext = true
  fs.renameSync = (from, to) => {
    if (failNext && String(to).endsWith('tasks.json')) {
      failNext = false
      throw new Error('simulated first task save failure')
    }
    return originalRename(from, to)
  }
  try {
    const created = env.store.createSource({ name: 'Write stop visibility' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const failed = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'hello' },
    })
    assert.equal(failed.status, 503)
    assert.equal(env.prompts.length, 0)
    const health = await call(env.v1, '/health', { token: created.raw })
    assert.equal(health.status, 503)
    assert.equal(health.json.ok, false)
    assert.equal(health.json.taskWrites.stopped, true)
    const blocked = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'again' },
    })
    assert.equal(blocked.status, 503)
    assert.equal(blocked.json.code, 'task-write-stopped')
    assert.equal(env.prompts.length, 0)
  } finally {
    fs.renameSync = originalRename
    await env.close()
  }
})

test('a confirming dispatch blocks both foreign and same-source queue input until it is confirmed', async () => {
  const env = await setup({ promptDelayMs: 100 })
  try {
    const first = env.store.createSource({ name: 'First source' })
    const second = env.store.createSource({ name: 'Second source' })
    for (const source of [first, second]) env.store.addGrant(source.source.id, { sessionId: 'session-1' })
    const sending = call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: first.raw, body: { text: 'first' },
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    const blockedSame = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: first.raw, body: { text: 'same source while uncertain' },
    })
    assert.equal(blockedSame.status, 409)
    assert.equal(blockedSame.json.code, 'session-delivery-unconfirmed')
    const blockedForeign = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: second.raw, body: { text: 'foreign while uncertain' },
    })
    assert.equal(blockedForeign.status, 409)
    assert.equal(blockedForeign.json.code, 'session-delivery-unconfirmed')
    const accepted = await sending
    assert.equal(accepted.status, 202)
    assert.equal(env.prompts.length, 1)
  } finally { await env.close() }
})

test('admin can release an admission hold only by task id', async () => {
  const env = await setup()
  try {
    env.gateway.tasks.createChecked({ taskId: 'tsk_hold', sourceId: 'src-hold', sessionId: 'session-1' })
    env.gateway.tasks.updateChecked('tsk_hold', { status: 'unknown', admissionHold: true, admissionActive: true })
    const blocked = await call(env.admin, '/tasks/tsk_hold/release-admission', { method: 'POST', body: {} })
    assert.equal(blocked.status, 200)
    assert.equal(env.gateway.tasks.get('tsk_hold').admissionHold, false)
    assert.equal(env.gateway.tasks.get('tsk_hold').admissionActive, false)
    const again = await call(env.admin, '/tasks/tsk_hold/release-admission', { method: 'POST', body: {} })
    assert.equal(again.status, 409)
    assert.equal(again.json.code, 'no-admission-hold')
    env.gateway.tasks.createChecked({ taskId: 'tsk_active_only', sourceId: 'src-hold', sessionId: 'session-1' })
    env.gateway.tasks.updateChecked('tsk_active_only', { status: 'unknown', admissionActive: true })
    const activeOnly = await call(env.admin, '/tasks/tsk_active_only/release-admission', { method: 'POST', body: {} })
    assert.equal(activeOnly.status, 200)
    assert.equal(env.gateway.tasks.get('tsk_active_only').admissionActive, false)
  } finally { await env.close() }
})

test('an unconfirmed prompt transport failure becomes unknown with an admission hold', async () => {
  const env = await setup({ readSessionThrows: true })
  try {
    const a = env.store.createSource({ name: 'Timeout source A' })
    const b = env.store.createSource({ name: 'Timeout source B' })
    for (const source of [a, b]) env.store.addGrant(source.source.id, { sessionId: 'session-1' })
    env.ctx.get('sessionController').prompt = async () => { throw new Error('transport timeout') }
    const sent = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: a.raw, body: { text: 'hello' },
    })
    assert.equal(sent.status, 502)
    assert.equal(sent.json.task.status, 'unknown')
    assert.equal(sent.json.task.resend, false)
    assert.equal(env.gateway.tasks.get(sent.json.task.taskId).admissionHold, true)
    const blocked = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: b.raw, body: { text: 'later' },
    })
    assert.equal(blocked.status, 409)
    assert.equal(blocked.json.code, 'session-delivery-unconfirmed')
  } finally { await env.close() }
})

test('two same-source requests waiting for ready cannot both enter confirming', async () => {
  let releaseReady
  const readyGate = new Promise((resolve) => { releaseReady = resolve })
  const env = await setup({ readyGate, promptDelayMs: 100, events: true })
  try {
    const created = env.store.createSource({ name: 'Two racing sends' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const send = (text) => call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text },
    })
    const first = send('first')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const second = send('second')
    await new Promise((resolve) => setTimeout(resolve, 20))
    releaseReady()
    const results = await Promise.all([first, second])
    const statuses = results.map((r) => r.status).sort((a, b) => a - b)
    assert.deepEqual(statuses, [202, 409])
    const rejected = results.find((r) => r.status === 409)
    assert.equal(rejected.json.code, 'session-delivery-unconfirmed')
  } finally { await env.close() }
})

test('idempotent lookup precedes steer admission checks and can return a held task', async () => {
  const env = await setup()
  try {
    const created = env.store.createSource({ name: 'Idempotent lookup' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    env.gateway.tasks.createChecked({ taskId: 'tsk_idem', sourceId: created.source.id, sessionId: 'session-1', idempotencyKey: 'same-key' })
    env.gateway.tasks.updateChecked('tsk_idem', { status: 'unknown', admissionHold: true, deliver: 'steer', parentTaskId: 'missing' })
    const retried = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw,
      body: { text: 'again', deliver: 'steer', parentTaskId: 'missing', idempotencyKey: 'same-key' },
    })
    assert.equal(retried.status, 200)
    assert.equal(retried.json.idempotent, true)
    assert.equal(retried.json.task.taskId, 'tsk_idem')
    assert.equal(env.prompts.length, 0)
  } finally { await env.close() }
})


test('explicit queue remains independent with allowSteer and a running parent', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Explicit queue' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const parent = await runningTask(env, created)
    env.store.updateGrant(created.source.id, 'session-1', { allowSteer: true })
    const queued = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'independent', deliver: 'queue' },
    })
    assert.equal(queued.status, 202)
    assert.equal(queued.json.task.deliver, 'queue')
    assert.notEqual(queued.json.task.taskId, parent.taskId)
    assert.deepEqual(env.prompts.map(p => p.mode), ['queue', 'queue'])
  } finally { await env.close() }
})

test('approval invalidation from a queued intermediate inside one batch is persisted and not revived', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const created = env.store.createSource({ name: 'Transient queue approval' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const parent = await runningTask(env, created)
    const pending = env.ctx.emitApproval({ callId: 'call-transient-queue', toolName: 'shell', reason: 'run tests', agent: { id: 'session-1' } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const approvalId = (await call(env.v1, '/approvals?state=pending', { token: created.raw })).json.items[0].approvalId
    const outcome = env.gateway.tasks.commitBatch({ updates: [
      { taskId: parent.taskId, patch: { status: 'queued' } },
      { taskId: parent.taskId, patch: { status: 'running' } },
    ] })
    assert.equal(outcome.ok, true)
    assert.equal(env.gateway.tasks.get(parent.taskId).status, 'running')
    assert.equal(env.gateway.tasks.get(parent.taskId).approval.state, 'superseded')
    assert.equal(await Promise.race([pending, new Promise((resolve) => setTimeout(() => resolve('timeout'), 500))]), 'human')
    assert.equal((await call(env.v1, '/approvals?state=pending', { token: created.raw })).json.items.length, 0)
    const decided = await call(env.v1, '/approvals/' + approvalId + '/decide', { method: 'POST', token: created.raw, body: { decision: 'approve' } })
    assert.equal(decided.status, 409)
  } finally { await env.close() }
})

test('enabling allowSteer while waiting for ready still permits the initial queue send', async () => {
  let releaseReady
  const readyGate = new Promise((resolve) => { releaseReady = resolve })
  const env = await setup({ readyGate, events: true })
  try {
    const created = env.store.createSource({ name: 'Auth flip while ready' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    const sending = call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'start a new turn' },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    env.store.updateGrant(created.source.id, 'session-1', { allowSteer: true })
    releaseReady()
    const response = await sending
    assert.equal(response.status, 202)
    assert.equal(response.json.task.deliver, 'queue')
    assert.deepEqual(env.prompts.map(p => p.mode), ['queue'])
  } finally { await env.close() }
})

test('an idempotency key cannot return a task from another session', async () => {
  const env = await setup()
  try {
    const created = env.store.createSource({ name: 'Cross-session key' })
    env.store.addGrant(created.source.id, { sessionId: 'session-1' })
    env.store.addGrant(created.source.id, { sessionId: 'session-2' })
    env.gateway.tasks.createChecked({ taskId: 'tsk_other_session', sourceId: created.source.id, sessionId: 'session-2', idempotencyKey: 'same-key' })
    const conflict = await call(env.v1, '/sessions/session-1/messages', {
      method: 'POST', token: created.raw, body: { text: 'x', idempotencyKey: 'same-key' },
    })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.json.code, 'idempotency-key-conflict')
    assert.equal(env.prompts.length, 0)
  } finally { await env.close() }
})

test('without records, native DSH events settle steer and the parent independently', async () => {
  const env = await setup({ events: true, records: false })
  try {
    env.autoComplete.value = false
    const { source, raw: token } = env.store.createSource({ name: 'No records' })
    env.store.addGrant(source.id, { sessionId: 'session-1' })
    const send = body => call(env.v1, '/sessions/session-1/messages', { method: 'POST', token, body })
    const parent = (await send({ text: 'parent' })).json.task
    env.emitEvent('session-1', 'turn/start', { turn: 7 })
    env.emitEvent('session-1', 'user/message', { role: 'user', source: { kind: 'user', rpcId: parent.taskId } })
    const running = await call(env.v1, '/tasks/' + parent.taskId, { token })
    assert.equal(running.json.task.status, 'running')
    env.store.updateGrant(source.id, 'session-1', { allowSteer: true })
    const sent = await send({ text: 'continue', deliver: 'steer', parentTaskId: parent.taskId })
    assert.equal(sent.status, 202)
    const wait = id => call(env.v1, '/tasks/' + id + '?wait=true&timeoutMs=1000', { token })
    const receipt = (await wait(sent.json.task.taskId)).json.task
    assert.equal(receipt.receiptState, 'observed')
    assert.equal(receipt.observedTurn, 7)
    env.emitEvent('session-1', 'assistant/message', { turn: 7, message: { content: [{ type: 'text', text: 'done' }] } })
    env.emitEvent('session-1', 'turn/end', { turn: 7, reason: { kind: 'completed' } })
    assert.equal((await wait(parent.taskId)).json.task.result, 'done')
    assert.equal(env.prompts.length, 2)
    assert.deepEqual((await call(env.admin, '/connections')).json.items, [])
    assert.deepEqual((await call(env.admin, '/audit')).json.items, [])
    assert.equal(fs.existsSync(env.store.paths.connectionsPath), false)
    assert.equal(fs.existsSync(env.store.paths.auditPath), false)
  } finally { await env.close() }
})

for (const events of [true, false]) {
  test('auto sends queue, steer, queue across an open turn/retry (' + (events ? 'events' : 'polling') + ')', async () => {
    const env = await setup({ events })
    try {
      env.autoComplete.value = false
      const { source, raw: token } = env.store.createSource({ name: 'Auto' })
      env.store.addGrant(source.id, { sessionId: 'session-1' })
      env.store.updateGrant(source.id, 'session-1', { allowSteer: true })
      const send = body => call(env.v1, '/sessions/session-1/messages', { method: 'POST', token, body })
      const start = { text: 'start', idempotencyKey: 'start' }
      const first = await send(start)
      assert.equal(first.status, 202)
      assert.equal(first.json.task.deliver, 'queue')
      const parent = first.json.task.taskId
      env.emitEvent('session-1', 'turn/start', { turn: 7 })
      env.emitEvent('session-1', 'user/message', { source: { kind: 'user', rpcId: parent } })
      assert.equal((await send(start)).json.task.taskId, parent)
      const supplement = { text: 'additional context', idempotencyKey: 'extra' }
      const second = await send(supplement)
      assert.equal(second.status, 202)
      assert.equal(second.json.task.deliver, 'steer')
      assert.equal(second.json.task.parentTaskId, parent)
      assert.equal(second.json.task.parentTurn, 7)
      env.emitEvent('session-1', 'turn/end', { turn: 7, reason: { kind: 'completed' } })
      assert.equal((await send(supplement)).json.task.taskId, second.json.task.taskId)
      const third = await send({ text: 'next', deliver: 'auto' })
      assert.equal(third.status, 202)
      assert.equal(third.json.task.deliver, 'queue')
      assert.deepEqual(env.prompts.map(p => p.mode), ['queue', 'steer', 'queue'])
    } finally { await env.close() }
  })
}

test('auto preserves source isolation and only steers when permitted', async () => {
  const env = await setup()
  try {
    env.autoComplete.value = false
    const a = env.store.createSource({ name: 'A' })
    const b = env.store.createSource({ name: 'B' })
    for (const owner of [a, b]) env.store.addGrant(owner.source.id, { sessionId: 'session-1' })
    env.store.updateGrant(b.source.id, 'session-1', { allowSteer: true })
    await runningTask(env, a)
    const send = token => call(env.v1, '/sessions/session-1/messages', { method: 'POST', token, body: { text: 'follow up' } })
    const foreign = await send(b.raw)
    assert.equal(foreign.status, 409)
    assert.equal(foreign.json.code, 'session-source-busy')
    assert.equal((await send(a.raw)).json.task.deliver, 'queue')
    assert.deepEqual(env.prompts.map(p => p.mode), ['queue', 'queue'])
  } finally { await env.close() }
})
