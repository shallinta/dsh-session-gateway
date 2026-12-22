import assert from 'node:assert/strict'
import test from 'node:test'
import { emptyCursor, nextLogGeneration, reduceCursor } from '../lib/cursor-reducer.js'

test('only a contiguous prefix advances the pure session cursor', () => {
  let state = emptyCursor(1)
  assert.equal(reduceCursor(state, { kind: 'local', generation: 1, seq: 0 }).state.cursor, null)
  let out = reduceCursor(state, { kind: 'baseline', generation: 1, throughSeq: -1 })
  assert.equal(out.accepted, true)
  assert.equal(out.state.cursor, -1)
  state = out.state
  out = reduceCursor(state, { kind: 'delta', generation: 1, fromSeq: 0, throughSeq: 0 })
  assert.equal(out.accepted, true)
  assert.equal(out.state.cursor, 0)
  state = out.state
  assert.equal(reduceCursor(state, { kind: 'delta', generation: 1, fromSeq: 2, throughSeq: 2 }).reason, 'gap')
  assert.equal(reduceCursor(state, { kind: 'local', generation: 1, seq: 2 }).accepted, true)
  assert.equal(reduceCursor(state, { kind: 'delta', generation: 1, fromSeq: 1, throughSeq: 2 }).state.cursor, 2)
})

test('a new log generation invalidates old cursors and needs a new baseline', () => {
  let state = { generation: 1, cursor: 7 }
  assert.equal(reduceCursor(state, { kind: 'delta', generation: 0, fromSeq: 8, throughSeq: 8 }).reason, 'stale-generation')
  state = nextLogGeneration(state)
  assert.equal(state.cursor, null)
  assert.equal(reduceCursor(state, { kind: 'delta', generation: 2, fromSeq: 0, throughSeq: 0 }).reason, 'cursor-unknown')
  const out = reduceCursor(state, { kind: 'baseline', generation: 2, throughSeq: 2 })
  assert.equal(out.accepted, true)
  assert.deepEqual(out.state, { generation: 2, cursor: 2 })
})

test('fixed-seed chunking, duplicates and local evidence never break the contiguous cursor', () => {
  let seed = 0x51ed270b
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32)
  for (let round = 0; round < 25; round += 1) {
    const seqs = Array.from({ length: 1 + Math.floor(random() * 30) }, (_, i) => i)
    let state = emptyCursor(1)
    state = reduceCursor(state, { kind: 'baseline', generation: 1, throughSeq: -1 }).state
    let expected = -1
    while (expected < seqs.length - 1) {
      const start = expected + 1
      const end = Math.min(seqs.length - 1, start + Math.floor(random() * 5))
      if (random() < 0.3) {
        const local = reduceCursor(state, { kind: 'local', generation: 1, seq: end + 10 })
        assert.equal(local.accepted, true)
        assert.equal(local.state.cursor, expected)
      }
      if (random() < 0.2) {
        const before = state
        const duplicate = reduceCursor(state, { kind: 'delta', generation: 1, fromSeq: random() < 0.5 ? start : 0, throughSeq: start })
        if (duplicate.accepted) assert.ok(duplicate.state.cursor >= expected)
        else assert.equal(duplicate.state, before)
      }
      const out = reduceCursor(state, { kind: 'delta', generation: 1, fromSeq: start, throughSeq: end })
      assert.equal(out.accepted, true)
      state = out.state
      expected = end
    }
    assert.equal(state.cursor, seqs.length - 1)
  }
})
