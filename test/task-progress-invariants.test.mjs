import assert from 'node:assert/strict'
import test from 'node:test'
import { createTaskProgress } from '../lib/task-progress.js'

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'unknown'])

const random = (seed) => {
  let value = seed >>> 0
  return () => {
    value = (value + 0x6d2b79f5) >>> 0
    let mixed = value
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

test('seeded out-of-order snapshot interleavings never move a task backwards', () => {
  const script = [
    { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } },
    { seq: 2, type: 'user/message', time: 1000, data: { turn: 1, source: { rpcId: 'tsk_i' } } },
    { seq: 3, type: 'assistant/message', time: 1000, data: { turn: 1, message: { content: [{ type: 'text', text: 'abc' }] } } },
    { seq: 4, type: 'assistant/message', time: 1000, data: { turn: 1, message: { content: [{ type: 'text', text: 'def' }] } } },
    { seq: 5, type: 'turn/end', time: 1000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]

  for (let seed = 1; seed <= 40; seed += 1) {
    const rand = random(seed)
    let task = {
      taskId: 'tsk_i', sessionId: 's', sourceId: 'src', status: 'queued',
      delivered: false, createdAt: 1000, updatedAt: 1000,
    }
    const tasks = {
      get: (taskId) => taskId === task.taskId ? { ...task } : null,
      update: (taskId, patch) => {
        if (taskId !== task.taskId) return null
        task = { ...task, ...patch, updatedAt: 1000 }
        return { ...task }
      },
      active: () => TERMINAL.has(task.status) ? [] : [{ ...task }],
      activeAll: () => TERMINAL.has(task.status) ? [] : [{ ...task }],
    }
    let clock = 1000
    const progress = createTaskProgress({ tasks, steerTimeoutMs: 30_000, now: () => clock })
    const log = []
    let next = 0
    let version = 0
    const pending = []
    let sawProgress = false

    const apply = (snapshot) => {
      const beforeTerminal = TERMINAL.has(task.status)
      const beforeStatus = task.status
      const beforeText = task.partialResult || ''
      clock += 1
      progress.reconcile({ taskId: task.taskId }, snapshot.events, {
        observedAt: snapshot.observedAt, snapshotVersion: snapshot.version,
      })
      if (beforeTerminal) assert.equal(task.status, beforeStatus, `seed ${seed}: terminal state changed`)
      if (sawProgress && !TERMINAL.has(beforeStatus)) {
        assert.notEqual(task.status, 'queued', `seed ${seed}: progress went back to queued`)
        assert.ok((task.partialResult || '').length >= beforeText.length,
          `seed ${seed}: partial result shrank (${beforeText} -> ${task.partialResult || ''})`)
      }
      if (task.status === 'running' || task.status === 'completed') sawProgress = true
    }

    for (let step = 0; step < 90; step += 1) {
      const choice = rand()
      if (next < script.length && choice < 0.4) {
        log.push(script[next])
        next += 1
        clock += 1
      } else if (choice < 0.72) {
        version += 1
        pending.push({ version, observedAt: clock, events: [...log] })
        clock += 1
      } else if (pending.length > 0) {
        const index = Math.floor(rand() * pending.length)
        const snapshot = pending.splice(index, 1)[0]
        apply(snapshot)
      }
      if (sawProgress) {
        assert.notEqual(task.status, 'queued', `seed ${seed}: queued state after progress`)
      }
    }

    while (pending.length > 0) apply(pending.shift())
    if (task.status !== 'completed') {
      version += 1
      apply({ version, observedAt: clock, events: [...log] })
    }
    assert.equal(task.status, 'completed', `seed ${seed}: final complete snapshot was not applied`)
    assert.equal(task.result, 'abcdef')
  }
})

test('a real rollback invalidates older in-flight snapshots and clears derived fields', () => {
  let task = {
    taskId: 'tsk_r', sessionId: 's', sourceId: 'src', status: 'queued',
    delivered: false, createdAt: 1000, updatedAt: 1000,
  }
  const tasks = {
    get: (taskId) => taskId === task.taskId ? { ...task } : null,
    update: (taskId, patch) => {
      task = { ...task, ...patch, updatedAt: 1000 }
      return { ...task }
    },
    active: () => [{ ...task }],
    activeAll: () => [{ ...task }],
  }
  let clock = 1000
  const progress = createTaskProgress({ tasks, now: () => clock })
  const base = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { turn: 1, source: { rpcId: 'tsk_r' } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'old' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const first = progress.reconcile({ taskId: 'tsk_r' }, base.slice(0, 3), { observedAt: clock, snapshotVersion: 1 })
  assert.equal(first.accepted, true)
  assert.equal(task.status, 'running')
  assert.equal(task.partialResult, 'old')
  clock = 1001
  const shortRead = progress.reconcile({ taskId: 'tsk_r' }, [{ seq: 1, type: 'turn/start', data: { turn: 1 } }],
    { observedAt: clock, snapshotVersion: 2, snapshotIssuedThrough: 5 })
  assert.equal(shortRead.accepted, false)
  assert.equal(task.status, 'running')
  const rolledBack = progress.reconcile({ taskId: 'tsk_r' }, [{ seq: 1, type: 'turn/start', data: { turn: 1 } }],
    { observedAt: clock, snapshotVersion: 2, snapshotIssuedThrough: 5, authoritative: true })
  assert.equal(rolledBack.accepted, true)
  assert.equal(task.status, 'queued')
  assert.equal(task.partialResult, undefined)
  clock = 1002
  const stale = progress.reconcile({ taskId: 'tsk_r' }, base, { observedAt: clock, snapshotVersion: 4 })
  assert.equal(stale.accepted, false)
  assert.equal(task.status, 'queued')
  clock = 1003
  const fresh = progress.reconcile({ taskId: 'tsk_r' }, base, { observedAt: clock, snapshotVersion: 6 })
  assert.equal(fresh.accepted, true)
  assert.equal(task.status, 'completed')
})

test('a failed rollback cleanup keeps the ledger and retries on the next snapshot', () => {
  let task = {
    taskId: 'tsk_clean', sessionId: 's', sourceId: 'src', status: 'queued',
    delivered: false, createdAt: 1000, updatedAt: 1000,
  }
  let failCleanup = true
  const apply = (taskId, patch) => {
    task = { ...task, ...patch, updatedAt: 1000 }
    return { ...task }
  }
  const tasks = {
    get: (taskId) => taskId === task.taskId ? { ...task } : null,
    update: (taskId, patch) => apply(taskId, patch),
    updateChecked: (taskId, patch) => {
      if (failCleanup && patch.delivered === false && patch.turn === undefined
        && 'partialResult' in patch && patch.status === 'queued') {
        failCleanup = false
        return { ok: false, task: { ...task } }
      }
      return { ok: true, task: apply(taskId, patch) }
    },
    active: () => [{ ...task }],
    activeAll: () => [{ ...task }],
  }
  let clock = 1000
  const progress = createTaskProgress({ tasks, now: () => clock })
  const running = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { turn: 1, source: { rpcId: 'tsk_clean' } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'old' }] } } },
  ]
  progress.reconcile({ taskId: 'tsk_clean' }, running, { observedAt: 1000, snapshotVersion: 1 })
  assert.equal(task.status, 'running')
  clock = 1001
  const failed = progress.reconcile({ taskId: 'tsk_clean' }, [{ seq: 1, type: 'turn/start', data: { turn: 1 } }],
    { observedAt: 1001, snapshotVersion: 2, authoritative: true })
  assert.equal(failed.accepted, false)
  assert.equal(task.status, 'running')
  assert.equal(task.partialResult, 'old')
  clock = 1002
  const retried = progress.reconcile({ taskId: 'tsk_clean' }, [{ seq: 1, type: 'turn/start', data: { turn: 1 } }],
    { observedAt: 1002, snapshotVersion: 2, authoritative: true })
  assert.equal(retried.accepted, true)
  assert.equal(task.status, 'queued')
  assert.equal(task.partialResult, undefined)
})

test('late evidence turns an unknown admission hold into active occupancy without reviving the task', () => {
  let task = {
    taskId: 'tsk_h', sessionId: 's', sourceId: 'src', status: 'unknown', createdAt: 1000,
    updatedAt: 1000, admissionHold: true, deliveryPending: false,
  }
  let commits = 0
  const tasks = {
    get: () => ({ ...task }), active: () => [], all: () => [{ ...task }],
    update: () => ({ ...task }),
    commitBatch: (plan) => {
      commits += 1
      for (const update of plan.updates) task = { ...task, ...update.patch }
      return { ok: true, tasks: [] }
    },
  }
  const progress = createTaskProgress({ tasks, now: () => 2000 })
  const out = progress.recordSnapshot('s', 1, 2, 2000, 1, [
    { seq: 1, type: 'user/message', data: { turn: 1, source: { rpcId: 'tsk_h' } } },
  ])
  assert.equal(out.ok, true)
  assert.equal(commits, 1)
  assert.equal(task.status, 'unknown')
  assert.equal(task.admissionHold, false)
  assert.equal(task.admissionActive, true)
})

test('a snapshot is not admitted until the settlement write succeeds', () => {
  let task = {
    taskId: 'tsk_late', sessionId: 's', sourceId: 'src', status: 'queued',
    deliver: 'queue', createdAt: 1000, updatedAt: 1000, delivered: false,
  }
  let failWrite = true
  const tasks = {
    get: () => ({ ...task }), active: () => [{ ...task }], activeAll: () => [{ ...task }], all: () => [{ ...task }],
    update: (id, patch) => (task = { ...task, ...patch }, { ...task }),
    updateChecked: (id, patch) => {
      if (failWrite) return { ok: false, task: { ...task } }
      task = { ...task, ...patch }; return { ok: true, task: { ...task } }
    },
  }
  const progress = createTaskProgress({ tasks, now: () => 2000 })
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { turn: 1, source: { rpcId: 'tsk_late' } } },
  ]
  const failed = progress.reconcile({ taskId: 'tsk_late' }, events, { observedAt: 2000, snapshotVersion: 1 })
  assert.equal(failed.accepted, false)
  assert.equal(progress.acceptedSnapshot('tsk_late'), null)
  assert.equal(task.status, 'queued')
  failWrite = false
  const ok = progress.reconcile({ taskId: 'tsk_late' }, events, { observedAt: 2000, snapshotVersion: 1 })
  assert.equal(ok.accepted, true)
  assert.equal(progress.acceptedSnapshot('tsk_late').throughSeq, 2)
  assert.equal(task.status, 'running')
})

test('recordSnapshot batches all rollback resets and leaves the ledger alone when the batch fails', () => {
  const make = (id) => ({ taskId: id, sessionId: 's', sourceId: 'src', status: 'queued', deliver: 'queue', createdAt: 1000, updatedAt: 1000, delivered: false })
  let stateMap = new Map([['a', make('a')], ['b', make('b')]])
  let commits = 0
  let failBatch = false
  const all = () => [...stateMap.values()].map((task) => ({ ...task }))
  const repository = {
    get: (id) => stateMap.has(id) ? { ...stateMap.get(id) } : null,
    active: all, activeAll: all, all,
    update: (id, patch) => { stateMap.set(id, { ...stateMap.get(id), ...patch }); return { ...stateMap.get(id) } },
    updateChecked: (id, patch) => { stateMap.set(id, { ...stateMap.get(id), ...patch }); return { ok: true, task: { ...stateMap.get(id) } } },
    commitBatch: (plan) => {
      commits += 1
      if (failBatch) return { ok: false, tasks: [] }
      for (const update of plan.updates) stateMap.set(update.taskId, { ...stateMap.get(update.taskId), ...update.patch })
      return { ok: true, tasks: [] }
    },
  }
  let clock = 1000
  const progress = createTaskProgress({ tasks: repository, now: () => clock })
  for (const id of ['a', 'b']) {
    progress.reconcile({ taskId: id }, [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, type: 'user/message', data: { turn: 1, source: { rpcId: id } } },
    ], { observedAt: 1000, snapshotVersion: 1 })
  }
  clock = 2000
  const out = progress.recordSnapshot('s', 2, 1, 2000, 2, [])
  assert.equal(out.ok, true)
  assert.equal(commits, 1)
  assert.deepEqual(out.rollbacks.sort(), ['a', 'b'])
  assert.equal(progress.acceptedSnapshot('a').throughSeq, 1)
  assert.equal(stateMap.get('a').turn, undefined)
  failBatch = true
  clock = 3000
  const blocked = progress.recordSnapshot('s', 3, 0, 3000, 3, [])
  assert.equal(blocked.ok, false)
  assert.equal(commits, 2)
  assert.equal(progress.acceptedSnapshot('a').throughSeq, 1)
  assert.equal(progress.acceptedSnapshot('a').version, 2)
})

test('stateFor isolates sessions and keeps the same session state object', () => {
  const progress = createTaskProgress({ tasks: { get: () => null, active: () => [], activeAll: () => [] } })
  assert.equal(progress.stateFor('s'), progress.stateFor('s'))
  assert.notEqual(progress.stateFor('s'), progress.stateFor('other'))
})


test('a confirmed end releases admissionActive without reviving the unknown task', () => {
  let task = {
    taskId: 'tsk_h2', sessionId: 's', sourceId: 'src', status: 'unknown', createdAt: 1000,
    updatedAt: 1000, admissionActive: true, admissionHold: false, deliveryPending: false,
  }
  const tasks = {
    get: () => ({ ...task }), active: () => [], all: () => [{ ...task }],
    update: () => ({ ...task }),
    commitBatch: (plan) => { for (const u of plan.updates) task = { ...task, ...u.patch }; return { ok: true, tasks: [] } },
  }
  const progress = createTaskProgress({ tasks, now: () => 2000 })
  const out = progress.recordSnapshot('s', 1, 3, 2000, 1, [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { turn: 1, source: { rpcId: 'tsk_h2' } } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  assert.equal(out.ok, true)
  assert.equal(task.status, 'unknown')
  assert.equal(task.admissionActive, false)
})

test('ended evidence in the same baseline clears instead of marking admissionActive', () => {
  let task = {
    taskId: 'tsk_h3', sessionId: 's', sourceId: 'src', status: 'unknown', createdAt: 1000,
    updatedAt: 1000, admissionHold: true, deliveryPending: false,
  }
  const tasks = {
    get: () => ({ ...task }), active: () => [], all: () => [{ ...task }], update: () => ({ ...task }),
    commitBatch: (plan) => { for (const u of plan.updates) task = { ...task, ...u.patch }; return { ok: true, tasks: [] } },
  }
  const progress = createTaskProgress({ tasks, now: () => 2000 })
  const out = progress.recordSnapshot('s', 1, 3, 2000, 1, [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { turn: 1, source: { rpcId: 'tsk_h3' } } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  assert.equal(out.ok, true)
  assert.equal(task.admissionHold, false)
  assert.equal(task.admissionActive, false)
})

test('a delayed read cannot supersede live progress and a released hold leaves no ledger entry', () => {
  const rows = new Map([
    ['p', { taskId: 'p', sessionId: 's', status: 'running', turn: 1, partialResult: 'answer' }],
    ['h', { taskId: 'h', sessionId: 's', status: 'unknown', admissionHold: true }],
  ])
  const progress = createTaskProgress({ tasks: {
    get: id => rows.get(id),
    commitBatch: ({ updates }) => {
      for (const { taskId, patch } of updates) Object.assign(rows.get(taskId), patch)
      return { ok: true }
    },
  } })
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { source: { rpcId: 'p' } } },
    { seq: 2, type: 'user/message', data: { source: { rpcId: 'h' } } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'answer' }] } } },
  ]
  progress.stateFor('s').cursor.cursor = 3
  const stale = progress.reconcileMany(rows.values(), events.slice(0, 3), { snapshotVersion: 1 })
  assert.deepEqual(stale.map(r => r.accepted), [false, false])
  assert.equal(rows.get('h').admissionHold, true)
  assert.equal(rows.get('p').partialResult, 'answer')
  progress.reconcileMany([rows.get('h')], events, { snapshotVersion: 2 })
  assert.equal(progress.acceptedSnapshot('h').throughSeq, 3)
  events.push({ seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  progress.reconcileMany([rows.get('h')], events, { snapshotVersion: 3 })
  assert.equal(rows.get('h').admissionActive, false)
  assert.equal(progress.acceptedSnapshot('h'), null)
})
