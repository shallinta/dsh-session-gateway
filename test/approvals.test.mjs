import assert from 'node:assert/strict'
import test from 'node:test'
import { createApprovalBroker } from '../lib/approvals.js'

const storeFor = (mode = 'delegated') => ({
  listSources: () => [{ id: 'src', name: 'Source', activeToken: { scopes: ['approvals:decide'] } }],
  getGrant: () => ({ approvalMode: mode }),
  audit: () => {},
})

const tasksFor = (status = 'running') => ({
  active: () => [{ taskId: 'tsk_parent', sourceId: 'src', sessionId: 'session-1', status }],
  get: () => ({ taskId: 'tsk_parent', status }),
  update: () => {},
})

const request = (callId = 'call-1') => ({
  callId,
  toolName: 'shell',
  reason: 'run tests',
  agent: { session: { id: 'session-1' } },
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
})
