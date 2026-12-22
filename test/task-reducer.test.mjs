import assert from 'node:assert/strict'
import test from 'node:test'
import { reduceTaskSettlement } from '../lib/task-reducer.js'

const ev = (seq, type, data = {}, time = 1000 + seq) => ({ seq, type, time, data })
const base = () => ({
  taskId: 'tsk_1', sourceId: 'src', sessionId: 's', status: 'queued',
  deliver: 'queue', createdAt: 1000, updatedAt: 1000, delivered: false,
})

test('the pure task reducer folds a queue turn from start to completed', () => {
  const task = base()
  const before = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'user/message', { turn: 1, source: { rpcId: 'tsk_1' } }),
  ]
  assert.deepEqual(reduceTaskSettlement(task, before, { observedAt: 2000 }), {
    status: 'running', turn: 1, delivered: true, deliveryPending: false,
  })
  const withText = [...before, ev(3, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'hi' }] } })]
  assert.deepEqual(reduceTaskSettlement(task, withText, { observedAt: 2000 }), {
    status: 'running', turn: 1, delivered: true, partialResult: 'hi', deliveryPending: false,
  })
  const done = [...withText, ev(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } })]
  assert.deepEqual(reduceTaskSettlement(task, done, { observedAt: 2000 }), {
    status: 'completed', turn: 1, delivered: true, result: 'hi', deliveryPending: false,
  })
})

test('the pure task reducer settles steer only with a valid first receipt', () => {
  const task = { ...base(), deliver: 'steer', parentTurn: 1, status: 'running', delivered: true }
  const receipt = ev(2, 'user/message', { turn: 1, source: { rpcId: 'tsk_1' } }, 1100)
  assert.deepEqual(reduceTaskSettlement(task, [receipt], { observedAt: 2000 }), {
    status: 'completed', receiptState: 'observed', observedTurn: 1, result: null, delivered: true, deliveryPending: false,
  })
  assert.deepEqual(reduceTaskSettlement(task, [ev(2, 'user/message', { turn: 2, source: { rpcId: 'tsk_1' } }, 1100)], { observedAt: 2000 }), {
    status: 'failed', receiptState: 'unconfirmed', error: 'steer-receipt-unconfirmed', deliveryPending: false,
  })
  assert.equal(reduceTaskSettlement(task, [], { observedAt: 2000, steerTimeoutMs: 30_000 }), null)
  assert.deepEqual(reduceTaskSettlement(task, [], { observedAt: 31_000, steerTimeoutMs: 30_000 }), {
    status: 'failed', receiptState: 'unconfirmed', error: 'steer-receipt-unconfirmed', deliveryPending: false,
  })
  assert.equal(reduceTaskSettlement({ ...task, status: 'completed' }, [receipt]), null)
})

test('a same-text turn change is not skipped and invalidates approval ownership', () => {
  const task = { ...base(), status: 'running', turn: 3, delivered: true, partialResult: 'abc' }
  const events = [
    ev(1, 'turn/start', { turn: 4 }),
    ev(2, 'user/message', { turn: 4, source: { rpcId: 'tsk_1' } }),
    ev(3, 'assistant/message', { turn: 4, message: { content: [{ type: 'text', text: 'abc' }] } }),
  ]
  const patch = reduceTaskSettlement(task, events, { observedAt: 5000 })
  assert.equal(patch.turn, 4)
  assert.equal(patch.approvalInvalidated, true)
})

test('a later turn cannot claim an earlier turnless receipt or contribute text', () => {
  const events = [
    ev(0, 'user/message', { source: { rpcId: 'tsk_1' } }),
    ev(1, 'turn/start', { turn: 4 }),
    ev(2, 'assistant/message', { turn: 4, message: { content: [{ type: 'text', text: 'other' }] } }),
  ]
  const steer = { ...base(), deliver: 'steer', parentTurn: 4, status: 'running' }
  assert.equal(reduceTaskSettlement(steer, events).receiptState, 'unconfirmed')
  const queue = reduceTaskSettlement(base(), events)
  assert.equal(queue.turn, null)
  assert.equal(queue.partialResult, undefined)
})
