import {
  advanceInbox, inboxQueued, isSteerReceiptValid, isTaskMessage, messageTurn,
  taskEvidence, TERMINAL_STATUS as TERMINAL, textOfBlocks,
} from './task-evidence.js'
import { reduceClaim } from './task-reducer.js'
import { reduceCursor } from './cursor-reducer.js'

export { inboxCancelled, inboxQueued } from './task-evidence.js'

// Full reads always start at zero. Only observeEvent can start mid-log.
function completeLog(events, cursor = events?.length - 1) {
  if (!Array.isArray(events) || cursor !== events.length - 1) return null
  for (let i = 0; i < events.length; i++) if (events[i]?.seq !== i) return null
  return events
}

async function readEvents(query, sessionId, signal) {
  if (typeof query?.observeSession !== 'function') {
    const { events } = await query.readSession(sessionId)
    return completeLog(events)
  }
  const cut = await query.observeSession(sessionId, { projectionMode: 'none', signal })
  try {
    if (!Number.isSafeInteger(cut.cursor) || cut.cursor < -1) return null
    const events = typeof cut.data?.readEvents === 'function'
      ? await cut.data.readEvents(0, cut.cursor + 1) : cut.events
    return completeLog(events, cut.cursor)
  } finally {
    cut?.[Symbol.dispose]?.()
  }
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

// Stop waiting even if a host ignores abort. The caller owns the deadline.
async function untilAbort(signal, operation) {
  if (signal.aborted) return null
  const aborted = deferred()
  const wake = () => aborted.resolve(null)
  signal.addEventListener('abort', wake, { once: true })
  try {
    return await Promise.race([operation(), aborted.promise])
  } catch {
    return null
  } finally {
    signal.removeEventListener('abort', wake)
  }
}

const held = task => task.status === 'unknown' && (task.admissionHold || task.admissionActive)
const monitored = task => !TERMINAL.has(task.status) || held(task)
const staleQueue = group => group.every(task => task.status === 'queued'
  && task.deliver !== 'steer' && Date.now() - task.updatedAt >= 60_000)

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve()
  let timer = null
  const onAbort = () => { if (timer !== null) clearTimeout(timer); resolve() }
  timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
  timer.unref?.()
  signal?.addEventListener('abort', onAbort, { once: true })
})

function createTracker(task) {
  return {
    taskId: task.taskId,
    deliver: task.deliver === 'steer' ? 'steer' : 'queue',
    requestSeq: null,
    requestTime: null,
    turn: null,
    text: '',
    ended: null,
    queue: null,
    position: -1,
    cancelled: false,
    cancelAt: null,
    queueInvalid: false,
  }
}

export function createTaskMonitor({
  query, controller, tasks, reconcile, reconcileMany = null, lifecycle,
  snapshotStale = null,
  recordSnapshot = null,
  acceptedThrough = null,
  sessionStateFor = null,
  receiptTimeoutMs = 30_000,
  steerConfirmTimeoutMs = 5_000,
  readTimeoutMs = 15_000,
  readyTimeoutMs = 5_000,
  initTimeoutMs = 15_000,
  stableAfterMs = 10_000,
  retryBaseMs = 1_000,
  pollIntervalMs = 2_000,
  onSessionRelease = null,
}) {
  const queryService = () => (typeof query === 'function' ? query() : query)
  const controllerService = () => (typeof controller === 'function' ? controller() : controller)
  const hasSubscription = () => {
    try { return typeof controllerService()?.observeEvent === 'function' } catch { return false }
  }
  const now = () => Date.now()
  const sessions = new Map()
  const steerTimers = new Map()
  const inFlight = new Map()
  const nextSweep = new Map()
  const slowUntil = new Map()
  let monitorAbort = new AbortController()
  let timer = null
  let lifecycleOff = null
  let snapshotSeq = 0

  const groupFor = id => tasks.all ? tasks.all(id).filter(monitored) : tasks.active(id)
  const hasActive = id => groupFor(id).length !== 0
  const releaseIdle = id => {
    const entry = sessions.get(id)
    if (entry && !hasActive(id)) release(entry)
  }

  // Baselines, confirmations and ordinary reads share validation and cleanup.
  const takeSnapshot = async (id, signal, timeoutMs) => {
    if (signal.aborted) return null
    const deadline = new AbortController()
    const abort = () => deadline.abort()
    signal.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(abort, timeoutMs)
    timeout.unref?.()
    const observedAt = now()
    const snapshotVersion = ++snapshotSeq
    try {
      const events = await untilAbort(deadline.signal, () => readEvents(queryService(), id, deadline.signal))
      if (deadline.signal.aborted || !events) return null
      return { events, observedAt, snapshotVersion }
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
    }
  }

  const readSnapshot = async (id, { fresh = false } = {}) => {
    const owner = sessions.get(id)
    const epoch = owner?.stateEpoch
    const signal = owner?.abort.signal ?? monitorAbort.signal
    const current = () => !signal.aborted && sessions.get(id) === owner && owner?.stateEpoch === epoch
    if (!current()) return null
    const active = inFlight.get(id)
    if (active && active.owner === owner && active.epoch === epoch) {
      if (!fresh) return active.promise
      await active.promise
      if (!current()) return null
      const newer = inFlight.get(id)
      if (newer && newer.owner === owner && newer.epoch === epoch) return newer.promise
    }
    const started = now()
    if (!fresh && started < slowUntil.get(id)) return null
    const promise = takeSnapshot(id, signal, readTimeoutMs).then(snapshot => {
      if (!current()) return null
      const elapsed = now() - started
      if (elapsed >= 250 || !snapshot) {
        slowUntil.set(id, now() + Math.min(30_000, Math.max(2_000, elapsed * 5)))
      }
      return snapshot
    }).finally(() => {
      if (inFlight.get(id)?.promise === promise) inFlight.delete(id)
    })
    inFlight.set(id, { promise, owner, epoch })
    return promise
  }

  const read = async (id, options) => (await readSnapshot(id, options))?.events ?? null

  const reconcileOne = (task, snapshot) => {
    const { events, observedAt, snapshotVersion } = snapshot
    const result = reconcile(task, events, { observedAt, snapshotVersion, snapshotIssuedThrough: snapshotSeq })
    return result?.task !== undefined ? result : { task: result, accepted: true }
  }

  // All readers of one cut share the same synchronous batch commit.
  const refresh = async (id, options, group) => {
    const { signal } = monitorAbort
    const owner = sessions.get(id)
    const epoch = owner?.stateEpoch
    const token = tasks.token?.()
    const snapshot = await readSnapshot(id, options)
    if (!snapshot || snapshot.settled || signal.aborted || tasks.token?.() !== token
      || sessions.get(id) !== owner || owner?.stateEpoch !== epoch) return
    snapshot.settled = true
    const rows = group ?? groupFor(id)
    const { events, observedAt, snapshotVersion } = snapshot
    try {
      if (reconcileMany) {
        const results = reconcileMany(rows, events, { observedAt, snapshotVersion })
        for (const { task } of results) {
          if (TERMINAL.has(task?.status)) clearSteerTimer(task.taskId)
        }
      } else {
        for (const task of rows) reconcileOne(task, snapshot)
      }
    } catch { /* Leave the whole observation for the next read. */ }
    releaseIdle(id)
  }

  const refreshHeld = id => refresh(id, { fresh: true })

  const sweep = async signal => {
    const groups = new Map()
    for (const task of tasks.allAll?.() ?? tasks.activeAll()) {
      if (!monitored(task)) continue
      if (!groups.has(task.sessionId)) groups.set(task.sessionId, [])
      groups.get(task.sessionId).push(task)
    }
    for (const map of [nextSweep, slowUntil]) {
      for (const [id, until] of map) if (!groups.has(id) || until <= now()) map.delete(id)
    }
    for (const [id, group] of groups) {
      if (signal.aborted) return
      const stale = staleQueue(group)
      if (stale && nextSweep.has(id)) continue
      await refresh(id, {}, group)
      if (stale && !signal.aborted) nextSweep.set(id, now() + 30_000)
    }
  }

  const clearSteerTimer = id => {
    clearTimeout(steerTimers.get(id))
    steerTimers.delete(id)
  }

  // Keep the timer registered until its independent confirmation finishes.
  const scheduleSteer = (task, delay = task.createdAt + receiptTimeoutMs - now() + 1) => {
    const { taskId, sessionId } = task
    if (task.deliver !== 'steer' || TERMINAL.has(task.status) || steerTimers.has(taskId)) return
    const { signal } = monitorAbort
    const timer = setTimeout(async () => {
      try {
        const current = tasks.get(taskId)
        if (!current || TERMINAL.has(current.status) || signal.aborted) return
        const owner = sessions.get(sessionId)
        const epoch = owner?.stateEpoch
        const snapshot = await takeSnapshot(sessionId, owner?.abort.signal ?? signal, steerConfirmTimeoutMs)
        if (signal.aborted || steerTimers.get(taskId) !== timer) return
        const latest = tasks.get(taskId)
        if (!latest || TERMINAL.has(latest.status) || settleBufferedSteerReceipt(latest)) return
        if (snapshot && (sessions.get(sessionId) !== owner || owner?.stateEpoch !== epoch)) {
          clearSteerTimer(taskId)
          scheduleSteer(latest, Math.max(10, retryBaseMs))
          return
        }
        if (snapshot) {
          const result = reconcileOne(latest, snapshot)
          if (TERMINAL.has(result.task?.status)) return
        }
        tasks.update(taskId, {
          status: 'unknown', receiptState: 'unconfirmed', error: 'steer-receipt-unconfirmed',
          admissionHold: true, deliveryPending: false,
        })
      } finally {
        if (steerTimers.get(taskId) === timer) clearSteerTimer(taskId)
        if (!signal.aborted) releaseIdle(sessionId)
      }
    }, Math.max(1, delay))
    timer.unref?.()
    steerTimers.set(taskId, timer)
  }

  const stopDegraded = entry => {
    clearInterval(entry.pollTimer)
    entry.pollTimer = null
  }

  const startDegraded = entry => {
    if (entry.pollTimer || entry.abort.signal.aborted) return
    const poll = async () => {
      if (entry.polling || entry.abort.signal.aborted || entry.connected) return
      entry.polling = true
      try { await refresh(entry.sessionId, { fresh: true }) }
      finally { entry.polling = false }
    }
    entry.pollTimer = setInterval(poll, pollIntervalMs)
    entry.pollTimer.unref?.()
    void poll()
  }

  const addTrackers = entry => {
    const group = groupFor(entry.sessionId)
    const { trackers } = entry.state
    const ids = new Set()
    for (const task of group) {
      ids.add(task.taskId)
      if (!trackers.has(task.taskId)) trackers.set(task.taskId, createTracker(task))
      scheduleSteer(task)
    }
    for (const id of trackers.keys()) if (!ids.has(id)) trackers.delete(id)
    return group
  }

  const clearCancelTimer = entry => {
    clearTimeout(entry.cancelTimer)
    entry.cancelTimer = null
    entry.cancelTimerAt = null
  }

  const armCancelTimer = entry => {
    if (entry.abort.signal.aborted) return
    let next = Infinity
    for (const tracker of entry.state.trackers.values()) {
      if (tracker.cancelAt !== null) next = Math.min(next, tracker.cancelAt)
    }
    if (next === entry.cancelTimerAt) return
    clearCancelTimer(entry)
    if (next === Infinity) return
    entry.cancelTimerAt = next
    entry.cancelTimer = setTimeout(() => {
      clearCancelTimer(entry)
      if (entry.abort.signal.aborted) return
      for (const tracker of entry.state.trackers.values()) {
        if (tracker.cancelAt !== null && tracker.cancelAt <= now()) {
          tracker.cancelled = true
          tracker.cancelAt = null
        }
      }
      syncAll(entry)
      armCancelTimer(entry)
    }, Math.max(0, next - now()))
    entry.cancelTimer.unref?.()
  }

  const queued = tracker => tracker?.requestSeq === null && tracker.deliver !== 'steer' && tracker.position >= 0

  const planTaskPatch = (task, tracker) => {
    if (task.status === 'unknown') return held(task) ? heldTrackerPatch(task, tracker) : null
    if (tracker.requestSeq !== null) {
      const patch = reduceClaim(task, tracker, receiptTimeoutMs)
      if (task.queueEvidence) return { ...patch, queueEvidence: false }
      return patch
    }
    if (task.deliver === 'steer') return null
    const patch = {}
    const seen = queued(tracker)
    if (seen !== (task.queueEvidence === true)) patch.queueEvidence = seen
    if (seen && task.deliveryPending) patch.deliveryPending = false
    if (tracker.cancelled) {
      return { ...patch, status: 'cancelled', error: 'inbox-canceled', deliveryPending: false }
    }
    if (task.status !== 'queued') {
      patch.status = 'queued'
      if (Object.hasOwn(task, 'turn')) patch.turn = undefined
      if (task.partialResult !== undefined) patch.partialResult = undefined
    }
    return Object.keys(patch).length ? patch : null
  }

  const heldTrackerPatch = (task, tracker) => {
    if (tracker.requestSeq === null) {
      if (tracker.cancelled) return { admissionHold: false, admissionActive: false }
      if (task.admissionHold && queued(tracker)) return { admissionHold: false, admissionActive: true }
      return null
    }
    if (tracker.ended && (task.turn == null || tracker.turn === task.turn)) return { admissionHold: false, admissionActive: false }
    const patch = task.admissionHold ? { admissionHold: false, admissionActive: true } : {}
    if (tracker.turn !== null && !Number.isInteger(task.turn)) patch.turn = tracker.turn
    return Object.keys(patch).length ? patch : null
  }

  const syncAll = (entry, extraUpdates = [], trustedBaseline = false) => {
    if (entry.abort.signal.aborted) return false
    const pending = new Map()
    for (const { taskId, patch } of extraUpdates) pending.set(taskId, { ...pending.get(taskId), ...patch })
    const updates = [...extraUpdates]
    const { trackers, accepted, cursor } = entry.state
    for (const task of addTrackers(entry)) {
      const id = task.taskId
      const through = accepted[id]?.throughSeq ?? acceptedThrough?.(id)
      if (!trustedBaseline && Number.isInteger(through) && (cursor.cursor === null || cursor.cursor < through)) continue
      const base = pending.has(id) ? { ...task, ...pending.get(id) } : task
      const patch = planTaskPatch(base, trackers.get(id))
      if (patch) updates.push({ taskId: id, patch })
    }
    if (updates.length) {
      if (tasks.commitBatch) {
        if (!tasks.commitBatch({ updates }).ok) return false
      } else {
        for (const { taskId, patch } of updates) {
          if (tasks.updateChecked) {
            if (!tasks.updateChecked(taskId, patch).ok) return false
          } else tasks.update(taskId, patch)
        }
      }
      for (const { taskId, patch } of updates) if (TERMINAL.has(patch.status)) clearSteerTimer(taskId)
    }
    releaseIdle(entry.sessionId)
    return true
  }

  const applyEvent = (entry, event, observedAt, live) => {
    const data = event.data ?? {}
    const { trackers } = entry.state
    if (event.type === 'turn/start' && Number.isInteger(data.turn)) {
      if (!entry.openTurns.includes(data.turn)) entry.openTurns.push(data.turn)
    } else if (event.type === 'turn/end' && Number.isInteger(data.turn)) {
      entry.openTurns = entry.openTurns.filter(turn => turn !== data.turn)
      for (const tracker of trackers.values()) {
        if (tracker.turn === data.turn && !tracker.ended) {
          tracker.ended = { kind: typeof data.reason?.kind === 'string' ? data.reason.kind : 'unknown' }
        }
      }
    } else if (event.type === 'user/message') {
      const tracker = trackers.get(data.source?.rpcId)
      if (!tracker || tracker.requestSeq !== null) return
      tracker.requestSeq = event.seq
      tracker.cancelled = false
      tracker.cancelAt = null
      tracker.requestTime = event.time
      tracker.turn = messageTurn(data, entry.openTurns)
    } else if (event.type === 'assistant/message') {
      for (const tracker of trackers.values()) {
        if (!tracker.ended && tracker.turn !== null && data.turn === tracker.turn && event.seq > tracker.requestSeq) {
          tracker.text += textOfBlocks(data.message?.content)
        }
      }
    } else if (event.type === 'agent/inbox/spliced') {
      for (const tracker of trackers.values()) advanceInbox(tracker, event, observedAt, live)
    }
  }

  const taskEvents = new Set(['turn/start', 'turn/end', 'user/message', 'assistant/message', 'agent/inbox/spliced'])
  const applyLive = (entry, event) => {
    const { state } = entry
    const cursor = state.cursor
    if (cursor.cursor !== null && event.seq <= cursor.cursor) return
    const advanced = reduceCursor(cursor.cursor === null ? { ...cursor, cursor: event.seq - 1 } : cursor, {
      kind: 'delta', generation: cursor.generation, fromSeq: event.seq, throughSeq: event.seq,
    })
    if (!advanced.accepted) throw new Error('session event gap')
    state.cursor = advanced.state
    if (!taskEvents.has(event.type) && !Object.values(state.accepted).some(item => item.throughSeq === event.seq)) return
    // Trackers contain only scalars and immutable end markers. Keep the prior
    // map for rollback without deep-copying the entire session per frame.
    const previous = state.trackers
    const openTurns = [...entry.openTurns]
    state.trackers = new Map()
    for (const [id, tracker] of previous) state.trackers.set(id, { ...tracker })
    let committed = false
    try {
      applyEvent(entry, event, now(), true)
      committed = syncAll(entry)
      if (committed) armCancelTimer(entry)
    } finally {
      if (!committed) {
        state.cursor = cursor
        state.trackers = previous
        entry.openTurns = openTurns
      }
    }
  }

  // Validate the buffered suffix before touching shared state. Unknown live
  // streams can start mid-session, a known empty baseline must start at 0.
  const initialize = (entry, snapshot) => {
    const { sessionId, state, buffer } = entry
    const previous = { cursor: state.cursor, trackers: state.trackers, openTurns: entry.openTurns }
    const events = snapshot?.events ?? []
    let through = snapshot ? events.length - 1 : state.cursor.cursor
    const tail = []
    for (const event of buffer) {
      if (through !== null && event.seq <= through) continue
      if (through !== null && event.seq !== through + 1) throw new Error('session event gap')
      tail.push(event)
      through = event.seq
    }
    if (snapshot && snapshotStale?.(sessionId, snapshot.snapshotVersion, through, snapshot.observedAt)) {
      throw new Error('stale session baseline')
    }
    let recorded
    let committed = false
    try {
      state.trackers = new Map()
      entry.openTurns = []
      addTrackers(entry)
      for (const event of events) applyEvent(entry, event, snapshot.observedAt, false)
      for (const event of tail) applyEvent(entry, event, now(), true)
      state.cursor = { ...previous.cursor, cursor: through }
      if (snapshot) {
        const pendingCancel = new Set()
        for (const tracker of state.trackers.values()) {
          if (tracker.cancelAt !== null) pendingCancel.add(tracker.taskId)
        }
        recorded = recordSnapshot?.(sessionId, snapshot.snapshotVersion, through, snapshot.observedAt,
          snapshotSeq, tail.length ? events.concat(tail) : events,
          { deferWrites: true, pendingCancel, priorThrough: previous.cursor.cursor })
        if (recorded?.ok === false) throw new Error('baseline rejected')
      }
      committed = syncAll(entry, recorded?.updates, !!snapshot)
      if (!committed) throw new Error('baseline commit failed')
      if (recorded?.rollbacks?.length) state.cursor.generation++
      buffer.length = 0
      armCancelTimer(entry)
    } finally {
      if (!committed) {
        recorded?.undoAccepted?.()
        state.cursor = previous.cursor
        state.trackers = previous.trackers
        entry.openTurns = previous.openTurns
      }
    }
  }

  const needsBaseline = async (service, sessionId, signal) => {
    const state = await untilAbort(signal, () => service.state({ sessionId }, signal))
    if (!state || typeof state !== 'object') return true
    return state.running === true || (Array.isArray(state.queue) ? state.queue.length > 0 : state.queue != null)
  }

  // There is one consumer. Buffer only while the initial cut is outstanding.
  const consume = async (entry, stream, signal, ready) => {
    for await (const frame of stream) {
      if (signal.aborted) return
      if (frame?.type === 'ready') {
        ready.resolve(true)
        continue
      }
      const event = frame?.event
      if (frame?.type !== 'event' || !Number.isSafeInteger(event?.seq) || event.seq < 0) continue
      if (!entry.connected) {
        entry.buffer.push(event)
        continue
      }
      try { applyLive(entry, event) }
      catch {
        entry.buffer.push(event)
        entry.connection.abort()
        return
      }
    }
  }

  const connect = async entry => {
    const connection = new AbortController()
    const { signal } = connection
    const ready = deferred()
    const finished = deferred()
    const abort = () => connection.abort()
    const finish = () => {
      clearCancelTimer(entry)
      ready.resolve(false)
      finished.resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
    entry.connection = connection
    entry.buffer = []
    entry.stateEpoch++
    entry.healthySince = null
    const initTimer = setTimeout(abort, initTimeoutMs)
    const readyTimer = setTimeout(abort, readyTimeoutMs)
    initTimer.unref?.()
    readyTimer.unref?.()
    try {
      const service = controllerService()
      const stream = service.observeEvent({ address: { kind: 'session', sessionId: entry.sessionId } }, signal)
      // A stalled iterator must not hold up disposal or reconnection.
      void consume(entry, stream, signal, ready).then(abort, abort)
      const opened = await ready.promise
      clearTimeout(readyTimer)
      if (!opened || signal.aborted) return
      entry.firstReady.resolve(true)
      const baseline = entry.baselineNeeded || await needsBaseline(service, entry.sessionId, signal)
      if (signal.aborted) return
      const snapshot = baseline ? await takeSnapshot(entry.sessionId, signal, readTimeoutMs) : null
      if (signal.aborted || (baseline && !snapshot)) return
      initialize(entry, snapshot)
      if (signal.aborted) return
      clearTimeout(initTimer)
      stopDegraded(entry)
      entry.connected = true
      entry.stateEpoch++
      entry.healthySince = now()
      await finished.promise
    } finally {
      clearTimeout(readyTimer)
      clearTimeout(initTimer)
      entry.firstReady.resolve(false)
      abort()
      if (!entry.abort.signal.aborted) harvestConnectionEvidence(entry)
      entry.buffer = []
      entry.connected = false
      entry.connection = null
      entry.stateEpoch++
    }
  }

  const run = async entry => {
    const { signal } = entry.abort
    let failures = 0
    while (!signal.aborted) {
      try { await connect(entry) } catch { /* Retry with a complete cut after any stream or baseline failure. */ }
      if (signal.aborted || !hasActive(entry.sessionId)) break
      if (entry.healthySince !== null && now() - entry.healthySince >= stableAfterMs) failures = 0
      if (++failures >= 2) startDegraded(entry)
      entry.baselineNeeded = true
      await sleep(Math.min(30_000, retryBaseMs * 2 ** Math.min(failures - 1, 5)), signal)
    }
    release(entry)
  }

  const release = entry => {
    if (entry.abort.signal.aborted) return
    entry.abort.abort()
    entry.connection?.abort()
    stopDegraded(entry)
    clearCancelTimer(entry)
    sessions.delete(entry.sessionId)
    if (inFlight.get(entry.sessionId)?.owner === entry) inFlight.delete(entry.sessionId)
    onSessionRelease?.(entry.sessionId)
  }

  const ensure = async (sessionId, { baseline = false } = {}) => {
    if (monitorAbort.signal.aborted) return false
    if (!hasSubscription()) return true
    const existing = sessions.get(sessionId)
    if (existing) return existing.connected || existing.firstReady.promise
    const state = sessionStateFor?.(sessionId) ?? { cursor: { generation: 0, cursor: null }, accepted: {} }
    state.trackers ??= new Map()
    const entry = {
      sessionId, state, abort: new AbortController(), baselineNeeded: baseline,
      firstReady: deferred(), openTurns: [], buffer: [],
      connection: null, connected: false, stateEpoch: 0, pollTimer: null,
    }
    sessions.set(sessionId, entry)
    addTrackers(entry)
    void run(entry)
    return entry.firstReady.promise
  }

  const track = task => {
    if (!task || monitorAbort.signal.aborted) return
    scheduleSteer(task)
    const trackers = sessions.get(task.sessionId)?.state.trackers
    if (trackers && !trackers.has(task.taskId)) trackers.set(task.taskId, createTracker(task))
  }

  // A silent feed gets one catch-up only for queues stalled for a minute.
  const fallback = () => {
    const ids = new Set(tasks.activeAll().map(task => task.sessionId))
    for (const id of ids) {
      const entry = sessions.get(id)
      if (!entry) void ensure(id, { baseline: true })
      else if (entry.connected && staleQueue(groupFor(id))) entry.connection.abort()
    }
    for (const id of sessions.keys()) releaseIdle(id)
  }

  const start = () => {
    if (timer !== null) return
    if (monitorAbort.signal.aborted) monitorAbort = new AbortController()
    const { signal } = monitorAbort
    if (hasSubscription()) {
      try {
        lifecycleOff = lifecycle?.on?.('session/disposed', session => {
          sessions.get(session?.id ?? session?.sessionId)?.connection?.abort()
        }, { global: true })
      } catch { /* Some hosts do not expose lifecycle events. */ }
      for (const id of new Set(tasks.activeAll().map(task => task.sessionId))) void ensure(id, { baseline: true })
      timer = setInterval(fallback, 30_000)
      timer.unref?.()
      return
    }
    for (const task of tasks.activeAll()) scheduleSteer(task)
    const schedule = () => {
      if (signal.aborted) return
      timer = setTimeout(async () => {
        try { await sweep(signal) } finally { schedule() }
      }, 2_000)
      timer.unref?.()
    }
    schedule()
  }

  const stop = () => {
    monitorAbort.abort()
    if (typeof lifecycleOff === 'function') {
      try { lifecycleOff() } catch { /* the host may already be disposed */ }
      lifecycleOff = null
    }
    clearTimeout(timer)
    timer = null
    for (const timeout of steerTimers.values()) clearTimeout(timeout)
    steerTimers.clear()
    for (const entry of sessions.values()) {
      harvestConnectionEvidence(entry)
      release(entry)
    }
    inFlight.clear()
    nextSweep.clear()
    slowUntil.clear()
  }

  // A gap can prove delivery, but cannot prove a steer belongs to its parent.
  const pendingQueue = (entry, task) => {
    const tracker = { ...(entry.state.trackers.get(task.taskId) ?? createTracker(task)) }
    for (const event of entry.buffer) {
      if (isTaskMessage(event, task.taskId)) tracker.requestSeq = event.seq
      else advanceInbox(tracker, event, now(), true)
    }
    return tracker
  }

  const settleBufferedSteerReceipt = task => {
    const entry = sessions.get(task.sessionId)
    if (!entry || task.deliver !== 'steer' || TERMINAL.has(task.status)) return null
    let receipt = entry.state.trackers.get(task.taskId)
    if (receipt?.requestSeq == null) {
      if (!entry.buffer.length) return null
      let through = entry.state.cursor.cursor
      if (through === null && entry.buffer[0].seq > 1) return null
      const prefix = []
      for (const event of entry.buffer) {
        if (through !== null && event.seq <= through) continue
        if (through !== null && event.seq !== through + 1) break
        prefix.push(event)
        through = event.seq
      }
      receipt = taskEvidence(prefix, task.taskId, { openTurns: entry.openTurns })
    }
    if (!isSteerReceiptValid(task, receipt, receiptTimeoutMs)) return null
    const patch = reduceClaim(task, receipt, receiptTimeoutMs)
    if (!tasks.updateChecked) return tasks.update(task.taskId, patch)
    const saved = tasks.updateChecked(task.taskId, patch)
    return saved.ok ? saved.task : null
  }

  const harvestConnectionEvidence = entry => {
    for (const task of tasks.active(entry.sessionId)) {
      if (task.deliver === 'steer') {
        settleBufferedSteerReceipt(task)
        continue
      }
      const tracker = pendingQueue(entry, task)
      if (tracker.requestSeq !== null && (!task.delivered || task.deliveryPending)) {
        tasks.update(task.taskId, { delivered: true, acceptedAt: now(), queueEvidence: false, deliveryPending: false })
      } else if (queued(tracker) && (!task.queueEvidence || task.deliveryPending)) {
        tasks.update(task.taskId, { queueEvidence: true, deliveryPending: false })
      } else if (!queued(tracker) && queued(entry.state.trackers.get(task.taskId)) && task.queueEvidence) {
        tasks.update(task.taskId, { queueEvidence: false })
      }
    }
  }

  const markQueuedDelivered = task => tasks.update(task.taskId, {
    delivered: true, acceptedAt: now(), deliveryPending: false,
  }) ?? task

  const checkPendingEvidence = task => {
    if (!task || TERMINAL.has(task.status)) return task
    if (task.deliver === 'steer') return settleBufferedSteerReceipt(task) ?? task
    if (task.status !== 'queued') return task
    const entry = sessions.get(task.sessionId)
    const pending = entry && pendingQueue(entry, task)
    if (task.queueEvidence || queued(pending) || pending?.requestSeq != null) return markQueuedDelivered(task)
    return task
  }

  const confirmDelivery = async (task, timeoutMs = 1_000, guard = () => true) => {
    if (!task) return null
    const { signal } = monitorAbort
    const eligible = row => row && !TERMINAL.has(row.status) && (row.deliver === 'steer' || row.status === 'queued')
    const current = tasks.get(task.taskId)
    if (signal.aborted || !guard() || !eligible(current)) return current
    const initial = settleBufferedSteerReceipt(current)
    if (initial) return initial
    const snapshot = await takeSnapshot(task.sessionId, signal, timeoutMs)
    const latest = tasks.get(task.taskId)
    if (signal.aborted || !guard() || !eligible(latest)) return latest
    if (!snapshot) return checkPendingEvidence(latest)
    const buffered = settleBufferedSteerReceipt(latest)
    if (buffered) return buffered
    const { events } = snapshot
    const claimed = events.some(event => isTaskMessage(event, task.taskId))
    const inserted = latest.deliver !== 'steer' && inboxQueued(events, task.taskId)
    if (!claimed && !inserted) return checkPendingEvidence(latest)
    const result = reconcileOne(latest, snapshot)
    if (!result.accepted || result.task?.status !== 'queued') return result.task
    return inserted ? markQueuedDelivered(result.task) : checkPendingEvidence(result.task)
  }

  const settle = async (task, options) => {
    if (!task) return null
    const { sessionId, taskId } = task
    if (monitorAbort.signal.aborted) return tasks.get(taskId)
    const entry = sessions.get(sessionId)
    if (!hasSubscription() || entry?.pollTimer) await refresh(sessionId, options)
    else if (!entry && hasActive(sessionId)) void ensure(sessionId, { baseline: true })
    return tasks.get(taskId)
  }

  return {
    read, settle, ensure, confirmDelivery, checkPendingEvidence, track, releaseIdle, refreshHeld, start, stop,
  }
}
