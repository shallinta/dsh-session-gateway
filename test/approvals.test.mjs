import assert from 'node:assert/strict'
import test from 'node:test'
import { createApprovalBroker } from '../lib/approvals.js'

const storeFor = (mode = 'delegated') => ({
  listSources: () => [{ id: 'src', name: 'Source', activeToken: { scopes: ['approvals:decide'] } }],
  getGrant: () => ({ approvalMode: mode }),
})

const tasksFor = (status = 'running') => ({
  active: () => [{ taskId: 'tsk_parent', sourceId: 'src', sessionId: 'session-1', status, turn: 1 }],
  get: () => ({ taskId: 'tsk_parent', status, turn: 1 }),
  update: () => {},
})

const request = (callId = 'call-1') => ({
  callId,
  toolName: 'shell',
  reason: 'run tests',
  agent: { id: 'session-1' },
})

test('approval broker takes over, resolves approve once, and falls back after expiry', async () => {
  const broker = createApprovalBroker({ store: storeFor(), tasks: tasksFor(), timeoutMs: 30 })
  const pending = broker.handle(request('call-approve'), () => Promise.resolve('human'))
  const listed = broker.list('src', 'pending')
  assert.equal(listed.length, 1)
  assert.equal(listed[0].toolName, 'shell')
  assert.equal(listed[0].state, 'pending')

  const decided = broker.decide('src', listed[0].approvalId, 'approve', 'test')
  assert.equal(decided.ok, true)
  assert.equal(decided.approval.state, 'decided')
  assert.equal(decided.approval.outcome, 'allowed-once')
  assert.equal(await pending, 'allowed-once')
  assert.equal(broker.decide('src', listed[0].approvalId, 'reject').code, 'approval-not-pending')

  let nextCalls = 0
  const timedOut = broker.handle(request('call-timeout'), () => { nextCalls += 1; return Promise.resolve('human') })
  assert.equal(await timedOut, 'human')
  assert.equal(nextCalls, 1)
  assert.equal(broker.list('src', 'expired').length, 1)
})

test('approval broker falls through for human mode and ambiguous ownership', async () => {
  const human = createApprovalBroker({ store: storeFor('human'), tasks: tasksFor(), timeoutMs: 30 })
  let nextCalls = 0
  assert.equal(await human.handle(request(), () => { nextCalls += 1; return Promise.resolve('human') }), 'human')
  assert.equal(nextCalls, 1)

  const ambiguous = createApprovalBroker({
    store: storeFor(),
    tasks: {
      active: () => [
        { taskId: 'a', sourceId: 'src', sessionId: 'session-1', status: 'running' },
        { taskId: 'b', sourceId: 'src', sessionId: 'session-1', status: 'running' },
      ],
      update: () => {},
    },
    timeoutMs: 30,
  })
  let ambiguousNext = 0
  assert.equal(await ambiguous.handle(request(), () => { ambiguousNext += 1; return Promise.resolve('human') }), 'human')
  assert.equal(ambiguousNext, 1)

  const queued = createApprovalBroker({
    store: storeFor(),
    tasks: tasksFor('queued'),
    timeoutMs: 30,
  })
  let queuedNext = 0
  assert.equal(await queued.handle(request(), () => { queuedNext += 1; return Promise.resolve('human') }), 'human')
  assert.equal(queuedNext, 1)

  const crossSource = createApprovalBroker({
    store: storeFor(),
    tasks: {
      active: () => [
        { taskId: 'a', sourceId: 'src', sessionId: 'session-1', status: 'running' },
        { taskId: 'b', sourceId: 'src-2', sessionId: 'session-1', status: 'running' },
      ],
      update: () => {},
    },
    timeoutMs: 30,
  })
  let crossNext = 0
  assert.equal(await crossSource.handle(request(), () => { crossNext += 1; return Promise.resolve('human') }), 'human')
  assert.equal(crossNext, 1)
})

test('closing an approval for a finished task hands it back to the human chain', async () => {
  const updates = []
  const tasks = {
    active: () => [{ taskId: 'tsk_parent', sourceId: 'src', sessionId: 'session-1', status: 'running', turn: 1 }],
    update: (taskId, patch) => { updates.push({ taskId, patch }); return { taskId, ...patch } },
  }
  const broker = createApprovalBroker({ store: storeFor(), tasks, timeoutMs: 1000 })
  const pending = broker.handle(request('call-close'), () => Promise.resolve('human'))
  assert.equal(broker.list('src', 'pending').length, 1)
  const writesBeforeClose = updates.length
  broker.closeForTask('tsk_parent')
  assert.equal(await pending, 'human')
  assert.equal(broker.list('src', 'pending').length, 0)
  assert.equal(broker.list('src', 'cancelled').length, 1)
  assert.equal(updates.length, writesBeforeClose)
})

test('deciding an approval revalidates the unique running owner', async () => {
  const state = { status: 'running', turn: 1 }
  const tasks = {
    active: () => [{ taskId: 'tsk_parent', sourceId: 'src', sessionId: 'session-1', status: state.status, turn: state.turn }],
    get: () => ({ taskId: 'tsk_parent', sourceId: 'src', status: state.status, turn: state.turn }),
    update: () => {},
  }
  const broker = createApprovalBroker({ store: storeFor(), tasks, timeoutMs: 1000 })
  const pending = broker.handle(request('call-revalidate'), () => Promise.resolve('human'))
  const [row] = broker.list('src', 'pending')
  state.status = 'queued'
  const result = broker.decide('src', row.approvalId, 'approve')
  assert.equal(result.ok, false)
  assert.equal(result.state, 'superseded')
  assert.equal(await pending, 'human')
  assert.equal(broker.list('src', 'pending').length, 0)
  assert.equal(broker.list('src', 'superseded').length, 1)
})

test('approval history does not leak to a different task with the same callId', async () => {
  let task = { taskId: 'tsk_1', sourceId: 'src', sessionId: 'session-1', status: 'running', turn: 1 }
  const tasks = {
    active: () => [{ ...task }],
    get: () => ({ ...task }),
    update: () => {},
  }
  const broker = createApprovalBroker({ store: storeFor(), tasks, timeoutMs: 1000 })
  const first = broker.handle(request('shared-call'), () => Promise.resolve('human'))
  const [firstRow] = broker.list('src', 'pending')
  assert.equal(broker.decide('src', firstRow.approvalId, 'approve').ok, true)
  assert.equal(await first, 'allowed-once')

  task = { ...task, taskId: 'tsk_2' }
  const second = broker.handle(request('shared-call'), () => Promise.resolve('human'))
  const rows = broker.list('src', 'pending')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].taskId, 'tsk_2')
  assert.equal(broker.decide('src', rows[0].approvalId, 'reject').ok, true)
  assert.equal(await second, 'rejected')
})

test('a failed approval decision save does not send allowed-once and returns to the human chain', async () => {
  const updates = []
  let failWrites = false
  const tasks = {
    ...tasksFor(),
    update: (taskId, patch) => { updates.push({ taskId, patch }); return { taskId, ...patch } },
    updateChecked: (taskId, patch) => {
      if (failWrites) return { ok: false, task: null }
      updates.push({ taskId, patch }); return { ok: true, task: { taskId, ...patch } }
    },
  }
  const broker = createApprovalBroker({ store: storeFor(), tasks, timeoutMs: 1000 })
  const pending = broker.handle(request('call-decide-fail'), () => Promise.resolve('human'))
  const row = broker.list('src', 'pending')[0]
  failWrites = true
  const result = broker.decide('src', row.approvalId, 'approve', 'test')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'task-persist-failed')
  assert.equal(await pending, 'human')
  assert.equal(broker.list('src', 'pending').length, 0)
})

test('a pending approval that cannot be stored goes straight to the human chain', async () => {
  const tasks = { ...tasksFor(), updateChecked: () => ({ ok: false, task: null }) }
  const broker = createApprovalBroker({ store: storeFor(), tasks, timeoutMs: 1000 })
  const result = broker.handle(request('call-register-fail'), () => Promise.resolve('human'))
  assert.equal(await result, 'human')
  assert.equal(broker.list('src', 'pending').length, 0)
})

test('a log generation change invalidates a pending approval before it can answer', async () => {
  let generation = 0
  const taskState = { taskId: 'tsk_parent', sourceId: 'src', sessionId: 'session-1', status: 'running', turn: 3 }
  const tasks = {
    active: () => [taskState],
    get: () => taskState,
    update: () => {},
  }
  const broker = createApprovalBroker({ store: storeFor(), tasks, timeoutMs: 1000, currentGeneration: () => generation })
  const pending = broker.handle(request('call-generation'), () => Promise.resolve('human'))
  const [row] = broker.list('src', 'pending')
  generation = 1
  const result = broker.decide('src', row.approvalId, 'approve')
  assert.equal(result.ok, false)
  assert.equal(result.state, 'superseded')
  assert.equal(await pending, 'human')
})

test('an approved call cannot be reused after the task moves to another turn', async () => {
  let generation = 0
  const taskState = { taskId: 'tsk_parent', sourceId: 'src', sessionId: 'session-1', status: 'running', turn: 3 }
  const tasks = { active: () => [taskState], get: () => taskState, update: () => {} }
  const broker = createApprovalBroker({ store: storeFor(), tasks, timeoutMs: 1000, currentGeneration: () => generation })
  const first = broker.handle(request('call-reuse'), () => Promise.resolve('human'))
  const [row] = broker.list('src', 'pending')
  assert.equal(broker.decide('src', row.approvalId, 'approve').ok, true)
  assert.equal(await first, 'allowed-once')
  taskState.turn = 4
  generation = 1
  const second = broker.handle(request('call-reuse'), () => Promise.resolve('human'))
  assert.equal(broker.list('src', 'pending').length, 1)
  assert.notEqual(await Promise.race([second, new Promise((resolve) => setTimeout(() => resolve('pending'), 20))]), 'allowed-once')
})
