import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createTaskBoard } from '../lib/tasks.js'
import { createTaskWriter } from '../lib/task-writer.js'

test('the task writer gates lifecycle writes and refuses to revive terminal rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-writer-'))
  const board = createTaskBoard({ dir })
  const tasks = createTaskWriter(board)
  tasks.create({ taskId: 'tsk_w', sourceId: 'src', sessionId: 's', status: 'queued' })
  assert.equal(tasks.update('tsk_w', { status: 'running', delivered: true }).status, 'running')
  assert.equal(tasks.update('tsk_w', { status: 'completed' }).status, 'completed')
  assert.equal(tasks.update('tsk_w', { status: 'queued' }).status, 'completed')
  assert.equal(tasks.update('tsk_w', { deliveryPending: false }).deliveryPending, false)
  const oldToken = tasks.token()
  tasks.close()
  assert.equal(tasks.update('tsk_w', { partialResult: 'late' }).partialResult, undefined)
  assert.equal(tasks.create({ taskId: 'tsk_late', sourceId: 'src', sessionId: 's' }), null)
  tasks.open()
  assert.notEqual(tasks.token(), oldToken)
  assert.equal(tasks.update('tsk_w', { deliveryPending: true }, oldToken).deliveryPending, false)
  assert.equal(tasks.update('tsk_w', { deliveryPending: true }, tasks.token()).deliveryPending, true)
})

test('a failed task save reports failure and restores the previous in-memory row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-writer-fail-'))
  const board = createTaskBoard({ dir })
  const originalRename = fs.renameSync
  let renames = 0
  fs.renameSync = (...args) => {
    renames += 1
    if (renames === 2) throw new Error('simulated tasks.json rename failure')
    return originalRename(...args)
  }
  try {
    const created = board.createChecked({ taskId: 'tsk_save', sourceId: 'src', sessionId: 's' })
    assert.equal(created.ok, true)
    const marked = board.updateChecked('tsk_save', { deliveryPending: true })
    assert.equal(marked.ok, false)
    assert.equal(board.get('tsk_save').deliveryPending, undefined)
    assert.equal(board.get('tsk_save').status, 'queued')
  } finally {
    fs.renameSync = originalRename
  }
})

test('a failed create rolls back and closes writes until restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-writer-ghost-'))
  const board = createTaskBoard({ dir })
  const originalRename = fs.renameSync
  let failNext = true
  fs.renameSync = (...args) => {
    if (failNext && String(args[1]).endsWith('tasks.json')) {
      failNext = false
      throw new Error('simulated first tasks.json save failure')
    }
    return originalRename(...args)
  }
  try {
    const first = board.createChecked({
      taskId: 'tsk_ghost', sourceId: 'src', sessionId: 's', idempotencyKey: 'same-key',
    })
    assert.equal(first.ok, false)
    assert.equal(first.code, 'storage-failed')
    assert.equal(board.get('tsk_ghost'), null)
    assert.equal(board.activeAll().length, 0)
    assert.equal(board.findByKey('src', 'same-key'), null)
    assert.equal(board.isWriteStopped(), true)
    const blocked = board.createChecked({
      taskId: 'tsk_ghost', sourceId: 'src', sessionId: 's', idempotencyKey: 'same-key',
    })
    assert.equal(blocked.ok, false)
    assert.equal(board.get('tsk_ghost'), null)
    const restarted = createTaskBoard({ dir })
    assert.equal(restarted.isWriteStopped(), false)
    const retry = restarted.createChecked({
      taskId: 'tsk_ghost', sourceId: 'src', sessionId: 's', idempotencyKey: 'same-key',
    })
    assert.equal(retry.ok, true)
    assert.equal(restarted.findByKey('src', 'same-key').taskId, 'tsk_ghost')
  } finally {
    fs.renameSync = originalRename
  }
})

test('commitBatch saves multiple task changes once or neither, with no early notify', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-writer-batch-'))
  const notices = []
  const board = createTaskBoard({ dir, onChange: (id) => notices.push(id) })
  const originalRename = fs.renameSync
  let renames = 0
  fs.renameSync = (...args) => { renames += 1; return originalRename(...args) }
  try {
    const first = board.commitBatch({ creates: [
      { taskId: 'tsk_a', sourceId: 'src', sessionId: 's' },
      { taskId: 'tsk_b', sourceId: 'src', sessionId: 's' },
    ] })
    assert.equal(first.ok, true)
    assert.equal(renames, 1)
    assert.deepEqual(notices.sort(), ['tsk_a', 'tsk_b'])
    notices.length = 0
    const before = board.get('tsk_a')
    let failBatch = true
    fs.renameSync = (...args) => {
      if (failBatch && String(args[1]).endsWith('tasks.json')) {
        failBatch = false
        throw new Error('simulated batch save failure')
      }
      return originalRename(...args)
    }
    const failed = board.commitBatch({ updates: [
      { taskId: 'tsk_a', patch: { partialResult: 'a' } },
      { taskId: 'tsk_b', patch: { partialResult: 'b' } },
    ] })
    assert.equal(failed.ok, false)
    assert.equal(failed.code, 'storage-failed')
    assert.deepEqual(board.get('tsk_a'), before)
    assert.equal(board.get('tsk_b').partialResult, undefined)
    assert.deepEqual(notices, [])
    assert.equal(board.isWriteStopped(), true)
    assert.equal(board.updateChecked('tsk_a', { partialResult: 'late' }).ok, false)
    const restarted = createTaskBoard({ dir })
    assert.equal(restarted.get('tsk_a').partialResult, undefined)
    assert.equal(restarted.commitBatch({ updates: [{ taskId: 'tsk_a', patch: { partialResult: 'ok' } }] }).ok, true)
  } finally {
    fs.renameSync = originalRename
  }
})

test('a corrupt or malformed task table refuses to load instead of becoming empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-writer-corrupt-'))
  const file = path.join(dir, 'tasks.json')
  fs.writeFileSync(file, '{not json')
  assert.throws(() => createTaskBoard({ dir }), /not valid JSON/)
  assert.equal(fs.readFileSync(file, 'utf8'), '{not json')
  fs.writeFileSync(file, JSON.stringify({ version: 1, tasks: [{ nope: true }] }))
  assert.throws(() => createTaskBoard({ dir }), /invalid shape/)
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ version: 1, tasks: [{ nope: true }] }))
})

test('writer commitBatch still refuses to revive a terminal row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-writer-batch-terminal-'))
  const board = createTaskBoard({ dir })
  const tasks = createTaskWriter(board)
  tasks.create({ taskId: 'tsk_bt', sourceId: 'src', sessionId: 's' })
  tasks.update('tsk_bt', { status: 'completed' })
  const refused = tasks.commitBatch({ updates: [{ taskId: 'tsk_bt', patch: { status: 'running' } }] })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'invalid-transition')
  assert.equal(tasks.get('tsk_bt').status, 'completed')
})

test('legacy unknown rows without evidence are loaded with a conservative admission hold', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-writer-legacy-unknown-'))
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify({ version: 1, tasks: [
    { taskId: 'old_unknown', sourceId: 'src', sessionId: 's', status: 'unknown', createdAt: 1, updatedAt: 1 },
    { taskId: 'released_unknown', sourceId: 'src', sessionId: 's', status: 'unknown', admissionHold: false, createdAt: 1, updatedAt: 1 },
  ] }))
  const board = createTaskBoard({ dir })
  assert.equal(board.get('old_unknown').admissionHold, true)
  assert.equal(board.get('released_unknown').admissionHold, false)
})

test('history pruning keeps rows that still hold an admission restriction', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-writer-prune-hold-'))
  const tasks = []
  tasks.push({ taskId: 'held', sourceId: 'src', sessionId: 's', status: 'unknown', admissionHold: true, createdAt: 1, updatedAt: 1 })
  for (let i = 0; i < 600; i += 1) tasks.push({ taskId: 'done_' + i, sourceId: 'src', sessionId: 's', status: 'completed', createdAt: 2, updatedAt: 2 })
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify({ version: 1, tasks }))
  const board = createTaskBoard({ dir })
  const created = board.commitBatch({ creates: [{ taskId: 'new', sourceId: 'src', sessionId: 's' }] })
  assert.equal(created.ok, true)
  assert.equal(board.get('held').admissionHold, true)
  assert.equal(board.get('new').taskId, 'new')
})

test('pruning a table after a long task completes keeps the just-changed task in the result', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-writer-prune-long-'))
  const old = []
  old.push({ taskId: 'long', sourceId: 'src', sessionId: 's', status: 'queued', createdAt: 1, updatedAt: 1 })
  for (let i = 0; i < 600; i += 1) old.push({ taskId: 'old_' + i, sourceId: 'src', sessionId: 's', status: 'completed', createdAt: 1, updatedAt: 1 })
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify({ version: 1, tasks: old }))
  const board = createTaskBoard({ dir })
  const outcome = board.updateChecked('long', { status: 'completed' })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.task.taskId, 'long')
  assert.equal(board.get('long').status, 'completed')
})

test('writer validates same-batch transitions against the candidate row, not the original', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsg-writer-candidate-'))
  const board = createTaskBoard({ dir })
  board.createChecked({ taskId: 't', sourceId: 'src', sessionId: 's' })
  board.updateChecked('t', { status: 'running' })
  const writer = createTaskWriter(board)
  const outcome = writer.commitBatch({ updates: [
    { taskId: 't', patch: { status: 'completed' } },
    { taskId: 't', patch: { status: 'running' } },
  ] })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'invalid-transition')
  assert.equal(board.get('t').status, 'running')
})
