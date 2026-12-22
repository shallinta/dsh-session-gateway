export const TERMINAL_STATUS = new Set(['completed', 'failed', 'cancelled', 'unknown'])
export const isTerminalStatus = (status) => TERMINAL_STATUS.has(status)

export const textOfBlocks = (content) => Array.isArray(content)
  ? content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
  : ''

// DSH appends UserMessage directly. Its turn is the one open at the
// matching rpcId, never a subsequent turn/start or the requested parent.
export function messageTurn(data, openTurns) {
  return Number.isInteger(data.turn) ? data.turn : openTurns.at(-1) ?? null
}

export function isSteerReceiptValid(task, { requestTime, turn }, timeoutMs) {
  return Number.isInteger(task.parentTurn) && turn === task.parentTurn
    && Number.isFinite(requestTime) && requestTime >= task.createdAt && requestTime <= task.createdAt + timeoutMs
}

export function isTaskMessage(event, taskId) {
  return event?.type === 'user/message' && Number.isSafeInteger(event.seq) && event.seq >= 0
    && event.data?.source?.rpcId === taskId
}

/** Replay a complete log or a contiguous buffer following known open turns. */
export function taskEvidence(events, taskId, { openTurns = [], withText = false } = {}) {
  let requestSeq = null
  let requestTime = null
  let turn = null
  let ended = null
  let text = ''
  let inboxInserted = false
  const open = [...openTurns]
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const data = event.data ?? {}
    if (event.type === 'turn/start' && Number.isInteger(data.turn)) {
      if (!open.includes(data.turn)) open.push(data.turn)
    } else if (event.type === 'turn/end' && Number.isInteger(data.turn)) {
      if (data.turn === turn && ended === null) ended = { kind: data.reason?.kind ?? 'unknown' }
      const index = open.indexOf(data.turn)
      if (index !== -1) open.splice(index, 1)
    } else if (requestSeq === null && isTaskMessage(event, taskId)) {
      requestSeq = event.seq
      requestTime = event.time
      turn = messageTurn(data, open)
    } else if (withText && event.type === 'assistant/message' && ended === null
      && turn !== null && data.turn === turn && event.seq > requestSeq) {
      text += textOfBlocks(data.message?.content)
    } else if (event.type === 'agent/inbox/spliced' && data.outcome !== 'canceled'
      && (data.target === 'next-turn' || data.target === 'next-step')
      && Array.isArray(data.inserted)
      && data.inserted.some((message) => message?.source?.rpcId === taskId)) inboxInserted = true
  }
  return { requestSeq, requestTime, turn, ended, text, inboxInserted, openTurn: open.at(-1) ?? null }
}

// Moving a message from next-turn to next-step removes it before reinsertion.
export function advanceInbox(tracker, event, at, live = false) {
  if (tracker.queueInvalid || event?.type !== 'agent/inbox/spliced') return
  const { target, start, removedCount = 0, inserted, outcome } = event.data ?? {}
  if (target !== 'next-turn' && target !== 'next-step') return
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(removedCount)
    || removedCount < 0 || !Array.isArray(inserted)) {
    tracker.queueInvalid = true
    tracker.position = -1
    tracker.cancelled = false
    tracker.cancelAt = null
    return
  }
  const index = inserted.findIndex(message => message?.source?.rpcId === tracker.taskId)
  if (index !== -1) {
    tracker.queue = target
    tracker.position = start + index
    tracker.cancelled = false
    tracker.cancelAt = null
  } else if (tracker.queue === target && tracker.position >= start) {
    if (tracker.position >= start + removedCount) {
      tracker.position += inserted.length - removedCount
      return
    }
    tracker.position = -1
    const cancelled = outcome === 'canceled'
    tracker.cancelled = cancelled && !live && (!Number.isFinite(event.time) || at - event.time >= 1000)
    tracker.cancelAt = cancelled && !tracker.cancelled ? Date.now() + 1100 : null
  }
}

function replayInbox(events, taskId, at) {
  const tracker = { taskId, position: -1, cancelled: false }
  for (const event of events) advanceInbox(tracker, event, at)
  return tracker
}

export const inboxCancelled = (events, taskId, at = Date.now()) => replayInbox(events, taskId, at).cancelled
export const inboxQueued = (events, taskId) => replayInbox(events, taskId, 0).position >= 0
