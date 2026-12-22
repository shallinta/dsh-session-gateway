import { decideSnapshot, nextAccepted } from './admission-reducer.js'
import { createSessionState, reduceTaskSnapshot, ROLLBACK_RESET } from './session-reducer.js'
import { inboxCancelled, isTerminalStatus, taskEvidence } from './task-evidence.js'

/**
 * One place that admits log snapshots and turns one task's log evidence into a
 * task-row patch. Monitor subscription baselines, old-host reads, degraded
 * polling and independent confirmation all funnel through reconcile() or the
 * accepted-snapshot ledger below.
 */
export function createTaskProgress({ tasks, steerTimeoutMs = 30_000, now = Date.now }) {
  const states = new Map()
  const stateFor = (sessionId) => {
    let state = states.get(sessionId)
    if (state === undefined) { state = createSessionState(); states.set(sessionId, state) }
    return state
  }

  const held = task => task.status === 'unknown' && (task.admissionHold === true || task.admissionActive === true)
  const monitored = task => task != null && (!isTerminalStatus(task.status) || held(task))
  const observedTasks = sessionId => tasks.all ? tasks.all(sessionId).filter(monitored) : tasks.active(sessionId)

  const commit = updates => {
    if (updates.length === 0) return true
    if (updates.length === 1 && tasks.updateChecked) {
      const { taskId, patch } = updates[0]
      return tasks.updateChecked(taskId, patch).ok
    }
    if (tasks.commitBatch) return tasks.commitBatch({ updates }).ok
    return updates.length === 1 && tasks.update(updates[0].taskId, updates[0].patch) !== null
  }

  const heldAdmissionPatch = (task, events, observedAt = Date.now()) => {
    const evidence = taskEvidence(events, task.taskId)
    if (evidence.requestSeq === null && !evidence.inboxInserted) return null
    if (evidence.ended || (evidence.requestSeq === null && inboxCancelled(events, task.taskId, observedAt))) {
      return { admissionHold: false, admissionActive: false }
    }
    const { turn } = evidence
    if (task.admissionHold && !task.admissionActive) {
      return { admissionHold: false, admissionActive: true, ...(turn === null ? {} : { turn }) }
    }
    if (turn !== null && task.turn !== turn) return { turn }
    return null
  }

  // A read can finish after a newer live frame. Only a reconnect baseline
  // can confirm that an older prefix is an actual rollback.
  const reconcileMany = (inputs, events, context = {}) => {
    const through = events.at(-1)?.seq ?? -1
    const updates = []
    const plans = []
    for (const { taskId } of inputs) {
      const task = tasks.get(taskId)
      if (!monitored(task)) {
        plans.push({ taskId, accepted: true })
        continue
      }
      const state = stateFor(task.sessionId)
      const previous = state.accepted[taskId]
      if (context.authoritative !== true && state.cursor.cursor !== null && through < state.cursor.cursor) {
        plans.push({ taskId, accepted: false })
        continue
      }
      let outcome
      if (held(task)) {
        const decision = decideSnapshot(previous, {
          version: context.snapshotVersion, observedAt: context.observedAt, throughSeq: through,
          authoritative: context.authoritative === true,
        })
        if (!decision.accept) {
          plans.push({ taskId, accepted: false })
          continue
        }
        outcome = {
          accepted: true, patch: heldAdmissionPatch(task, events, context.observedAt),
          record: nextAccepted(previous, context, through, decision.rollback, now()),
        }
      } else {
        outcome = reduceTaskSnapshot(task, previous, events, context, { now, steerTimeoutMs })
      }
      if (outcome.patch) updates.push({ taskId, patch: outcome.patch })
      plans.push({ taskId, state, accepted: outcome.accepted, record: outcome.record })
    }
    const saved = commit(updates)
    return plans.map(({ taskId, state, accepted, record }) => {
      const task = tasks.get(taskId)
      if (!state) return { task, accepted }
      if (!saved || !accepted) return { task, accepted: false }
      if (!monitored(task)) delete state.accepted[taskId]
      else if (record !== undefined) state.accepted[taskId] = record
      return { task, accepted: true }
    })
  }

  const reconcile = (task, events, context) => reconcileMany([task], events, context)[0]

  return {
    reconcile,
    reconcileMany,
    stateFor,
    clearSession(sessionId) { states.delete(sessionId) },
    snapshotStale(sessionId, version, throughSeq, observedAt) {
      const accepted = stateFor(sessionId).accepted
      for (const task of observedTasks(sessionId)) {
        const decision = decideSnapshot(accepted[task.taskId], { version, throughSeq, observedAt, authoritative: true })
        if (!decision.accept) return true
      }
      return false
    },
    recordSnapshot(sessionId, version, throughSeq = -1, observedAt, issuedThrough = version, events = [], options = {}) {
      if (!Number.isFinite(version)) return { ok: true, rollbacks: [] }
      const accepted = stateFor(sessionId).accepted
      const authoritative = options.authoritative !== false
      const priorThrough = options.priorThrough !== undefined ? options.priorThrough : stateFor(sessionId).cursor.cursor
      const sessionRollback = authoritative && Number.isInteger(priorThrough) && throughSeq < priorThrough
      const decisions = []
      const heldUpdates = []
      const scoped = observedTasks(sessionId)
      for (const task of scoped) {
        const decision = decideSnapshot(accepted[task.taskId], { version, throughSeq, observedAt, authoritative })
        if (!decision.accept) continue
        decisions.push({ taskId: task.taskId, rollback: decision.rollback || sessionRollback })
        if (!held(task) || options.pendingCancel?.has(task.taskId)) continue
        const patch = heldAdmissionPatch(task, events, observedAt)
        if (patch !== null) heldUpdates.push({ taskId: task.taskId, patch })
      }
      const rollbacks = decisions.filter(entry => entry.rollback).map(entry => entry.taskId)
      const priorAccepted = new Map(decisions.map(entry => [entry.taskId, accepted[entry.taskId]]))
      if (sessionRollback) {
        for (const task of scoped) {
          if (task.status !== 'unknown' || task.admissionActive !== true) continue
          const evidence = taskEvidence(events, task.taskId)
          if (Number.isInteger(evidence.turn)) continue
          if (!Object.prototype.hasOwnProperty.call(task, 'turn') || task.turn === undefined) continue
          const pending = heldUpdates.find((entry) => entry.taskId === task.taskId)
          if (pending !== undefined) pending.patch = { ...pending.patch, turn: undefined }
          else heldUpdates.push({ taskId: task.taskId, patch: { turn: undefined } })
        }
      }
      const context = { snapshotVersion: version, observedAt, snapshotIssuedThrough: issuedThrough, authoritative: true }
      const resets = rollbacks.map((taskId) => ({ taskId, patch: { ...ROLLBACK_RESET, approvalInvalidated: true } }))
      const updates = [...resets, ...heldUpdates]
      if (options.deferWrites !== true && !commit(updates)) return { ok: false, rollbacks: [] }
      for (const decision of decisions) {
        if (options.deferWrites !== true && !monitored(tasks.get(decision.taskId))) {
          delete accepted[decision.taskId]
          continue
        }
        accepted[decision.taskId] = nextAccepted(accepted[decision.taskId], context, throughSeq,
          decision.rollback, now())
      }
      const undoAccepted = () => {
        for (const [taskId, previous] of priorAccepted) {
          if (previous === undefined) delete accepted[taskId]
          else accepted[taskId] = previous
        }
      }
      return { ok: true, rollbacks, updates, undoAccepted }
    },
    acceptedSnapshot(taskId) {
      for (const state of states.values()) {
        const accepted = state.accepted[taskId]
        if (accepted !== undefined) return { ...accepted }
      }
      return null
    },
    drop(taskId) {
      for (const state of states.values()) delete state.accepted[taskId]
    },
    clear() { states.clear() },
  }
}
