import fs from 'node:fs'
import path from 'node:path'

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'unknown'])
const MAX_TASKS = 600

/**
 * Durable task table for dispatched session inputs.
 *
 * `tasks.json` keeps a bounded snapshot; every change is written atomically.
 * Only metadata is stored here — the prompt text lives in the session log.
 * A real write failure closes every write path until the plugin restarts.
 */
export function createTaskBoard({ dir, onChange, onWriteStopped }) {
  const file = path.join(dir, 'tasks.json')
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    text = null
  }
  let tasks = []
  if (text !== null) {
    let parsed
    try { parsed = JSON.parse(text) } catch (error) {
      throw new Error('task table is not valid JSON; refusing to start', { cause: error })
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.tasks)
      || parsed.tasks.some((task) => task === null || typeof task !== 'object'
        || Array.isArray(task) || typeof task.taskId !== 'string')) {
      throw new Error('task table has an invalid shape; refusing to start')
    }
    tasks = parsed.tasks.map((task) => task.status === 'unknown' && task.admissionHold === undefined
      ? { ...task, admissionHold: true } : task)
  }
  let byId = new Map(tasks.map((task) => [task.taskId, task]))
  let writeStopped = false
  let lastWriteError = null

  const notify = (taskId, meta) => {
    if (typeof onChange !== 'function') return
    try { onChange(taskId, meta) } catch { /* a listener must not break persistence */ }
  }

  const holdsAdmission = (task) => task.admissionHold === true || task.admissionActive === true
    || task.deliveryPending === true
  const prune = (list, protect = new Set()) => {
    if (list.length <= MAX_TASKS) return list
    const retained = list.filter((task) => !TERMINAL.has(task.status) || holdsAdmission(task))
    const terminal = list.filter((task) => TERMINAL.has(task.status) && !holdsAdmission(task))
      .sort((a, b) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0))
      .slice(-MAX_TASKS)
    const kept = new Set([...retained, ...terminal].map((task) => task.taskId))
    for (const taskId of protect) if (!kept.has(taskId)) kept.add(taskId)
    return list.filter((task) => kept.has(task.taskId))
  }

  const writeCandidate = (list) => {
    if (writeStopped) return false
    try {
      const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36)
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, tasks: list }, null, 2) + '\n', { mode: 0o600 })
      fs.renameSync(tmp, file)
      tasks = list
      byId = new Map(list.map((task) => [task.taskId, task]))
      return true
    } catch (error) {
      writeStopped = true
      lastWriteError = String(error?.message || error)
      console.error('[session-gateway] task save failed:', error)
      try { onWriteStopped?.() } catch { /* a listener must not break failure handling */ }
      return false
    }
  }

  const makeTask = (fields, timestamp) => ({
    ...fields,
    taskId: fields.taskId,
    sourceId: fields.sourceId,
    sessionId: fields.sessionId,
    status: 'queued',
    delivered: false,
    idempotencyKey: fields.idempotencyKey,
    createdAt: timestamp,
    updatedAt: timestamp,
  })

  const commitBatch = ({ creates = [], updates = [] } = {}) => {
    if (writeStopped) return { ok: false, code: 'storage-failed', tasks: [] }
    const list = tasks.map((task) => ({ ...task }))
    const map = new Map(list.map((task) => [task.taskId, task]))
    const changed = new Set()
    const invalidatedApproval = new Set()
    const timestamp = Date.now()
    for (const fields of creates) {
      if (map.has(fields.taskId)) return { ok: false, code: 'duplicate-task', tasks: [] }
      const task = makeTask(fields, timestamp)
      list.push(task)
      map.set(task.taskId, task)
      changed.add(task.taskId)
    }
    for (const { taskId, patch } of updates) {
      const task = map.get(taskId)
      if (task === undefined) return { ok: false, code: 'task-not-found', tasks: [] }
      if (patch?.approvalInvalidated === true) invalidatedApproval.add(taskId)
      const clean = { ...patch }
      delete clean.approvalInvalidated
      Object.assign(task, clean, { updatedAt: timestamp })
      changed.add(taskId)
      if (task.deliver !== 'steer' && task.status !== 'running') invalidatedApproval.add(taskId)
    }
    for (const taskId of invalidatedApproval) {
      const task = map.get(taskId)
      if (task?.approval !== undefined && task.approval !== null && task.approval.state !== 'expired'
        && task.approval.state !== 'cancelled' && task.approval.state !== 'superseded') {
        const pendingApproval = task.approval.state === 'pending'
        const next = { ...task.approval, state: pendingApproval && TERMINAL.has(task.status) ? 'cancelled' : 'superseded' }
        delete next.outcome
        task.approval = next
      }
    }
    if (!writeCandidate(prune(list, changed))) return { ok: false, code: 'storage-failed', tasks: [] }
    for (const taskId of changed) if (byId.has(taskId)) {
      notify(taskId, invalidatedApproval.has(taskId) ? { leftRunning: true } : undefined)
    }
    return { ok: true, tasks: [...changed].map((taskId) => ({ ...byId.get(taskId) })) }
  }

  const board = {
    commitBatch,
    isWriteStopped: () => writeStopped,
    writeStatus: () => ({ stopped: writeStopped, lastError: lastWriteError }),

    createChecked(fields) {
      const outcome = commitBatch({ creates: [fields] })
      return { ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }), task: outcome.ok ? outcome.tasks[0] : null }
    },

    create(fields) {
      return this.createChecked(fields).task
    },

    get(taskId) {
      const task = byId.get(taskId)
      return task === undefined ? null : { ...task }
    },

    updateChecked(taskId, patch) {
      const outcome = commitBatch({ updates: [{ taskId, patch }] })
      if (!outcome.ok) {
        return { ok: false, ...(outcome.code !== undefined ? { code: outcome.code } : {}),
          task: byId.get(taskId) === undefined ? null : { ...byId.get(taskId) } }
      }
      return { ok: true, task: outcome.tasks[0] }
    },

    update(taskId, patch) {
      return this.updateChecked(taskId, patch).task
    },

    active(sessionId) {
      const list = []
      for (const task of tasks) {
        if (task.sessionId !== sessionId) continue
        if (TERMINAL.has(task.status)) continue
        list.push({ ...task })
      }
      return list
    },

    activeAll() {
      const list = []
      for (const task of tasks) {
        if (TERMINAL.has(task.status)) continue
        list.push({ ...task })
      }
      return list
    },

    all(sessionId) {
      return tasks.filter((task) => task.sessionId === sessionId).map((task) => ({ ...task }))
    },

    allAll() {
      return tasks.map((task) => ({ ...task }))
    },

    findByKey(sourceId, key) {
      if (typeof key !== 'string' || key === '') return null
      const cutoff = Date.now() - 24 * 3600_000
      for (let i = tasks.length - 1; i >= 0; i--) {
        const task = tasks[i]
        if (task.sourceId !== sourceId) continue
        if (task.idempotencyKey !== key) continue
        if (task.createdAt < cutoff && TERMINAL.has(task.status) && !holdsAdmission(task)) continue
        return { ...task }
      }
      return null
    },
  }
  return board
}
