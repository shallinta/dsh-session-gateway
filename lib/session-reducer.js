import { emptyCursor, reduceCursor } from './cursor-reducer.js'
import { decideSnapshot, nextAccepted } from './admission-reducer.js'
import { reduceTaskSettlement } from './task-reducer.js'
import { isTerminalStatus, taskEvidence } from './task-evidence.js'

export const ROLLBACK_RESET = {
  turn: undefined, partialResult: undefined, delivered: false, result: undefined,
  observedTurn: undefined, queueEvidence: false,
}
const throughSeqOf = (events) => {
  let through = -1
  for (const event of events) if (Number.isInteger(event?.seq)) through = Math.max(through, event.seq)
  return through
}

/** Shadow session state: only plain objects so a whole observation can be reduced offline. */
export function createSessionState(generation = 0) {
  return { cursor: emptyCursor(generation), tasks: {}, accepted: {}, events: [] }
}

/**
 * Full-baseline shadow reducer: one baseline can advance the cursor and settle
 * affected tasks. Incremental observations still need the live tracker path.
 */
export function reduceSessionBaseline(state, observation) {
  if (observation.kind !== 'baseline' || !Number.isFinite(observation.snapshotVersion)) {
    return { state, accepted: false, reason: 'baseline-required' }
  }
  const cursorResult = reduceCursor(state.cursor, observation)
  const throughSeq = Number.isInteger(observation.throughSeq) ? observation.throughSeq : -1
  let nextCursor = cursorResult.state
  if (!cursorResult.accepted) {
    const rollbackAcceptable = cursorResult.reason === 'stale-baseline'
      && Object.values(state.tasks).every((task) => isTerminalStatus(task.status)
        || decideSnapshot(state.accepted[task.taskId], {
          version: observation.snapshotVersion, observedAt: observation.observedAt, throughSeq, authoritative: true,
        }).accept)
    if (!rollbackAcceptable) return { state, accepted: false, reason: cursorResult.reason }
    nextCursor = { generation: state.cursor.generation, cursor: throughSeq }
  }
  const tasks = { ...state.tasks }
  const accepted = { ...state.accepted }
  const changed = []
  for (const task of Object.values(state.tasks)) {
    const ifTask = tasks[task.taskId]
    if (ifTask === undefined || isTerminalStatus(ifTask.status)) continue
    const previousAccepted = state.accepted[task.taskId]
    const decision = decideSnapshot(previousAccepted, {
      version: observation.snapshotVersion, observedAt: observation.observedAt, throughSeq, authoritative: true,
    })
    if (!decision.accept) continue
    let current = ifTask
    if (decision.rollback) current = { ...current, ...ROLLBACK_RESET }
    accepted[task.taskId] = nextAccepted(previousAccepted, {
      snapshotVersion: observation.snapshotVersion,
      snapshotIssuedThrough: observation.snapshotIssuedThrough,
    }, throughSeq, decision.rollback, observation.acceptedAt ?? observation.observedAt)
    const patch = reduceTaskSettlement(current, observation.events, {
      observedAt: observation.observedAt, steerTimeoutMs: observation.steerTimeoutMs,
    })
    if (patch !== null) {
      tasks[task.taskId] = { ...current, ...patch }
      changed.push(task.taskId)
    } else if (decision.rollback) {
      tasks[task.taskId] = current
      changed.push(task.taskId)
    }
  }
  return { state: { cursor: nextCursor, tasks, accepted, events: observation.events.slice() }, accepted: true, changed }
}


/** Incremental shadow: only a contiguous delta advances; settlement folds the same accumulated events. */
export function reduceSessionDelta(state, observation) {
  if (observation.kind !== 'delta') return { state, accepted: false, reason: 'delta-required' }
  const cursorResult = reduceCursor(state.cursor, observation)
  if (!cursorResult.accepted) return { state, accepted: false, reason: cursorResult.reason }
  const events = [...(state.events ?? []), ...observation.events]
  const tasks = { ...state.tasks }
  const changed = []
  for (const task of Object.values(state.tasks)) {
    if (isTerminalStatus(task.status)) continue
    const patch = reduceTaskSettlement(task, events, {
      observedAt: observation.observedAt, steerTimeoutMs: observation.steerTimeoutMs,
    })
    if (patch !== null) {
      tasks[task.taskId] = { ...task, ...patch }
      changed.push(task.taskId)
    }
  }
  return { state: { ...state, cursor: cursorResult.state, events, tasks }, accepted: true, changed }
}

/** Single entry point for the shadow model: baseline and contiguous delta use the same reducer. */
export function reduceSessionObservation(state, observation) {
  if (observation?.kind === 'baseline') return reduceSessionBaseline(state, observation)
  if (observation?.kind === 'delta') return reduceSessionDelta(state, observation)
  return { state, accepted: false, reason: 'observation-kind' }
}


/**
 * Pure single-task snapshot reducer used by the production adapter: admission
 * decision plus (when accepted) the exact task patch and next accepted record.
 */
export function reduceTaskSnapshot(task, accepted, events, context, { now = Date.now, steerTimeoutMs = 30_000 } = {}) {
  if (!Number.isFinite(context.snapshotVersion)) {
    const patch = reduceTaskSettlement(task, events, {
      observedAt: Number.isFinite(context.observedAt) ? context.observedAt : now(), steerTimeoutMs,
    })
    return { accepted: true, rollback: false, record: accepted, patch }
  }
  const throughSeq = throughSeqOf(events)
  const decision = decideSnapshot(accepted, {
    version: context.snapshotVersion, observedAt: context.observedAt, throughSeq,
    authoritative: context.authoritative === true,
  })
  if (!decision.accept) return { accepted: false, rollback: false, record: accepted, patch: null }
  const base = decision.rollback ? { ...task, ...ROLLBACK_RESET } : task
  let settled = reduceTaskSettlement(base, events, {
    observedAt: Number.isFinite(context.observedAt) ? context.observedAt : now(), steerTimeoutMs,
  })
  if (context.authoritative !== true && accepted === undefined && task.status === 'running'
    && settled?.status === 'queued') {
    return { accepted: false, rollback: false, record: accepted, patch: null }
  }
  if (context.authoritative !== true && task.deliver === 'steer' && settled?.status === 'failed'
    && settled.error === 'steer-receipt-unconfirmed' && taskEvidence(events, task.taskId).requestSeq === null) {
    settled = { status: 'unknown', receiptState: 'unconfirmed', error: 'steer-receipt-unconfirmed',
      admissionHold: true, deliveryPending: false }
  }
  const patch = decision.rollback ? { ...ROLLBACK_RESET, approvalInvalidated: true, ...(settled ?? {}) } : settled
  const record = nextAccepted(accepted, context, throughSeq, decision.rollback, now())
  return { accepted: true, rollback: decision.rollback, record, patch }
}
