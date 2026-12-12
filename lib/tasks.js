import fs from 'node:fs'
import path from 'node:path'

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'unknown'])
const MAX_TASKS = 600

/**
 * Durable task table for dispatched session inputs.
 *
 * `tasks.json` keeps a bounded snapshot; every change is written atomically.
 * Only metadata is stored here — the prompt text lives in the session log.
 */
export function createTaskBoard({ dir }) {
  const file = path.join(dir, 'tasks.json')
  let tasks = []
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.tasks)) tasks = parsed.tasks
  } catch { tasks = [] }
  let byId = new Map(tasks.map((task) => [task.taskId, task]))

  const save = () => {
    try {
      const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36)
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, tasks }, null, 2) + '\n', { mode: 0o600 })
      fs.renameSync(tmp, file)
    } catch (error) {
      console.error('[session-gateway] task save failed:', error)
    }
  }

  const prune = () => {
    if (tasks.length <= MAX_TASKS) return
    const active = tasks.filter((task) => !TERMINAL.has(task.status))
    const terminal = tasks.filter((task) => TERMINAL.has(task.status)).slice(-MAX_TASKS)
    tasks = [...active, ...terminal]
    byId = new Map(tasks.map((task) => [task.taskId, task]))
  }

  return {
    create(fields) {
      const now = Date.now()
      const task = {
        ...fields,
        taskId: fields.taskId,
        sourceId: fields.sourceId,
        sessionId: fields.sessionId,
        status: 'queued',
        delivered: false,
        idempotencyKey: fields.idempotencyKey,
        createdAt: now,
        updatedAt: now,
      }
      tasks.push(task)
      byId.set(task.taskId, task)
      prune()
      save()
      return { ...task }
    },

    get(taskId) {
      const task = byId.get(taskId)
      return task === undefined ? null : { ...task }
    },

    update(taskId, patch) {
      const task = byId.get(taskId)
      if (task === undefined) return null
      Object.assign(task, patch, { updatedAt: Date.now() })
      save()
      return { ...task }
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

    findByKey(sourceId, key) {
      if (typeof key !== 'string' || key === '') return null
      const cutoff = Date.now() - 24 * 3600_000
      for (let i = tasks.length - 1; i >= 0; i--) {
        const task = tasks[i]
        if (task.sourceId !== sourceId) continue
        if (task.idempotencyKey !== key) continue
        if (task.createdAt < cutoff) continue
        return { ...task }
      }
      return null
    },
  }
}
