import assert from 'node:assert/strict'
import test from 'node:test'
import { decideSnapshot, nextAccepted } from '../lib/admission-reducer.js'

test('snapshot admission uses the persisted cursor and rejects stale versions', () => {
  const seeded = { version: 1, throughSeq: 3, acceptedAt: 10 }
  assert.equal(decideSnapshot(seeded, { version: 1, throughSeq: 1, observedAt: 20, authoritative: true }).rollback, true)
  assert.equal(decideSnapshot(seeded, { version: 1, throughSeq: 1, observedAt: 5 }).accept, false)
  const next = nextAccepted(seeded, { snapshotVersion: 2, snapshotIssuedThrough: 5 }, 1, true, 20)
  assert.equal(next.floorVersion, 6)
  assert.equal(decideSnapshot(next, { version: 5, throughSeq: 4, observedAt: 30 }).accept, false)
  assert.equal(decideSnapshot(next, { version: 6, throughSeq: 3, observedAt: 30, authoritative: true }).accept, true)
})
