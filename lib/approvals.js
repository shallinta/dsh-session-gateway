/**
 * Delegated approval broker.
 *
 * DSH asks for tool permission through the `approval/request` waterfall. A
 * listener can answer with `allowed-once` / `rejected`, or call `next()` to
 * leave the request to the normal human chain. This broker only takes over a
 * request when:
 *
 *   - exactly one active task of one source owns the session,
 *   - that source's grant is in `delegated` mode,
 *   - the source still has an active token with `approvals:decide`.
 *
 * Everything else falls through to `next()`. A decision is one-shot; the
 * pending request is removed from the answerable set before it resolves.
 */
import crypto from 'node:crypto'

const DEFAULT_TIMEOUT_MS = 120_000
const RETENTION_MS = 10 * 60_000

const textOf = (value, max = 500) => {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

export function createApprovalBroker({ store, tasks, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const rows = new Map()

  const prune = () => {
    const cutoff = Date.now() - RETENTION_MS
    for (const [id, row] of rows) {
      if (row.state === 'pending') continue
      if (row.updatedAt < cutoff) rows.delete(id)
    }
    let overflow = rows.size - 200
    if (overflow <= 0) return
    for (const [id, row] of rows) {
      if (overflow <= 0) break
      if (row.state === 'pending') continue
      rows.delete(id)
      overflow -= 1
    }
  }

  const view = (row) => ({
    approvalId: row.approvalId,
    sessionId: row.sessionId,
    taskId: row.taskId,
    toolName: row.toolName,
    reason: row.reason,
    state: row.state,
    outcome: row.outcome,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    ...(row.decidedAt === undefined ? {} : { decidedAt: row.decidedAt }),
    ...(row.decidedBy === undefined ? {} : { decidedBy: row.decidedBy }),
  })

  const setTaskApproval = (taskId, approval) => {
    if (taskId === '') return
    try { tasks.update(taskId, { approval }) } catch { /* ignore */ }
  }

  const eligible = (req) => {
    if (req === null || typeof req !== 'object') return null
    const callId = textOf(req.callId, 200)
    if (callId === '') return null
    const sessionId = typeof req.agent?.id === 'string' ? req.agent.id : typeof req.agent?.session?.id === 'string' ? req.agent.session.id : ''
    if (sessionId === '') return null

    const existing = [...rows.values()].find((row) => row.sessionId === sessionId && row.callId === callId)
    if (existing !== undefined) {
      return { existing }
    }

    const active = tasks.active(sessionId).filter((task) => task.deliver !== 'steer')
    const running = active.filter((task) => task.status === 'running')
    const candidates = running.length > 0 ? running : active
    if (candidates.length !== 1) return null
    const task = candidates[0]
    if (task.status !== 'running' && task.status !== 'queued') return null

    const source = store.listSources().find((row) => row.id === task.sourceId)
    if (source === undefined) return null
    const grant = store.getGrant(source.id, sessionId)
    if (grant === null || grant.approvalMode !== 'delegated') return null
    const token = source.activeToken
    if (token === null || !Array.isArray(token.scopes) || !token.scopes.includes('approvals:decide')) return null

    return {
      task,
      source,
      grant,
      sessionId,
      callId,
      toolName: textOf(req.toolName, 120) || 'tool',
      reason: textOf(req.reason ?? req.displayReason, 500),
    }
  }

  const handle = (req, next) => {
    const match = eligible(req)
    if (match === null) return next()
    if (match.existing !== undefined) {
      const row = match.existing
      if (row.state === 'pending') return row.promise
      if (row.outcome !== null && row.outcome !== undefined) return Promise.resolve(row.outcome)
      return next()
    }

    const { task, source, sessionId, callId, toolName, reason } = match
    const approvalId = 'apr_' + crypto.randomBytes(8).toString('hex')
    const now = Date.now()
    const row = {
      approvalId,
      sourceId: source.id,
      sourceName: source.name,
      sessionId,
      taskId: task.taskId,
      callId,
      toolName,
      reason,
      state: 'pending',
      outcome: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + timeoutMs,
    }

    let finish = () => {}
    let timer = null
    let signal = null
    const cleanup = () => {
      if (timer !== null) { clearTimeout(timer); timer = null }
      if (signal !== null) {
        try { signal.removeEventListener('abort', onAbort) } catch { /* ignore */ }
        signal = null
      }
    }
    const settle = (state, outcome) => {
      if (row.state !== 'pending') return
      row.state = state
      row.outcome = outcome
      row.updatedAt = Date.now()
      if (state !== 'pending') row.decidedAt = Date.now()
      cleanup()
      setTaskApproval(task.taskId, {
        approvalId,
        state,
        toolName,
        callId,
        ...(outcome === null ? {} : { outcome }),
        ...(row.decidedBy === undefined ? {} : { decidedBy: row.decidedBy }),
      })
      if (outcome === null) {
        let result
        try { result = (typeof row.fallback === 'function' ? row.fallback : next)() } catch { result = 'unavailable' }
        finish(Promise.resolve(result))
      } else {
        finish(outcome)
      }
    }
    const onAbort = () => {
      if (row.state !== 'pending') return
      row.state = 'cancelled'
      row.updatedAt = Date.now()
      row.decidedAt = Date.now()
      cleanup()
      setTaskApproval(task.taskId, { approvalId, state: 'cancelled', toolName, callId })
      finish('cancelled')
    }

    row.promise = new Promise((resolve) => { finish = resolve })
    row.finish = (value) => finish(value)
    row.fallback = next
    row.decide = (decision, decidedBy) => {
      if (row.state !== 'pending') return { ok: false, state: row.state, row }
      const grant = store.getGrant(row.sourceId, row.sessionId)
      if (grant === null || grant.approvalMode !== 'delegated') {
        settle('superseded', null)
        return { ok: false, state: 'superseded', row }
      }
      const current = tasks.get(task.taskId)
      if (current === null || ['completed', 'failed', 'cancelled', 'unknown'].includes(current.status)) {
        settle('superseded', null)
        return { ok: false, state: 'superseded', row }
      }
      row.decidedBy = decidedBy
      row.updatedAt = Date.now()
      settle('decided', decision === 'approve' ? 'allowed-once' : 'rejected')
      return { ok: true, state: 'decided', row }
    }

    rows.set(approvalId, row)
    prune()
    timer = setTimeout(() => {
      if (row.state !== 'pending') return
      row.state = 'expired'
      row.updatedAt = Date.now()
      cleanup()
      setTaskApproval(task.taskId, { approvalId, state: 'expired', toolName, callId })
      let result
      try { result = next() } catch { result = 'unavailable' }
      finish(Promise.resolve(result))
    }, timeoutMs)
    timer.unref?.()
    row.timer = timer

    if (req.signal !== undefined && req.signal !== null && typeof req.signal.addEventListener === 'function') {
      signal = req.signal
      signal.addEventListener('abort', onAbort, { once: true })
    }

    setTaskApproval(task.taskId, { approvalId, state: 'pending', toolName, callId, createdAt: now, expiresAt: row.expiresAt })
    store.audit('source:' + source.id, 'approval.request', { approvalId, sessionId, taskId: task.taskId, callId, toolName })
    return row.promise
  }

  const list = (sourceId, state) => {
    prune()
    const items = []
    for (const row of rows.values()) {
      if (row.sourceId !== sourceId) continue
      if (typeof state === 'string' && state !== '' && row.state !== state) continue
      items.push(view(row))
    }
    return items.sort((a, b) => b.createdAt - a.createdAt).slice(0, 100)
  }

  const get = (sourceId, approvalId) => {
    const row = rows.get(approvalId)
    if (row === undefined || row.sourceId !== sourceId) return null
    return view(row)
  }

  const decide = (sourceId, approvalId, decision, decidedBy = 'token') => {
    const row = rows.get(approvalId)
    if (row === undefined || row.sourceId !== sourceId) return { ok: false, code: 'approval-not-found' }
    if (row.state !== 'pending') return { ok: false, code: 'approval-not-pending', state: row.state, approval: view(row) }
    const result = row.decide(decision, decidedBy)
    if (!result.ok) return { ok: false, code: 'approval-not-pending', state: result.state, approval: view(row) }
    store.audit('source:' + sourceId, 'approval.decide', { approvalId, decision, state: row.state, outcome: row.outcome })
    return { ok: true, approval: view(row) }
  }

  const closeAll = () => {
    for (const row of rows.values()) {
      if (row.state !== 'pending') continue
      row.state = 'cancelled'
      row.updatedAt = Date.now()
      row.decidedAt = Date.now()
      if (row.timer !== undefined && row.timer !== null) { clearTimeout(row.timer); row.timer = null }
      setTaskApproval(row.taskId, { approvalId: row.approvalId, state: 'cancelled', toolName: row.toolName, callId: row.callId })
      const fallback = typeof row.fallback === 'function' ? row.fallback : () => 'unavailable'
      let result
      try { result = fallback() } catch { result = 'unavailable' }
      if (typeof row.finish === 'function') row.finish(Promise.resolve(result))
    }
  }

  return { handle, list, get, decide, closeAll }
}
