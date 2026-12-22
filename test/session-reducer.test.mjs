import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessionState, reduceSessionBaseline, reduceSessionDelta, reduceSessionObservation } from '../lib/session-reducer.js'


const task = () => ({
  taskId: 'tsk_s', sourceId: 'src', sessionId: 's', status: 'queued', deliver: 'queue',
  createdAt: 1000, updatedAt: 1000, delivered: false,
})
const ev = (seq, type, data = {}) => ({ seq, type, time: 1000 + seq, data })

test('a shadow baseline reducer projects a task and records its admitted snapshot', () => {
  let state = createSessionState(1)
  state = { ...state, tasks: { tsk_s: task() } }
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'user/message', { turn: 1, source: { rpcId: 'tsk_s' } }),
    ev(3, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'done' }] } }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  const out = reduceSessionBaseline(state, {
    kind: 'baseline', generation: 1, throughSeq: 4, snapshotVersion: 1, snapshotIssuedThrough: 1,
    observedAt: 2000, acceptedAt: 2000, events,
  })
  assert.equal(out.accepted, true)
  assert.equal(out.state.cursor.cursor, 4)
  assert.equal(out.state.tasks.tsk_s.status, 'completed')
  assert.equal(out.state.tasks.tsk_s.result, 'done')
  assert.ok(out.changed.includes('tsk_s'))
})

test('a later short baseline rolls the shadow task back and clears derived state', () => {
  let state = createSessionState(1)
  state = { ...state, tasks: { tsk_s: task() } }
  state = reduceSessionBaseline(state, {
    kind: 'baseline', generation: 1, throughSeq: 4, snapshotVersion: 1, snapshotIssuedThrough: 1,
    observedAt: 2000, acceptedAt: 2000,
    events: [ev(1, 'turn/start', { turn: 1 }), ev(2, 'user/message', { turn: 1, source: { rpcId: 'tsk_s' } })],
  }).state
  const out = reduceSessionBaseline(state, {
    kind: 'baseline', generation: 1, throughSeq: 1, snapshotVersion: 2, snapshotIssuedThrough: 2,
    observedAt: 2001, acceptedAt: 2001, events: [ev(1, 'turn/start', { turn: 1 })],
  })
  assert.equal(out.accepted, true)
  assert.equal(out.state.tasks.tsk_s.status, 'queued')
  assert.equal(out.state.tasks.tsk_s.delivered, false)
})


test('a shadow delta advances only contiguously and settles the same events as replay', () => {
  let state = createSessionState(1)
  state = { ...state, tasks: { tsk_s: task() } }
  state = reduceSessionBaseline(state, {
    kind: 'baseline', generation: 1, throughSeq: 0, snapshotVersion: 1, snapshotIssuedThrough: 1,
    observedAt: 2000, acceptedAt: 2000, events: [ev(0, 'turn/start', { turn: 1 })],
  }).state
  const gap = reduceSessionDelta(state, { kind: 'delta', generation: 1, fromSeq: 2, throughSeq: 2, events: [ev(2, 'user/message', { turn: 1, source: { rpcId: 'tsk_s' } })], observedAt: 2001 })
  assert.equal(gap.accepted, false)
  state = reduceSessionDelta(state, { kind: 'delta', generation: 1, fromSeq: 1, throughSeq: 1, events: [ev(1, 'user/message', { turn: 1, source: { rpcId: 'tsk_s' } })], observedAt: 2001 }).state
  state = reduceSessionDelta(state, { kind: 'delta', generation: 1, fromSeq: 2, throughSeq: 3, events: [
    ev(2, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'done' }] } }),
    ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ], observedAt: 2002 }).state
  assert.equal(state.cursor.cursor, 3)
  assert.equal(state.tasks.tsk_s.status, 'completed')
  assert.equal(state.tasks.tsk_s.result, 'done')
})

test('the shadow baseline reducer matches current task-progress reconcile for a clean snapshot', async () => {
  const { createTaskProgress } = await import('../lib/task-progress.js')
  let task = task0()
  const tasks = {
    get: (id) => id === task.taskId ? { ...task } : null,
    update: (id, patch) => (task = { ...task, ...patch, updatedAt: 1000 }, { ...task }),
    active: () => [{ ...task }],
    activeAll: () => [{ ...task }],
  }
  let clock = 2000
  const progress = createTaskProgress({ tasks, now: () => clock })
  const events = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'user/message', { turn: 1, source: { rpcId: 'tsk_s' } }),
    ev(3, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'done' }] } }),
    ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
  progress.reconcile({ taskId: 'tsk_s' }, events, {
    observedAt: clock, snapshotVersion: 1, snapshotIssuedThrough: 1,
  })
  let shadow = createSessionState(1)
  shadow = { ...shadow, tasks: { tsk_s: task0() } }
  shadow = reduceSessionBaseline(shadow, {
    kind: 'baseline', generation: 1, throughSeq: 4, snapshotVersion: 1, snapshotIssuedThrough: 1,
    observedAt: clock, acceptedAt: clock, events,
  }).state
  for (const key of ['status', 'delivered', 'turn', 'result']) {
    assert.equal(shadow.tasks.tsk_s[key], task[key], key)
  }
})

function task0() {
  return { taskId: 'tsk_s', sourceId: 'src', sessionId: 's', status: 'queued', deliver: 'queue', createdAt: 1000, updatedAt: 1000, delivered: false }
}


test('reduceSessionObservation is the single shadow entry for baselines and deltas', () => {
  let state = createSessionState(1)
  state = { ...state, tasks: { tsk_s: task() } }
  assert.equal(reduceSessionObservation(state, { kind: 'local', generation: 1 }).reason, 'observation-kind')
  const out = reduceSessionObservation(state, {
    kind: 'baseline', generation: 1, throughSeq: 0, snapshotVersion: 1,
    snapshotIssuedThrough: 1, observedAt: 2000, acceptedAt: 2000,
    events: [ev(0, 'turn/start', { turn: 1 })],
  })
  assert.equal(out.accepted, true)
  assert.equal(out.state.cursor.cursor, 0)
})
