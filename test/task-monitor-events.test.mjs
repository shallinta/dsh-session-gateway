import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import test from 'node:test'
import { createTaskMonitor, inboxCancelled } from '../lib/task-monitor.js'
import { createTaskChangeHub } from '../lib/task-events.js'

const now = () => Date.now()
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'unknown'])

const makeTasks = (initial = []) => {
  const rows = new Map(initial.map((task) => [task.taskId, { ...task }]))
  const board = {
    rows,
    active(sessionId) {
      return [...rows.values()].filter((task) => task.sessionId === sessionId && !TERMINAL.has(task.status)).map((task) => ({ ...task }))
    },
    activeAll() {
      return [...rows.values()].filter((task) => !TERMINAL.has(task.status)).map((task) => ({ ...task }))
    },
    get(taskId) {
      const task = rows.get(taskId)
      return task === undefined ? null : { ...task }
    },
    update(taskId, patch) {
      const task = rows.get(taskId)
      if (task === undefined) return null
      Object.assign(task, patch, { updatedAt: now() })
      return { ...task }
    },
  }
  return board
}

const queueTask = (overrides = {}) => ({
  taskId: 'tsk_a', sessionId: 's', status: 'queued', deliver: 'queue', delivered: true,
  createdAt: now(), updatedAt: now(), ...overrides,
})

const makeHub = (state = null, options = {}) => {
  const subscriptions = []
  const controller = () => ({
    state: state ?? (async () => ({ active: false, running: false, queue: [], cursor: -1 })),
    observeEvent: (request, signal) => {
      const sub = { request, signal, queued: [], waiters: [], ended: false, error: null }
      sub.push = (event) => {
        if (sub.waiters.length > 0) sub.waiters.shift()(event)
        else sub.queued.push(event)
      }
      sub.end = (error = null) => {
        if (sub.ended) return
        sub.ended = true
        sub.error = error
        for (const waiter of sub.waiters.splice(0)) waiter(null)
      }
      sub.iterable = {
        async *[Symbol.asyncIterator]() {
          const abort = () => {
            sub.ended = true
            for (const waiter of sub.waiters.splice(0)) waiter(null)
          }
          if (!options.ignoreAbort) {
            if (signal.aborted) return
            signal.addEventListener('abort', abort, { once: true })
          }
          yield { type: 'ready' }
          try {
            while (true) {
              const event = await new Promise((resolve) => {
                if (sub.queued.length > 0) resolve(sub.queued.shift())
                else if (sub.ended) resolve(null)
                else sub.waiters.push(resolve)
              })
              if (event === null) {
                if (sub.error !== null) throw sub.error
                break
              }
              yield { type: 'event', event }
            }
          } finally {
            if (!options.ignoreAbort) signal.removeEventListener('abort', abort)
          }
        },
      }
      subscriptions.push(sub)
      return sub.iterable
    },
  })
  return { controller, subscriptions }
}

const event = (seq, type, data = {}) => ({ seq, type, time: now(), data })
const fullLog = events => [event(0, 'session/end-seed'), ...events]
const failReconcile = () => { throw new Error('event mode must not use full reconciliation') }

test('event subscription settles a task without a full read and releases the last listener', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let reads = 0
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { reads += 1; throw Error('unexpected full read') } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  assert.equal(hub.subscriptions.length, 1)
  assert.equal(reads, 0)

  const sub = hub.subscriptions[0]
  sub.push(event(1, 'turn/start', { turn: 1 }))
  sub.push(event(2, 'user/message', { source: { rpcId: 'tsk_a' } }))
  sub.push(event(3, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'hello' }] } }))
  sub.push(event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))
  for (let i = 0; i < 8; i += 1) await flush()

  assert.equal(tasks.get('tsk_a').status, 'completed')
  assert.equal(tasks.get('tsk_a').result, 'hello')
  assert.equal(reads, 0)
  assert.equal(sub.signal.aborted, true)
})

test('baseline cursor and the live subscription share a race-safe order', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let reads = 0
  const baseline = [event(1, 'turn/start', { turn: 1 }), event(2, 'user/message', { source: { rpcId: 'tsk_a' } })]
  let resolveBaseline
  const query = () => ({
    observeSession: async () => {
      reads += 1
      await new Promise((resolve) => { resolveBaseline = resolve })
      return {
        cursor: 2,
        data: { readEvents: async () => fullLog(baseline) },
        [Symbol.dispose]() {},
      }
    },
    readSession: () => { throw Error('unexpected full read') },
  })
  const monitor = createTaskMonitor({ query, controller: hub.controller, tasks, reconcile: failReconcile })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: true })
  const sub = hub.subscriptions[0]
  // These arrive while the baseline observation is still open.  seq 2 is a
  // duplicate, seq 3 and 4 are the live continuation.
  sub.push(event(2, 'user/message', { source: { rpcId: 'tsk_a' } }))
  sub.push(event(3, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'live' }] } }))
  sub.push(event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))
  for (let i = 0; i < 10 && typeof resolveBaseline !== 'function'; i += 1) await flush()
  resolveBaseline()
  for (let i = 0; i < 12; i += 1) await flush()
  assert.equal(reads, 1)
  assert.equal(tasks.get('tsk_a').status, 'completed')
  assert.equal(tasks.get('tsk_a').result, 'live')
})

test('state.running forces a baseline before binding an already open local turn', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub(async () => ({ active: true, running: true, queue: [] }))
  let reads = 0
  const baseline = [event(1, 'turn/start', { turn: 7 })]
  const query = () => ({
    observeSession: async () => {
      reads += 1
      return { cursor: 1, data: { readEvents: async () => fullLog(baseline) }, [Symbol.dispose]() {} }
    },
    readSession: () => { throw Error('unexpected raw read') },
  })
  const monitor = createTaskMonitor({ query, controller: hub.controller, tasks, reconcile: failReconcile })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  for (let i = 0; i < 12 && reads === 0; i += 1) await flush()
  assert.equal(reads, 1)
  const sub = hub.subscriptions[0]
  sub.push(event(2, 'user/message', { source: { rpcId: 'tsk_a' } }))
  sub.push(event(3, 'assistant/message', { turn: 7, message: { content: [{ type: 'text', text: 'correct' }] } }))
  sub.push(event(4, 'turn/end', { turn: 7, reason: { kind: 'completed' } }))
  for (let i = 0; i < 12; i += 1) await flush()
  assert.equal(tasks.get('tsk_a').status, 'completed')
  assert.equal(tasks.get('tsk_a').turn, 7)
  assert.equal(tasks.get('tsk_a').result, 'correct')
})

test('a disconnect reconnects with a baseline and recovers the missed end', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let reads = 0
  const full = [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'user/message', { source: { rpcId: 'tsk_a' } }),
    event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const query = () => ({
    observeSession: async () => {
      reads += 1
      return { cursor: 3, data: { readEvents: async () => fullLog(full) }, [Symbol.dispose]() {} }
    },
    readSession: () => { throw Error('unexpected legacy read') },
  })
  const monitor = createTaskMonitor({ query, controller: hub.controller, tasks, reconcile: failReconcile })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const first = hub.subscriptions[0]
  first.push(event(1, 'turn/start', { turn: 1 }))
  first.push(event(2, 'user/message', { source: { rpcId: 'tsk_a' } }))
  await flush()
  assert.equal(tasks.get('tsk_a').status, 'running')
  first.end(new Error('physical disconnect'))
  await new Promise((resolve) => setTimeout(resolve, 1_300))
  for (let i = 0; i < 10; i += 1) await flush()
  assert.equal(reads, 1)
  assert.equal(hub.subscriptions.length, 2)
  assert.equal(tasks.get('tsk_a').status, 'completed')
})

test('a sequence gap reconnects instead of applying out of order', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let reads = 0
  const full = [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'user/message', { source: { rpcId: 'tsk_a' } }),
    event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const query = () => ({
    observeSession: async () => {
      reads += 1
      return { cursor: 3, data: { readEvents: async () => fullLog(full) }, [Symbol.dispose]() {} }
    },
    readSession: () => { throw Error('unexpected legacy read') },
  })
  const monitor = createTaskMonitor({ query, controller: hub.controller, tasks, reconcile: failReconcile })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const first = hub.subscriptions[0]
  first.push(event(1, 'turn/start', { turn: 1 }))
  first.push(event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))
  await new Promise((resolve) => setTimeout(resolve, 1_300))
  for (let i = 0; i < 10; i += 1) await flush()
  assert.equal(reads, 1)
  assert.equal(hub.subscriptions.length, 2)
  assert.equal(first.signal.aborted, true)
  assert.equal(tasks.get('tsk_a').status, 'completed')
})

test('a confirmed empty baseline detects the first sequence gap', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let reads = 0
  const query = () => ({
    observeSession: async () => {
      reads += 1
      return { cursor: -1, data: { readEvents: async () => [] }, [Symbol.dispose]() {} }
    },
    readSession: () => { throw Error('unexpected raw read') },
  })
  const monitor = createTaskMonitor({
    query, controller: hub.controller, tasks, reconcile: failReconcile, retryBaseMs: 10,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: true })
  for (let i = 0; i < 8; i += 1) await flush()
  assert.equal(reads, 1)
  const first = hub.subscriptions[0]
  first.push(event(1, 'turn/start', { turn: 1 }))
  await new Promise((resolve) => setTimeout(resolve, 80))
  for (let i = 0; i < 8; i += 1) await flush()
  assert.ok(reads >= 2)
  assert.equal(hub.subscriptions.length, 2)
  assert.equal(first.signal.aborted, true)
})

test('a buffered reinsert is applied before a baseline cancellation is committed', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let resolveBaseline
  const baseline = [
    event(1, 'agent/inbox/spliced', {
      target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
    }),
    event(2, 'agent/inbox/spliced', {
      target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
    }),
  ]
  baseline[1].time = now() - 2000
  const query = () => ({
    observeSession: async () => {
      await new Promise((resolve) => { resolveBaseline = resolve })
      return { cursor: 2, data: { readEvents: async () => fullLog(baseline) }, [Symbol.dispose]() {} }
    },
    readSession: () => { throw Error('unexpected raw read') },
  })
  const monitor = createTaskMonitor({ query, controller: hub.controller, tasks, reconcile: failReconcile })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: true })
  const sub = hub.subscriptions[0]
  sub.push(event(3, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
  }))
  for (let i = 0; i < 10 && typeof resolveBaseline !== 'function'; i += 1) await flush()
  resolveBaseline()
  for (let i = 0; i < 12; i += 1) await flush()
  assert.equal(tasks.get('tsk_a').status, 'queued')
  assert.equal(tasks.get('tsk_a').error, undefined)
})

test('a disconnect discards the old cancellation timer before the reinsert baseline', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let reads = 0
  const insert = event(1, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
  })
  const cancel = event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
  })
  const reinsert = event(3, 'agent/inbox/spliced', {
    target: 'next-step', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
  })
  const query = () => ({
    observeSession: async () => {
      reads += 1
      return { cursor: 3, data: { readEvents: async () => fullLog([insert, cancel, reinsert]) }, [Symbol.dispose]() {} }
    },
    readSession: () => { throw Error('unexpected raw read') },
  })
  const monitor = createTaskMonitor({
    query, controller: hub.controller, tasks, reconcile: failReconcile, retryBaseMs: 2000,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const first = hub.subscriptions[0]
  first.push({ ...insert })
  first.push({ ...cancel })
  await flush()
  first.end(new Error('disconnect during queue move'))
  await new Promise((resolve) => setTimeout(resolve, 2300))
  for (let i = 0; i < 16; i += 1) await flush()
  assert.equal(hub.subscriptions.length, 2)
  assert.ok(reads >= 1)
  assert.equal(tasks.get('tsk_a').status, 'queued')
})

test('session disposal wakes the live loop even when the iterator ignores abort', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub(null, { ignoreAbort: true })
  let disposed
  const lifecycle = {
    on(event, handler) {
      if (event === 'session/disposed') disposed = handler
      return () => {}
    },
  }
  const insert = event(1, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
  })
  const cancel = event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
  })
  const reinsert = event(3, 'agent/inbox/spliced', {
    target: 'next-step', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
  })
  const query = () => ({
    observeSession: async () => ({ cursor: 3, data: { readEvents: async () => fullLog([insert, cancel, reinsert]) }, [Symbol.dispose]() {} }),
    readSession: () => { throw Error('unexpected raw read') },
  })
  const monitor = createTaskMonitor({
    query, controller: hub.controller, tasks, reconcile: failReconcile, lifecycle, retryBaseMs: 20,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  monitor.start()
  assert.equal(typeof disposed, 'function')
  const first = hub.subscriptions[0]
  first.push({ ...insert })
  first.push({ ...cancel })
  await flush()
  disposed({ id: 's' })
  await new Promise((resolve) => setTimeout(resolve, 1400))
  for (let i = 0; i < 16; i += 1) await flush()
  assert.ok(hub.subscriptions.length >= 2)
  assert.equal(tasks.get('tsk_a').status, 'queued')
})

test('session disposal aborts the listener and a baseline reconnects after it returns', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let reads = 0
  let disposed
  const lifecycle = {
    on(event, handler) {
      if (event === 'session/disposed') disposed = handler
      return () => {}
    },
  }
  const full = [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'user/message', { source: { rpcId: 'tsk_a' } }),
    event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const query = () => ({
    observeSession: async () => {
      reads += 1
      return { cursor: 3, data: { readEvents: async () => fullLog(full) }, [Symbol.dispose]() {} }
    },
    readSession: () => { throw Error('unexpected legacy read') },
  })
  const monitor = createTaskMonitor({ query, controller: hub.controller, tasks, reconcile: failReconcile, lifecycle })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  monitor.start()
  assert.equal(typeof disposed, 'function')
  disposed({ id: 's' })
  await new Promise((resolve) => setTimeout(resolve, 1_300))
  for (let i = 0; i < 10; i += 1) await flush()
  assert.equal(reads, 1)
  assert.equal(hub.subscriptions.length, 2)
  assert.equal(tasks.get('tsk_a').status, 'completed')
})

test('session disposal aborts an in-flight baseline read', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let disposed
  let calls = 0
  let aborted = false
  const lifecycle = {
    on(event, handler) {
      if (event === 'session/disposed') disposed = handler
      return () => {}
    },
  }
  const full = [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'user/message', { source: { rpcId: 'tsk_a' } }),
    event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const query = () => ({
    observeSession: (sessionId, options) => new Promise((resolve, reject) => {
      calls += 1
      if (calls === 1) {
        options.signal.addEventListener('abort', () => { aborted = true; reject(new Error('baseline aborted')) }, { once: true })
        return
      }
      resolve({ cursor: 3, data: { readEvents: async () => fullLog(full) }, [Symbol.dispose]() {} })
    }),
    readSession: () => { throw Error('unexpected raw read') },
  })
  const monitor = createTaskMonitor({
    query, controller: hub.controller, tasks, reconcile: failReconcile, lifecycle, retryBaseMs: 10,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: true })
  for (let i = 0; i < 8 && calls === 0; i += 1) await flush()
  monitor.start()
  assert.equal(typeof disposed, 'function')
  disposed({ id: 's' })
  await new Promise((resolve) => setTimeout(resolve, 100))
  for (let i = 0; i < 10; i += 1) await flush()
  assert.equal(aborted, true)
  assert.ok(calls >= 2)
  assert.equal(hub.subscriptions.length, 2)
  assert.equal(tasks.get('tsk_a').status, 'completed')
})

test('repeated subscription failures degrade to polling and recover the task', async t => {
  const tasks = makeTasks([queueTask()])
  let attempts = 0
  let reads = 0
  const all = [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'user/message', { source: { rpcId: 'tsk_a' } }),
    event(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const controller = () => ({
    state: async () => ({ active: false, running: false, queue: [] }),
    observeEvent: () => { attempts += 1; throw new Error('subscribe unavailable') },
  })
  const query = () => ({
    readSession: async () => { reads += 1; return { events: fullLog(all) } },
  })
  const reconcile = (task, events) => events.some((entry) => entry.type === 'turn/end')
    ? tasks.update(task.taskId, { status: 'completed', result: 'recovered' })
    : task
  const monitor = createTaskMonitor({
    query, controller, tasks, reconcile, retryBaseMs: 10, pollIntervalMs: 20,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  for (let i = 0; i < 100 && tasks.get('tsk_a').status !== 'completed'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(tasks.get('tsk_a').status, 'completed')
  assert.equal(tasks.get('tsk_a').result, 'recovered')
  assert.ok(attempts >= 2)
  assert.ok(reads >= 1)
})

test('a subscription that never becomes ready times out and retries', async t => {
  const tasks = makeTasks([queueTask()])
  let attempts = 0
  const controller = () => ({
    state: async () => ({ active: false, running: false, queue: [] }),
    observeEvent: async function* (request, signal) {
      attempts += 1
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    },
  })
  const query = () => ({ readSession: async () => ({ events: [] }) })
  const monitor = createTaskMonitor({
    query, controller, tasks, reconcile: failReconcile, readyTimeoutMs: 20, retryBaseMs: 10,
  })
  t.after(() => monitor.stop())
  const started = Date.now()
  const ready = await monitor.ensure('s', { baseline: false })
  assert.equal(ready, false)
  assert.ok(Date.now() - started < 500)
  for (let i = 0; i < 50 && attempts < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.ok(attempts >= 2)
})

test('degraded polling stops after the subscription recovers', async t => {
  const tasks = makeTasks([queueTask()])
  let attempts = 0
  let reads = 0
  const controller = () => ({
    state: async () => ({ active: false, running: false, queue: [] }),
    observeEvent: (request, signal) => {
      attempts += 1
      if (attempts < 3) throw new Error('not ready')
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'ready' }
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        },
      }
    },
  })
  const query = () => ({
    observeSession: async () => {
      reads += 1
      return { cursor: -1, data: { readEvents: async () => [] }, [Symbol.dispose]() {} }
    },
  })
  const monitor = createTaskMonitor({
    query, controller, tasks, reconcile: failReconcile, retryBaseMs: 10, pollIntervalMs: 20,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  for (let i = 0; i < 100 && attempts < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  for (let i = 0; i < 20; i += 1) await flush()
  const atRecovery = reads
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(reads, atRecovery)
  assert.ok(attempts >= 3)
  assert.ok(reads < 6)
})

test('repeated ready-then-disconnect accumulates failures instead of a tight retry loop', async t => {
  const tasks = makeTasks([queueTask()])
  let attempts = 0
  let reads = 0
  const controller = () => ({
    state: async () => ({ active: false, running: false, queue: [] }),
    observeEvent: () => ({
      async *[Symbol.asyncIterator]() {
        attempts += 1
        yield { type: 'ready' }
        throw new Error('disconnect after ready')
      },
    }),
  })
  const query = () => ({
    observeSession: async () => {
      reads += 1
      return { cursor: -1, data: { readEvents: async () => [] }, [Symbol.dispose]() {} }
    },
  })
  const monitor = createTaskMonitor({
    query, controller, tasks, reconcile: failReconcile, retryBaseMs: 10, pollIntervalMs: 10_000,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.ok(attempts >= 2 && attempts < 9)
  assert.ok(reads < 9)
})

test('degraded polling continues across failed reconnect attempts', async t => {
  const tasks = makeTasks([queueTask()])
  let attempts = 0
  let reads = 0
  const controller = () => ({
    state: async () => ({ active: false, running: false, queue: [] }),
    observeEvent: () => ({
      async *[Symbol.asyncIterator]() {
        attempts += 1
        if (attempts > 2) yield { type: 'ready' }
        throw new Error('subscribe failed')
      },
    }),
  })
  const query = () => ({
    observeSession: async () => {
      reads += 1
      return { cursor: -1, data: { readEvents: async () => [] }, [Symbol.dispose]() {} }
    },
  })
  const monitor = createTaskMonitor({
    query, controller, tasks, reconcile: failReconcile, retryBaseMs: 10, pollIntervalMs: 20,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.ok(attempts >= 3)
  assert.ok(reads >= 3)
})

test('a degraded GET-style settle cannot overwrite a recovered baseline', async t => {
  const tasks = makeTasks([queueTask()])
  let attempts = 0
  let calls = 0
  let resolveStale
  const baseline = [
    event(1, 'turn/start', { turn: 1 }),
    event(2, 'user/message', { source: { rpcId: 'tsk_a' } }),
  ]
  const controller = () => ({
    state: async () => ({ active: false, running: false, queue: [] }),
    observeEvent: (request, signal) => {
      attempts += 1
      if (attempts < 3) throw new Error('subscribe not ready')
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'ready' }
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        },
      }
    },
  })
  const query = () => ({
    observeSession: async () => {
      calls += 1
      if (calls === 1) {
        return await new Promise((resolve) => {
          resolveStale = () => resolve({ cursor: -1, data: { readEvents: async () => [] }, [Symbol.dispose]() {} })
        })
      }
      return { cursor: 2, data: { readEvents: async () => fullLog(baseline) }, [Symbol.dispose]() {} }
    },
  })
  const monitor = createTaskMonitor({
    query, controller, tasks, reconcile: failReconcile, retryBaseMs: 200, pollIntervalMs: 1000,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  for (let i = 0; i < 300 && calls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(calls, 1)
  const staleSettle = monitor.settle(tasks.get('tsk_a'))
  for (let i = 0; i < 400 && tasks.get('tsk_a').status !== 'running'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(tasks.get('tsk_a').status, 'running')
  resolveStale()
  await staleSettle
  for (let i = 0; i < 8; i += 1) await flush()
  assert.equal(tasks.get('tsk_a').status, 'running')
})

test('a GET during baseline recovery does not reuse the previous generation in-flight read', async t => {
  const tasks = makeTasks([queueTask()])
  let attempts = 0
  let calls = 0
  let resolveOld
  let resolveBaseline
  const insert = event(1, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
  })
  const cancel = event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
  })
  cancel.time = now() - 2000
  const reinsert = event(3, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
  })
  const oldEvents = [insert, cancel]
  const newEvents = [insert, cancel, reinsert]
  const controller = () => ({
    state: async () => ({ active: false, running: false, queue: [] }),
    observeEvent: (request, signal) => {
      attempts += 1
      if (attempts < 3) throw new Error('subscribe not ready')
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'ready' }
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        },
      }
    },
  })
  const query = () => ({
    observeSession: async () => {
      calls += 1
      if (calls === 1) {
        return await new Promise((resolve) => {
          resolveOld = () => resolve({ cursor: 2, data: { readEvents: async () => fullLog(oldEvents) }, [Symbol.dispose]() {} })
        })
      }
      if (calls === 2) {
        return await new Promise((resolve) => {
          resolveBaseline = () => resolve({ cursor: 3, data: { readEvents: async () => fullLog(newEvents) }, [Symbol.dispose]() {} })
        })
      }
      return { cursor: 3, data: { readEvents: async () => fullLog(newEvents) }, [Symbol.dispose]() {} }
    },
  })
  const reconcile = (task, events) => {
    if (inboxCancelled(events, task.taskId)) return tasks.update(task.taskId, { status: 'cancelled', error: 'inbox-canceled' })
    if (task.status !== 'queued') return tasks.update(task.taskId, { status: 'queued' })
    return task
  }
  const monitor = createTaskMonitor({
    query, controller, tasks, reconcile, retryBaseMs: 200, pollIntervalMs: 1000,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  for (let i = 0; i < 300 && calls < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(calls, 2)
  const get = monitor.settle(tasks.get('tsk_a'))
  for (let i = 0; i < 20 && calls < 3; i += 1) await flush()
  assert.equal(calls, 3)
  resolveOld()
  await get
  for (let i = 0; i < 8; i += 1) await flush()
  resolveBaseline()
  for (let i = 0; i < 16; i += 1) await flush()
  assert.equal(tasks.get('tsk_a').status, 'queued')
})

test('ready timeout does not block on an iterator that ignores abort', async t => {
  const tasks = makeTasks([queueTask()])
  let attempts = 0
  const controller = () => ({
    state: async () => ({ active: false, running: false, queue: [] }),
    observeEvent: () => {
      attempts += 1
      return {
        [Symbol.asyncIterator]() {
          return { next: () => new Promise(() => {}) }
        },
      }
    },
  })
  const monitor = createTaskMonitor({
    query: () => ({ readSession: async () => ({ events: [] }) }),
    controller, tasks, reconcile: failReconcile, readyTimeoutMs: 20, retryBaseMs: 10,
  })
  t.after(() => monitor.stop())
  const result = await Promise.race([
    monitor.ensure('s', { baseline: false }),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 500)),
  ])
  assert.equal(result, false)
  for (let i = 0; i < 50 && attempts < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(attempts >= 2)
})

test('the connection init timeout bounds a hanging state read and retries', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub(async () => new Promise(() => {}))
  const monitor = createTaskMonitor({
    query: () => ({ readSession: async () => ({ events: [] }) }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    readyTimeoutMs: 100,
    initTimeoutMs: 30,
    retryBaseMs: 10,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  for (let i = 0; i < 50 && hub.subscriptions.length < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.ok(hub.subscriptions.length >= 2)
})

test('idle event subscriptions do not read the session and concurrent ensure shares one subscription', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let reads = 0
  const query = () => ({
    observeSession: async () => { reads += 1; throw Error('unexpected read') },
    readSession: () => { reads += 1; throw Error('unexpected read') },
  })
  const monitor = createTaskMonitor({ query, controller: hub.controller, tasks, reconcile: failReconcile })
  t.after(() => monitor.stop())
  await Promise.all([monitor.ensure('s', { baseline: false }), monitor.ensure('s', { baseline: false })])
  assert.equal(hub.subscriptions.length, 1)
  monitor.start()
  await new Promise((resolve) => setTimeout(resolve, 2_300))
  assert.equal(reads, 0)
  assert.equal(hub.subscriptions.length, 1)
})

test('stop prevents in-flight ensure and settle from creating another subscription', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  const monitor = createTaskMonitor({
    query: () => ({ readSession: async () => ({ events: [] }) }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  assert.equal(hub.subscriptions.length, 1)
  monitor.stop()
  assert.equal(await monitor.ensure('s', { baseline: false }), false)
  await monitor.settle(tasks.get('tsk_a'))
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(hub.subscriptions.length, 1)
})

test('explicit queue cancellation is applied and an edited/reinserted item stays queued', async t => {
  const tasks = makeTasks([queueTask(), queueTask({ taskId: 'tsk_b' })])
  const hub = makeHub()
  const query = () => ({ readSession: () => { throw Error('unexpected read') } })
  const monitor = createTaskMonitor({ query, controller: hub.controller, tasks, reconcile: failReconcile })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const sub = hub.subscriptions[0]
  const splice = (start, removedCount, inserted, outcome, time = now() - 2000) => ({
    ...event(0, 'agent/inbox/spliced', {
      target: 'next-turn', start, removedCount, inserted: inserted.map((rpcId) => ({ source: { rpcId } })), outcome,
    }),
    time,
  })
  const insertA = splice(0, 0, ['tsk_a'])
  const insertB = splice(1, 0, ['tsk_b'])
  sub.push({ ...insertA, seq: 1 })
  sub.push({ ...insertB, seq: 2 })
  sub.push({ ...splice(0, 1, [], 'canceled'), seq: 3 })
  await new Promise((resolve) => setTimeout(resolve, 1_200))
  for (let i = 0; i < 8; i += 1) await flush()
  assert.equal(tasks.get('tsk_a').status, 'cancelled')
  assert.equal(tasks.get('tsk_a').error, 'inbox-canceled')
  assert.equal(tasks.get('tsk_b').status, 'queued')
})

test('an unrelated splice does not postpone an explicit queue cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { throw Error('unexpected read') } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const sub = hub.subscriptions[0]
  const splice = (seq, data) => event(seq, 'agent/inbox/spliced', data)
  sub.push(splice(1, { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }] }))
  sub.push(splice(2, { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' }))
  for (let i = 0; i < 8; i += 1) await flush()
  t.mock.timers.tick(1_000)
  sub.push(splice(3, { target: 'next-turn', start: 1, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_b' } }] }))
  for (let i = 0; i < 8; i += 1) await flush()
  t.mock.timers.tick(101)
  for (let i = 0; i < 8; i += 1) await flush()
  assert.equal(tasks.get('tsk_a').status, 'cancelled')
})

test('a steer without a receipt fails at its own deadline, not a shared interval', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const tasks = makeTasks([queueTask({
    taskId: 'tsk_steer', deliver: 'steer', status: 'running',
    receiptState: 'pending', createdAt: Date.now(),
  })])
  const hub = makeHub()
  let reads = 0
  const reconcile = (task, events) => {
    if (task.deliver === 'steer' && Date.now() - task.createdAt >= 30_000) {
      return tasks.update(task.taskId, { status: 'failed', receiptState: 'unconfirmed', error: 'steer-receipt-unconfirmed' })
    }
    return task
  }
  const monitor = createTaskMonitor({
    query: () => ({ readSession: async () => { reads += 1; return { events: [] } } }),
    controller: hub.controller,
    tasks,
    reconcile,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  t.mock.timers.tick(29_999)
  for (let i = 0; i < 5; i += 1) await flush()
  assert.equal(tasks.get('tsk_steer').status, 'running')
  t.mock.timers.tick(2)
  for (let i = 0; i < 10; i += 1) await flush()
  assert.equal(reads, 1)
  assert.equal(tasks.get('tsk_steer').status, 'failed')
  assert.equal(tasks.get('tsk_steer').error, 'steer-receipt-unconfirmed')
  assert.equal(tasks.get('tsk_steer').receiptState, 'unconfirmed')
})

test('a steer receipt timestamped after its deadline is not accepted', async t => {
  const createdAt = now()
  const tasks = makeTasks([queueTask({
    taskId: 'tsk_steer', deliver: 'steer', status: 'running',
    receiptState: 'pending', createdAt,
  })])
  const hub = makeHub()
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { throw Error('unexpected read') } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    receiptTimeoutMs: 1000,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const receipt = event(1, 'user/message', { source: { rpcId: 'tsk_steer' } })
  receipt.time = createdAt + 1001
  hub.subscriptions[0].push(receipt)
  for (let i = 0; i < 12; i += 1) await flush()
  assert.equal(tasks.get('tsk_steer').status, 'failed')
  assert.equal(tasks.get('tsk_steer').receiptState, 'unconfirmed')
})

test('a steer receipt timestamped before its task was created is not accepted', async t => {
  const createdAt = now()
  const tasks = makeTasks([queueTask({
    taskId: 'tsk_steer', deliver: 'steer', status: 'running',
    receiptState: 'pending', createdAt,
  })])
  const hub = makeHub()
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { throw Error('unexpected read') } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    receiptTimeoutMs: 1000,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const receipt = event(1, 'user/message', { source: { rpcId: 'tsk_steer' } })
  receipt.time = createdAt - 1
  hub.subscriptions[0].push(receipt)
  for (let i = 0; i < 12; i += 1) await flush()
  assert.equal(tasks.get('tsk_steer').status, 'failed')
  assert.equal(tasks.get('tsk_steer').receiptState, 'unconfirmed')
})

test('DSH steer receipt inherits its already open turn from the live stream', async t => {
  const createdAt = now()
  const tasks = makeTasks([queueTask({
    taskId: 'tsk_steer', deliver: 'steer', status: 'running', parentTurn: 1,
    receiptState: 'pending', createdAt,
  })])
  const hub = makeHub()
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { throw Error('unexpected read') } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    receiptTimeoutMs: 1000,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  hub.subscriptions[0].push(event(1, 'turn/start', { turn: 1 }))
  hub.subscriptions[0].push(event(2, 'user/message', { source: { rpcId: 'tsk_steer' } }))
  for (let i = 0; i < 12; i += 1) await flush()
  assert.equal(tasks.get('tsk_steer').status, 'completed')
  assert.equal(tasks.get('tsk_steer').observedTurn, 1)
})

test('a steer deadline confirmation with a failed read ends unknown with admissionHold', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const tasks = makeTasks([queueTask({
    taskId: 'tsk_steer', deliver: 'steer', status: 'running',
    receiptState: 'pending', createdAt: Date.now(),
  })])
  const hub = makeHub()
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => new Promise(() => {}) }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    receiptTimeoutMs: 1000,
    steerConfirmTimeoutMs: 100,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  t.mock.timers.tick(1001)
  t.mock.timers.tick(100)
  for (let i = 0; i < 10; i += 1) await flush()
  assert.equal(tasks.get('tsk_steer').status, 'unknown')
  assert.equal(tasks.get('tsk_steer').error, 'steer-receipt-unconfirmed')
  assert.equal(tasks.get('tsk_steer').admissionHold, true)
})

test('a steer deadline confirmation starts its own read instead of waiting on an older GET', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100_000 })
  const tasks = makeTasks([queueTask({
    taskId: 'tsk_steer', deliver: 'steer', status: 'running', parentTurn: 1,
    receiptState: 'pending', createdAt: Date.now(),
  })])
  let calls = 0
  let releaseFirst
  const receipt = event(1, 'user/message', { turn: 1, source: { rpcId: 'tsk_steer' } })
  receipt.time = 129_500
  const reconcile = (task, events) => {
    if (TERMINAL.has(task.status)) return task
    return events.some((entry) => entry.type === 'user/message' && entry.data?.source?.rpcId === task.taskId)
      ? tasks.update(task.taskId, { status: 'completed', receiptState: 'observed', delivered: true })
      : task
  }
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => {
      calls += 1
      if (calls === 1) return new Promise((resolve) => { releaseFirst = () => resolve({ events: [] }) })
      return Promise.resolve({ events: fullLog([receipt]) })
    } }),
    tasks,
    reconcile,
    receiptTimeoutMs: 30_000,
  })
  t.after(() => monitor.stop())
  monitor.track(tasks.get('tsk_steer'))
  t.mock.timers.tick(29_000)
  const stale = monitor.settle(tasks.get('tsk_steer'))
  t.mock.timers.tick(1_001)
  for (let i = 0; i < 20; i += 1) await flush()
  assert.equal(calls, 2)
  assert.equal(tasks.get('tsk_steer').status, 'completed')
  releaseFirst()
  await stale
  for (let i = 0; i < 8; i += 1) await flush()
  assert.equal(tasks.get('tsk_steer').status, 'completed')
})

test('a pending steer deadline confirmation is not restarted by live events', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 100_000 })
  const tasks = makeTasks([queueTask({
    taskId: 'tsk_steer', deliver: 'steer', status: 'running', parentTurn: 1,
    receiptState: 'pending', createdAt: Date.now(),
  })])
  const hub = makeHub()
  let reads = 0
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { reads += 1; return new Promise(() => {}) } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    receiptTimeoutMs: 100,
    steerConfirmTimeoutMs: 5_000,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  monitor.track(tasks.get('tsk_steer'))
  t.mock.timers.tick(101)
  for (let i = 0; i < 8; i += 1) await flush()
  assert.equal(reads, 1)
  const sub = hub.subscriptions[0]
  for (let i = 1; i <= 100; i += 1) {
    sub.push(event(i, 'turn/start', { turn: i }))
    t.mock.timers.tick(10)
    await flush()
  }
  assert.equal(reads, 1)
})

test('a retired cancellation timer cannot cancel a confirmed task before live frames catch up', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const tasks = makeTasks([queueTask({
    status: 'running', delivered: true,
  })])
  const hub = makeHub()
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { throw Error('unexpected read') } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    acceptedThrough: () => 10,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const sub = hub.subscriptions[0]
  sub.push(event(1, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
  }))
  sub.push(event(2, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled',
  }))
  for (let i = 0; i < 8; i += 1) await flush()
  t.mock.timers.tick(1_200)
  for (let i = 0; i < 8; i += 1) await flush()
  assert.equal(tasks.get('tsk_a').status, 'running')
})

test('an unknown live cursor does not let an idle state check queue a confirmed task', async t => {
  let stateCalled = false
  const tasks = makeTasks([queueTask({ status: 'running', delivered: true })])
  const hub = makeHub(async () => {
    stateCalled = true
    await new Promise((resolve) => setTimeout(resolve, 20))
    return { active: false, running: false, queue: [], cursor: -1 }
  })
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { throw Error('unexpected read') } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    acceptedThrough: () => 10,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  for (let i = 0; i < 50 && !stateCalled; i += 1) await flush()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(tasks.get('tsk_a').status, 'running')
})

test('a valid steer receipt in the initialization buffer survives a failed deadline confirmation', async t => {
  const tasks = makeTasks([queueTask({
    taskId: 'tsk_steer', deliver: 'steer', status: 'running', parentTurn: 1,
    receiptState: 'pending', createdAt: now(),
  })])
  const hub = makeHub(async () => ({ active: true, running: true, queue: [], cursor: -1 }))
  let reads = 0
  let releaseBaseline = null
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => {
      reads += 1
      if (reads === 1) return new Promise((resolve) => { releaseBaseline = () => resolve({ events: [] }) })
      return Promise.resolve({ events: [] })
    } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    receiptTimeoutMs: 80,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  for (let i = 0; i < 50 && releaseBaseline === null; i += 1) await new Promise((resolve) => setTimeout(resolve, 2))
  assert.ok(releaseBaseline !== null)
  monitor.track(tasks.get('tsk_steer'))
  hub.subscriptions[0].push(event(0, 'turn/start', { turn: 1 }))
  hub.subscriptions[0].push(event(1, 'user/message', { source: { kind: 'user', rpcId: 'tsk_steer' } }))
  for (let i = 0; i < 100 && tasks.get('tsk_steer').status !== 'completed'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.equal(tasks.get('tsk_steer').status, 'completed')
  assert.equal(tasks.get('tsk_steer').receiptState, 'observed')
  releaseBaseline()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(tasks.get('tsk_steer').status, 'completed')
})

test('a hanging read times out and releases in-flight state for a later read', async t => {
  let calls = 0
  const monitor = createTaskMonitor({
    query: () => ({
      readSession: () => {
        calls += 1
        if (calls === 1) return new Promise(() => {})
        return { events: [] }
      },
    }),
    tasks: makeTasks([]),
    reconcile: failReconcile,
    readTimeoutMs: 20,
  })
  t.after(() => monitor.stop())
  assert.equal(await monitor.read('s'), null)
  assert.equal(calls, 1)
  assert.deepEqual(await monitor.read('s', { fresh: true }), [])
  assert.equal(calls, 2)
})

test('a released listener discards a late read from a host that ignores abort', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let calls = 0
  let releaseRead
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => {
      calls += 1
      return new Promise((resolve) => {
        releaseRead = () => resolve({ events: [event(0, 'turn/start', { turn: 1 })] })
      })
    } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const pending = monitor.read('s')
  assert.equal(calls, 1)
  tasks.update('tsk_a', { status: 'completed' })
  monitor.releaseIdle('s')
  releaseRead()
  assert.equal(await pending, null)
})

test('observed queue evidence survives a gap reconnect when the new baseline fails', async t => {
  const tasks = makeTasks([queueTask({ delivered: false })])
  const hub = makeHub()
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { throw Error('baseline unavailable') } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    retryBaseMs: 10,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const sub = hub.subscriptions[0]
  sub.push(event(1, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
  }))
  for (let i = 0; i < 8; i += 1) await flush()
  assert.equal(tasks.get('tsk_a').queueEvidence, true)
  sub.push(event(3, 'turn/start', { turn: 1 }))
  for (let i = 0; i < 20; i += 1) await flush()
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(tasks.get('tsk_a').queueEvidence, true)
  const confirmed = await monitor.confirmDelivery(tasks.get('tsk_a'), 20)
  assert.equal(confirmed.delivered, true)
  assert.equal(confirmed.status, 'queued')
})

test('the frame that reveals a sequence gap still contributes delivery evidence', async t => {
  const tasks = makeTasks([queueTask({ delivered: false })])
  const hub = makeHub()
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { throw Error('baseline unavailable') } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    retryBaseMs: 20,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const sub = hub.subscriptions[0]
  sub.push(event(1, 'turn/start', { turn: 1 }))
  sub.push(event(3, 'user/message', { turn: 1, source: { rpcId: 'tsk_a' } }))
  for (let i = 0; i < 30; i += 1) await flush()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(tasks.get('tsk_a').delivered, true)
})

test('a failed terminal task save is not retried after the write stop', async t => {
  const tasks = makeTasks([queueTask({ taskId: 'tsk_f', delivered: true })])
  const hub = makeHub()
  let failures = 1
  const update = tasks.update
  tasks.updateChecked = (taskId, patch) => {
    if (failures > 0 && patch.status === 'completed') {
      failures -= 1
      return { ok: false, task: tasks.get(taskId) }
    }
    return { ok: true, task: update(taskId, patch) }
  }
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { throw Error('unexpected read') } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    retryBaseMs: 20,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const sub = hub.subscriptions[0]
  sub.push(event(1, 'turn/start', { turn: 1 }))
  sub.push(event(2, 'user/message', { turn: 1, source: { rpcId: 'tsk_f' } }))
  sub.push(event(3, 'assistant/message', { message: { content: [{ type: 'text', text: 'done' }] } }))
  sub.push(event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))
  for (let i = 0; i < 8; i += 1) await flush()
  assert.equal(tasks.get('tsk_f').status, 'running')
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(tasks.get('tsk_f').status, 'running')
  assert.equal(failures, 0)
})

test('queue evidence received during a failed initialization baseline survives its buffer discard', async t => {
  const tasks = makeTasks([queueTask({ delivered: false })])
  const hub = makeHub(async () => ({ active: true, running: true, queue: [], cursor: -1 }))
  let reads = 0
  let resolveBaseline = null
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => {
      reads += 1
      if (reads === 1) return new Promise((resolve) => { resolveBaseline = () => resolve({ events: null }) })
      return Promise.reject(new Error('confirm read failed'))
    } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
    retryBaseMs: 20,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  for (let i = 0; i < 50 && resolveBaseline === null; i += 1) await new Promise((resolve) => setTimeout(resolve, 2))
  assert.ok(resolveBaseline !== null)
  hub.subscriptions[0].push(event(1, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
  }))
  for (let i = 0; i < 8; i += 1) await flush()
  resolveBaseline()
  for (let i = 0; i < 20; i += 1) await flush()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(tasks.get('tsk_a').queueEvidence, true)
  const confirmed = await monitor.confirmDelivery(tasks.get('tsk_a'), 20)
  assert.equal(confirmed.delivered, true)
  assert.equal(confirmed.status, 'queued')
})

test('old hosts also get an independent steer deadline timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const tasks = makeTasks([queueTask({
    taskId: 'tsk_steer', deliver: 'steer', status: 'running',
    receiptState: 'pending', createdAt: Date.now(),
  })])
  const reconcile = (task, events) => Date.now() - task.createdAt >= 30_000
    ? tasks.update(task.taskId, { status: 'failed', receiptState: 'unconfirmed', error: 'steer-receipt-unconfirmed' })
    : task
  const monitor = createTaskMonitor({
    query: () => ({ readSession: async () => ({ events: [] }) }),
    tasks,
    reconcile,
  })
  t.after(() => monitor.stop())
  monitor.track(tasks.get('tsk_steer'))
  t.mock.timers.tick(30_001)
  for (let i = 0; i < 10; i += 1) await flush()
  assert.equal(tasks.get('tsk_steer').status, 'failed')
})

test('task change hub wakes a waiter and times out without a change', async () => {
  const hub = createTaskChangeHub()
  const waiting = hub.wait('a', 1_000)
  hub.notify('a')
  assert.equal(await waiting, true)
  assert.equal(await hub.wait('a', 10), false)
})

test('a 13,770-event baseline is read once and live events remain incremental', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let reads = 0
  const history = Array.from({ length: 13_770 }, (_, index) => event(index, 'tool/call', { turn: 1, step: index + 1 }))
  const query = () => ({
    observeSession: async () => {
      reads += 1
      return {
        cursor: history[history.length - 1].seq,
        data: { readEvents: async () => history },
        [Symbol.dispose]() {},
      }
    },
    readSession: () => { throw Error('unexpected full replay') },
  })
  const monitor = createTaskMonitor({ query, controller: hub.controller, tasks, reconcile: failReconcile })
  t.after(() => monitor.stop())
  const started = performance.now()
  await monitor.ensure('s', { baseline: true })
  for (let i = 0; i < 8; i += 1) await flush()
  assert.equal(reads, 1)
  const baselineMs = performance.now() - started
  const sub = hub.subscriptions[0]
  const last = history[history.length - 1].seq
  sub.push(event(last + 1, 'turn/start', { turn: 9 }))
  sub.push(event(last + 2, 'user/message', { source: { rpcId: 'tsk_a' } }))
  sub.push(event(last + 3, 'assistant/message', { turn: 9, message: { content: [{ type: 'text', text: 'final' }] } }))
  sub.push(event(last + 4, 'turn/end', { turn: 9, reason: { kind: 'completed' } }))
  for (let i = 0; i < 12; i += 1) await flush()
  assert.equal(reads, 1)
  assert.equal(tasks.get('tsk_a').status, 'completed')
  assert.equal(tasks.get('tsk_a').result, 'final')
  t.diagnostic(`baseline ${history.length} events: ${baselineMs.toFixed(1)}ms, reads=${reads}`)
})

test('an 8,000-splice queue baseline is processed incrementally', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  let reads = 0
  const history = [event(0, 'agent/inbox/spliced', {
    target: 'next-turn', start: 0, removedCount: 0, inserted: [{ source: { rpcId: 'tsk_a' } }],
  })]
  for (let i = 1; i < 8_000; i += 1) {
    history.push(event(i, 'agent/inbox/spliced', {
      target: 'next-turn', start: 1, removedCount: 0, inserted: [{ source: { rpcId: 'other-' + i } }],
    }))
  }
  const query = () => ({
    observeSession: async () => {
      reads += 1
      return { cursor: history.length - 1, data: { readEvents: async () => history }, [Symbol.dispose]() {} }
    },
    readSession: () => { throw Error('unexpected full replay') },
  })
  const monitor = createTaskMonitor({ query, controller: hub.controller, tasks, reconcile: failReconcile })
  t.after(() => monitor.stop())
  const started = performance.now()
  await monitor.ensure('s', { baseline: true })
  for (let i = 0; i < 30; i += 1) await flush()
  const elapsed = performance.now() - started
  assert.equal(reads, 1)
  assert.equal(tasks.get('tsk_a').status, 'queued')
  t.diagnostic(`queue baseline 8000 splices: ${elapsed.toFixed(1)}ms, reads=${reads}`)
})

test('one live observation writes all affected task patches in one commitBatch', async t => {
  const tasks = makeTasks([
    queueTask({ taskId: 'tsk_a' }),
    queueTask({ taskId: 'tsk_b' }),
  ])
  const batches = []
  const update = tasks.update
  tasks.commitBatch = (plan) => {
    batches.push(plan)
    for (const op of plan.updates) update(op.taskId, op.patch)
    return { ok: true, tasks: [] }
  }
  const hub = makeHub()
  const monitor = createTaskMonitor({
    query: () => ({ readSession: () => { throw Error('unexpected full read') } }),
    controller: hub.controller,
    tasks,
    reconcile: failReconcile,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s', { baseline: false })
  const sub = hub.subscriptions[0]
  sub.push(event(1, 'turn/start', { turn: 1 }))
  sub.push(event(2, 'user/message', { turn: 1, source: { rpcId: 'tsk_a' } }))
  sub.push(event(3, 'user/message', { turn: 1, source: { rpcId: 'tsk_b' } }))
  sub.push(event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }))
  for (let i = 0; i < 8; i += 1) await flush()
  assert.equal(tasks.get('tsk_a').status, 'completed')
  assert.equal(tasks.get('tsk_b').status, 'completed')
  assert.ok(batches.some((plan) => plan.updates.length === 2))
})

test('concurrent GETs settle one shared cut once, including held rows', async t => {
  const tasks = makeTasks([queueTask(), queueTask({ taskId: 'held', status: 'unknown', admissionHold: true })])
  tasks.all = () => [...tasks.rows.values()]
  let reads = 0
  const batches = []
  const monitor = createTaskMonitor({
    tasks,
    query: { readSession: () => { reads++; return { events: [] } } },
    reconcileMany(group) {
      batches.push(group.map(task => task.taskId))
      return group.map(task => ({ task, accepted: true }))
    },
  })
  t.after(() => monitor.stop())
  await Promise.all([monitor.settle(tasks.get('tsk_a')), monitor.settle(tasks.get('tsk_a'))])
  assert.equal(reads, 1)
  assert.deepEqual(batches, [['tsk_a', 'held']])
})

test('a tool frame can complete catch-up without an extra history read', async t => {
  const tasks = makeTasks([queueTask()])
  const hub = makeHub()
  const state = { cursor: { generation: 0, cursor: null }, accepted: { tsk_a: { throughSeq: 42 } } }
  const monitor = createTaskMonitor({
    tasks, controller: hub.controller, sessionStateFor: () => state,
    query: () => { throw Error('unexpected read') }, reconcile: failReconcile,
  })
  t.after(() => monitor.stop())
  await monitor.ensure('s')
  const sub = hub.subscriptions[0]
  sub.push(event(40, 'turn/start', { turn: 7 }))
  sub.push(event(41, 'user/message', { source: { rpcId: 'tsk_a' } }))
  await flush()
  assert.equal(tasks.get('tsk_a').status, 'queued')
  sub.push(event(42, 'tool/call', { turn: 7 }))
  await flush()
  assert.equal(tasks.get('tsk_a').turn, 7)
  assert.equal(tasks.get('tsk_a').status, 'running')
})
