import { isTerminalStatus } from './task-evidence.js'

/**
 * Pure view of which tasks still gate admission for one session.
 * A confirming/preparing task may already own a host turn even without a
 * receipt; an unknown task carries the same uncertainty only when the host
 * later proved it still had work (admissionHold).
 */
export function admissionView(tasks, sessionId) {
  const scoped = tasks.filter((task) => task.sessionId === sessionId)
  const active = scoped.filter((task) => !isTerminalStatus(task.status) || task.admissionActive === true)
  const uncertain = scoped.filter((task) =>
    task.deliveryPending === true || task.admissionHold === true)
  return { active, uncertain }
}

export function canAdmitQueue(tasks, sessionId, sourceId) {
  const { active, uncertain } = admissionView(tasks, sessionId)
  if (uncertain.length > 0) {
    return { ok: false, code: 'session-delivery-unconfirmed', taskIds: uncertain.map((task) => task.taskId) }
  }
  const foreign = active.find((task) => task.sourceId !== sourceId
    && (task.deliver !== 'steer' || task.admissionActive === true))
  if (foreign !== undefined) {
    return { ok: false, code: 'session-source-busy', taskIds: [foreign.taskId] }
  }
  return { ok: true, activeCount: active.filter((task) => task.sourceId === sourceId && task.deliver !== 'steer').length }
}

/** Late live evidence for a task that was closed as unknown after its confirmation budget. */
export function lateAdmissionPatch(task, event) {
  if (task?.status !== 'unknown') return null
  const active = task.admissionActive === true
  if (event?.type === 'user/message') {
    if (!Number.isInteger(event.seq) || event.data?.source?.rpcId !== task.taskId) return null
    if (!active && task.admissionHold === true) {
      return { admissionHold: false, admissionActive: true,
        ...(Number.isInteger(event.data?.turn) ? { turn: event.data.turn } : {}) }
    }
    if (active && !Number.isInteger(task.turn) && Number.isInteger(event.data?.turn)) {
      return { turn: event.data.turn }
    }
    return null
  }
  if (event?.type === 'agent/inbox/spliced' && event.data?.outcome !== 'canceled'
    && Array.isArray(event.data?.inserted)
    && event.data.inserted.some((message) => message?.source?.rpcId === task.taskId)) {
    if (!active && task.admissionHold === true) return { admissionHold: false, admissionActive: true }
  }
  return null
}

export function lateAdmissionClose(task, event) {
  if (task?.status !== 'unknown' || task.admissionActive !== true) return null
  if (event?.type !== 'turn/end' || !Number.isInteger(event.data?.turn)) return null
  if (!Number.isInteger(task.turn) || task.turn !== event.data.turn) return null
  return { admissionActive: false }
}
