import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import test from 'node:test'
import { createTaskMonitor, inboxCancelled } from '../lib/task-monitor.js'

test('an edited or reinserted message is not cancelled while still queued', () => {
  const insert = { type: 'agent/inbox/spliced', data: {
    target: 'next-turn', start: 0, inserted: [{ source: { rpcId: 'a' } }],
  } }
  const cancel = { type: insert.type, data: { ...insert.data, removedCount: 1, outcome: 'canceled', inserted: [] } }
  assert.equal(inboxCancelled([insert, cancel, insert], 'a'), false)
  assert.equal(inboxCancelled([insert, { ...cancel, data: { ...cancel.data, inserted: insert.data.inserted } }], 'a'), false)
  assert.equal(inboxCancelled([insert, cancel], 'b'), false)
})

test('a sweep and concurrent readers share a single observation, and release its lease', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 })
  const group = ['a', 'b'].map(taskId => ({ taskId, sessionId: 's', status: 'queued', updatedAt: 0 }))
  const settled = []
  const baseline = [0, 1, 2, 3, 4].map(seq => ({ seq, type: 'noop', data: {} }))
  let reads = 0
  let disposed = 0
  let finish
  const monitor = createTaskMonitor({
    tasks: { activeAll: () => group },
    query: () => ({
      observeSession: async (id, { projectionMode }) => {
        assert.equal(id, 's')
        assert.equal(projectionMode, 'none')
        reads++
        await new Promise(resolve => { finish = resolve })
        return {
          cursor: 4,
          data: { readEvents: async (from, to) => { assert.deepEqual([from, to], [0, 5]); return baseline } },
          get events() { throw Error('do not materialize deprecated history') },
          [Symbol.dispose]() { disposed++ },
        }
      },
      readSession: () => assert.fail('full replay is unnecessary'),
    }),
    reconcile: (task, events) => { assert.strictEqual(events, baseline); settled.push(task.taskId) },
  })
  t.after(() => monitor.stop())
  monitor.start()
  monitor.start()
  t.mock.timers.tick(2000)
  const api = monitor.read('s')
  t.mock.timers.tick(5000)
  assert.equal(reads, 1)
  finish()
  assert.deepEqual(await api, baseline)
  await flush()
  assert.deepEqual(settled, ['a', 'b'])
  assert.equal(disposed, 1)
  t.mock.timers.tick(2000)
  await flush()
  assert.equal(reads, 1)
  t.mock.timers.tick(30_000)
  await flush()
  assert.equal(reads, 2)
  monitor.stop()
  finish()
  await flush()
  assert.equal(disposed, 2)
  assert.deepEqual(settled, ['a', 'b'])
  t.mock.timers.tick(60_000)
  assert.equal(reads, 2)
})

test('slow legacy reads cool down across callers, and the next read recovers', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 })
  let count = 0
  const monitor = createTaskMonitor({
    query: () => ({ readSession: async () => {
      count++
      t.mock.timers.tick(1300)
      return { events: [] }
    } }),
  })
  assert.deepEqual(await monitor.read('s'), [])
  assert.equal(await monitor.read('s'), null)
  assert.equal(count, 1)
  t.mock.timers.tick(6500)
  assert.deepEqual(await monitor.read('s'), [])
  assert.equal(count, 2)
  monitor.stop()
})

test('moving from the queue to steer is not a cancellation, even across cuts', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 })
  const splice = (target, ids, removedCount = 0, outcome) => ({
    type: 'agent/inbox/spliced', time: Date.now(),
    data: { target, start: 0, inserted: ids.map(rpcId => ({ source: { rpcId } })), removedCount, outcome },
  })
  const moved = [splice('next-turn', ['a']), splice('next-turn', [], 1, 'canceled')]
  assert.equal(inboxCancelled(moved, 'a'), false)
  moved.push(splice('next-step', ['a']))
  t.mock.timers.tick(2000)
  assert.equal(inboxCancelled(moved, 'a'), false)
  const claimed = [...moved, splice('next-step', [], 1)]
  const removed = [...moved, splice('next-step', [], 1, 'canceled')]
  t.mock.timers.tick(2000)
  assert.equal(inboxCancelled(claimed, 'a'), false)
  assert.equal(inboxCancelled(removed, 'a'), true)
})

test('steer guards wait for the previous cut and coalesce on a new observation', async () => {
  let reads = 0
  let finish
  const event = (turn) => ({ seq: 0, type: 'turn/start', data: { turn } })
  const monitor = createTaskMonitor({
    query: () => ({ readSession: async () => {
      if (++reads === 1) await new Promise(resolve => { finish = resolve })
      return { events: [event(reads)] }
    } }),
  })
  const older = monitor.read('s')
  const guard = monitor.read('s', { fresh: true })
  const concurrent = monitor.read('s', { fresh: true })
  assert.equal(reads, 1)
  finish()
  assert.deepEqual(await older, [event(1)])
  assert.deepEqual(await guard, [event(2)])
  assert.deepEqual(await concurrent, [event(2)])
  assert.equal(reads, 2)
  monitor.stop()
})

test('idle sweeps perform no session reads and stop cancels pending fresh reads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0
  let finish
  const monitor = createTaskMonitor({
    tasks: { activeAll: () => [] },
    query: () => ({ readSession: async () => {
      reads++
      await new Promise(resolve => { finish = resolve })
      return { events: [] }
    } }),
  })
  monitor.start()
  t.mock.timers.tick(2000)
  await flush()
  assert.equal(reads, 0)
  const older = monitor.read('s')
  const newer = monitor.read('s', { fresh: true })
  monitor.stop()
  finish()
  assert.equal(await older, null)
  assert.equal(await newer, null)
  assert.equal(reads, 1)
})

test('a full DSH read must cover exactly zero through the cursor, including on the first read', async t => {
  const events = [{ seq: 1 }]
  for (const query of [
    { readSession: () => ({ events }) },
    { observeSession: () => ({ cursor: 1, events }) },
    { observeSession: () => ({ cursor: 1, data: { readEvents: () => events } }) },
    { observeSession: () => ({ cursor: 2, events: [{ seq: 0 }, { seq: 1 }] }) },
    { observeSession: () => ({ cursor: 2, events: [{ seq: 0 }, { seq: 2 }, { seq: 2 }] }) },
  ]) {
    const monitor = createTaskMonitor({ query })
    t.after(() => monitor.stop())
    assert.equal(await monitor.read('s'), null)
  }
})
