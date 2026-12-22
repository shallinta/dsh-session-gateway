const TRANSITIONS = {
  queued: new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'unknown']),
  running: new Set(['running', 'queued', 'completed', 'failed', 'cancelled', 'unknown']),
}
const canTransition = (from, to) => from === to || (TRANSITIONS[from]?.has(to) ?? false)

/**
 * The only write access to the durable task board inside a gateway instance.
 *
 * Readers still get the board's snapshots. Writes are closed synchronously
 * during stop() and reopened by start(), so an in-flight request or monitor
 * callback from an older lifecycle cannot persist a stale whole-table image.
 * A terminal row may keep bookkeeping fields, but its status cannot be revived.
 */
export function createTaskWriter(board) {
  let writable = true
  let generation = 0

  return {
    get: (taskId) => board.get(taskId),
    active: (sessionId) => board.active(sessionId),
    activeAll: () => board.activeAll(),
    all: (sessionId) => board.all(sessionId),
    allAll: () => board.allAll(),
    findByKey: (sourceId, key) => board.findByKey(sourceId, key),
    createChecked(fields, token = undefined) {
      if (!writable || (token !== undefined && token !== generation)) return { ok: false, task: null }
      return board.createChecked(fields)
    },
    create(fields, token = undefined) {
      return this.createChecked(fields, token).task
    },
    updateChecked(taskId, patch, token = undefined) {
      if (!writable || (token !== undefined && token !== generation)
        || patch === null || typeof patch !== 'object') return { ok: false, task: board.get(taskId) }
      const current = board.get(taskId)
      if (current === null) return { ok: false, task: null }
      if ('status' in patch && !canTransition(current.status, patch.status)) {
        return { ok: false, task: current }
      }
      return board.updateChecked(taskId, patch)
    },
    commitBatch(plan) {
      if (!writable) return { ok: false, code: 'gateway-stopped', tasks: [] }
      const candidateStatus = new Map()
      for (const { taskId, patch } of plan.updates ?? []) {
        const current = board.get(taskId)
        if (current === null) return { ok: false, code: 'task-not-found', tasks: [] }
        const from = candidateStatus.get(taskId) ?? current.status
        if (patch !== null && typeof patch === 'object' && 'status' in patch) {
          if (!canTransition(from, patch.status)) return { ok: false, code: 'invalid-transition', tasks: [] }
          candidateStatus.set(taskId, patch.status)
        }
      }
      return board.commitBatch(plan)
    },
    update(taskId, patch, token = undefined) {
      return this.updateChecked(taskId, patch, token).task
    },
    open() { writable = true; generation += 1; return generation },
    close() { writable = false; generation += 1 },
    token() { return generation },
    canWrite() { return writable },
    isWriteStopped: () => board.isWriteStopped?.() === true,
    writeStatus: () => board.writeStatus?.() ?? { stopped: false, lastError: null },
  }
}
