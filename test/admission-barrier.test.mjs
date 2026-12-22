import assert from 'node:assert/strict'
import test from 'node:test'
import { canAdmitQueue, lateAdmissionPatch } from '../lib/admission-barrier.js'

const task = (id, sourceId, extra = {}) => ({
  taskId: id, sessionId: 's', sourceId, status: 'running', deliver: 'queue', ...extra,
})

test('a confirming task blocks every source until evidence clears it', () => {
  const confirming = task('a', 'src-1', { deliveryPending: true, dispatchPhase: 'confirming' })
  assert.equal(canAdmitQueue([confirming], 's', 'src-2').code, 'session-delivery-unconfirmed')
  assert.equal(canAdmitQueue([confirming], 's', 'src-1').code, 'session-delivery-unconfirmed')
  const active = task('a', 'src-1', { dispatchPhase: 'confirming', deliveryPending: false })
  assert.equal(canAdmitQueue([active], 's', 'src-2').code, 'session-source-busy')
  assert.equal(canAdmitQueue([active], 's', 'src-1').ok, true)
})

test('an unknown task blocks only while the host has proved it still owns work', () => {
  const unknown = task('a', 'src-1', { status: 'unknown' })
  assert.equal(canAdmitQueue([unknown], 's', 'src-2').ok, true)
  unknown.admissionHold = true
  assert.equal(canAdmitQueue([unknown], 's', 'src-2').code, 'session-delivery-unconfirmed')
})


test('late live user evidence converts only an unknown admission hold', () => {
  const held = task('a', 'src-1', { status: 'unknown', admissionHold: true })
  const receipt = { seq: 1, type: 'user/message', data: { source: { rpcId: 'a' } } }
  assert.deepEqual(lateAdmissionPatch(held, receipt), { admissionHold: false, admissionActive: true })
  assert.equal(lateAdmissionPatch(held, { ...receipt, data: { source: { rpcId: 'b' } } }), null)
  assert.equal(lateAdmissionPatch({ ...held, status: 'running', admissionHold: false }, receipt), null)
})

test('an unknown task converted to admissionActive still blocks other sources only', () => {
  const held = task('a', 'src-1', { status: 'unknown', admissionHold: false, admissionActive: true })
  assert.equal(canAdmitQueue([held], 's', 'src-2').code, 'session-source-busy')
  assert.equal(canAdmitQueue([held], 's', 'src-1').ok, true)
})


test('late inbox insertion is also late evidence, while a canceled insertion is not', () => {
  const held = task('a', 'src-1', { status: 'unknown', admissionHold: true })
  const insert = { seq: 1, type: 'agent/inbox/spliced', data: { inserted: [{ source: { rpcId: 'a' } }] } }
  assert.deepEqual(lateAdmissionPatch(held, insert), { admissionHold: false, admissionActive: true })
  assert.equal(lateAdmissionPatch(held, { ...insert, data: { ...insert.data, outcome: 'canceled' } }), null)
})
