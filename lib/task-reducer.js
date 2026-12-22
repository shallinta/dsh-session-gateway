import {
  inboxCancelled, isSteerReceiptValid, isTerminalStatus, taskEvidence,
} from './task-evidence.js'

const changed = (task, patch) => {
  if (Object.prototype.hasOwnProperty.call(patch, 'turn')
    && (Object.prototype.hasOwnProperty.call(task, 'turn') ? patch.turn !== task.turn
      : (task.status === 'running' && patch.turn !== undefined))) {
    patch = { ...patch, approvalInvalidated: true,
      ...(patch.partialResult === undefined ? { partialResult: undefined } : {}) }
  }
  if (patch.status !== undefined && isTerminalStatus(patch.status)) patch = { ...patch, deliveryPending: false }
  if (patch.delivered === true) patch = { ...patch, deliveryPending: false }
  for (const [key, value] of Object.entries(patch)) if (task[key] !== value) return patch
  return null
}

/**
 * Pure task settlement: current task row + log events -> the next task fields.
 * No I/O, no clock reads, no writes. Candidates for the reducer must pass the
 * snapshot-admission ledger before this is called.
 */
export function reduceTaskSettlement(task, events, { observedAt = Date.now(), steerTimeoutMs = 30_000 } = {}) {
  if (task === null || task === undefined || isTerminalStatus(task.status)) return null
  const evidence = taskEvidence(events, task.taskId, { withText: task.deliver !== 'steer' })
  if (evidence.requestSeq !== null) return reduceClaim(task, evidence, steerTimeoutMs)
  if (task.deliver === 'steer') {
    return observedAt - task.createdAt >= steerTimeoutMs ? unconfirmed(task) : null
  }
  if (task.status === 'queued' && inboxCancelled(events, task.taskId, observedAt)) {
    return changed(task, { status: 'cancelled', error: 'inbox-canceled' })
  }
  const patch = evidence.inboxInserted ? { delivered: true, queueEvidence: true } : {}
  if (task.status !== 'queued') {
    patch.status = 'queued'
    if (Object.hasOwn(task, 'turn')) patch.turn = undefined
    if (task.partialResult !== undefined) patch.partialResult = undefined
  }
  return changed(task, patch)
}

const unconfirmed = task => changed(task, {
  status: 'failed', receiptState: 'unconfirmed', error: 'steer-receipt-unconfirmed',
})

// Live tracking and full replay agree on which turn owns the result.
export function reduceClaim(task, evidence, steerTimeoutMs) {
  const { turn, text, ended } = evidence
  if (task.deliver === 'steer') {
    if (!isSteerReceiptValid(task, evidence, steerTimeoutMs)) return unconfirmed(task)
    return changed(task, {
      status: 'completed', receiptState: 'observed', observedTurn: turn, result: null, delivered: true,
    })
  }
  if (ended === null) {
    if (task.status === 'running' && task.delivered === true && task.partialResult === text && task.turn === turn) return null
    return changed(task, {
      status: 'running', turn, delivered: true, ...(text === '' ? {} : { partialResult: text }),
    })
  }
  if (ended.kind === 'completed') {
    return changed(task, { status: 'completed', turn, delivered: true, result: text })
  }
  return changed(task, {
    status: 'failed', turn, delivered: true, error: 'turn-' + ended.kind, partialResult: text,
  })
}
