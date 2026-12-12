import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createStore } from '../lib/store.js'

const tempStore = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-store-'))
  const store = createStore({ dir })
  return { dir, store }
}

test('creates a source with exactly one active token', () => {
  const { store } = tempStore()
  const created = store.createSource({ name: 'Codex Desktop', origin: 'thread-1' })
  assert.equal(created.source.name, 'Codex Desktop')
  assert.equal(created.source.grants.length, 0)
  assert.equal(created.source.activeToken.id, created.token.id)
  assert.match(created.raw, /^dsg_/)
  assert.equal(store.listSources().length, 1)
  assert.equal(store.listSources()[0].activeToken.id, created.token.id)
  store.close()
})

test('verifies the raw token and rejects a tampered one', () => {
  const { store } = tempStore()
  const created = store.createSource({ name: 'A' })
  const verified = store.verify(created.raw)
  assert.equal(verified.source.id, created.source.id)
  assert.equal(store.verify(created.raw.slice(0, -1) + (created.raw.endsWith('a') ? 'b' : 'a')), null)
  assert.equal(store.verify(''), null)
  store.close()
})

test('rotating a source revokes the previous token', () => {
  const { store } = tempStore()
  const created = store.createSource({ name: 'A' })
  const rotated = store.rotateToken(created.source.id)
  assert.equal(store.verify(created.raw), null)
  assert.equal(store.verify(rotated.raw).source.id, created.source.id)
  assert.equal(store.listSources()[0].activeToken.id, rotated.token.id)
  const tokens = store.readState().tokens
  assert.equal(tokens.filter((token) => token.sourceId === created.source.id && token.revokedAt === null).length, 1)
  store.close()
})

test('revocation and expiry disable a token', async () => {
  const { store } = tempStore()
  const created = store.createSource({ name: 'A', ttlMs: 1 })
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(store.verify(created.raw), null)
  const persistent = store.createSource({ name: 'B' })
  assert.ok(store.verify(persistent.raw))
  store.revokeToken(persistent.token.id)
  assert.equal(store.verify(persistent.raw), null)
  store.close()
})

test('grants belong to one source with per-grant settings', () => {
  const { store } = tempStore()
  const a = store.createSource({ name: 'A' })
  const b = store.createSource({ name: 'B' })
  const grant = store.addGrant(a.source.id, { sessionId: 'session-1', title: 'One' })
  assert.equal(grant.allowSteer, false)
  assert.equal(grant.approvalMode, 'delegated')
  assert.equal(grant.maxPendingPerSource, 3)
  const updated = store.updateGrant(a.source.id, 'session-1', { allowSteer: true, approvalMode: 'human', maxPendingPerSource: 9 })
  assert.equal(updated.allowSteer, true)
  assert.equal(updated.approvalMode, 'human')
  assert.equal(updated.maxPendingPerSource, 9)
  assert.equal(store.updateGrant(a.source.id, 'session-1', { maxPendingPerSource: 99 }).maxPendingPerSource, 20)
  assert.equal(store.listGrants(a.source.id).length, 1)
  assert.equal(store.listGrants(b.source.id).length, 0)
  assert.equal(store.getGrant(b.source.id, 'session-1'), null)
  assert.equal(store.removeGrant(a.source.id, 'session-1'), true)
  assert.equal(store.listGrants(a.source.id).length, 0)
  store.close()
})

test('rotating a source keeps its session grants', () => {
  const { store } = tempStore()
  const created = store.createSource({ name: 'A' })
  store.addGrant(created.source.id, { sessionId: 'session-1', title: 'One' })
  store.rotateToken(created.source.id)
  assert.equal(store.listGrants(created.source.id).length, 1)
  store.close()
})

test('records connections and aggregates per source and token', () => {
  const { dir, store } = tempStore()
  const created = store.createSource({ name: 'A' })
  store.recordConnection({ sourceId: created.source.id, sourceName: 'A', tokenId: created.token.id, method: 'GET', path: '/v1/me', status: 200, remote: '127.0.0.1', latencyMs: 3 })
  store.recordConnection({ sourceId: created.source.id, sourceName: 'A', tokenId: created.token.id, method: 'GET', path: '/v1/sessions', status: 401, remote: '127.0.0.1', latencyMs: 2 })
  const listed = store.listSources()[0]
  assert.equal(listed.stats.requests, 2)
  assert.equal(listed.stats.failures, 1)
  const recent = store.recentConnections(10, created.source.id)
  assert.equal(recent.length, 2)
  assert.equal(recent[0].path, '/v1/sessions')
  assert.ok(fs.existsSync(path.join(dir, 'connections.jsonl')))
  store.close()
})

test('persists sources, tokens, and grants across store instances', () => {
  const { dir, store } = tempStore()
  const created = store.createSource({ name: 'Persisted' })
  store.addGrant(created.source.id, { sessionId: 'session-1', title: 'One' })
  store.close()
  const reopened = createStore({ dir })
  const verified = reopened.verify(created.raw)
  assert.equal(verified.source.name, 'Persisted')
  assert.equal(reopened.listGrants(created.source.id).length, 1)
  reopened.close()
})

test('rejects malformed source names', () => {
  const { store } = tempStore()
  assert.throws(() => store.createSource({ name: '   ' }), /1-80/)
  assert.throws(() => store.createSource({ name: 'x'.repeat(81) }), /1-80/)
  store.close()
})
