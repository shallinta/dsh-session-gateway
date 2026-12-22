/**
 * HTTP surface for the session gateway.
 *
 * Two route families share one handler module:
 *   /api/session-gateway/admin/*  DSH browser auth (route auth: 'required')
 *   /api/session-gateway/v1/*     gateway token auth (route auth: 'anonymous')
 */
import crypto from 'node:crypto'
import { DEFAULT_MAX_PENDING, SCOPES } from './store.js'
import { createTaskMonitor } from './task-monitor.js'
import { createTaskBoard } from './tasks.js'
import { createTaskWriter } from './task-writer.js'
import { createTaskProgress } from './task-progress.js'
import { taskEvidence } from './task-evidence.js'
import { isTerminalStatus } from './task-evidence.js'
import { createApprovalBroker } from './approvals.js'
import { createTaskChangeHub } from './task-events.js'
import { admissionView, canAdmitQueue } from './admission-barrier.js'

export const ADMIN_PREFIX = '/api/session-gateway/admin'
export const V1_PREFIX = '/api/session-gateway/v1'

const RATE_WINDOW_MS = 60_000
const RATE_MAX = 120
const FAILURE_WINDOW_MS = 10 * 60_000
const FAILURE_MAX = 20
const FAILURE_BLOCK_MS = 10 * 60_000
const BODY_LIMIT = 64 * 1024

const sendJson = (res, status, body, extra = {}) => {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...extra,
  })
  res.end(text)
}

const fail = (res, status, code, message, extra = {}) => sendJson(res, status, { ok: false, code, message, ...extra })

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = []
  let size = 0
  req.on('data', (chunk) => {
    size += chunk.length
    if (size > BODY_LIMIT) {
      reject(Object.assign(new Error('body too large'), { code: 'body-too-large' }))
      req.destroy()
      return
    }
    chunks.push(chunk)
  })
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8').trim()
    if (text === '') return resolve({})
    try {
      const parsed = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(Object.assign(new Error('body must be a JSON object'), { code: 'invalid-body' }))
        return
      }
      resolve(parsed)
    } catch {
      reject(Object.assign(new Error('body is not valid JSON'), { code: 'invalid-body' }))
    }
  })
  req.on('error', reject)
})

const remoteOf = (req) => {
  const socket = req.socket
  return typeof socket?.remoteAddress === 'string' ? socket.remoteAddress : ''
}

const forwardedOf = (req) => {
  const value = req.headers['x-forwarded-for'] ?? req.headers.forwarded
  if (typeof value === 'string') return value.slice(0, 300)
  if (Array.isArray(value)) return value.join(', ').slice(0, 300)
  return ''
}

const transportOf = (req) => (req.headers['x-gateway-transport'] === 'mcp' ? 'mcp' : 'http')

const bearerOf = (req) => {
  const header = req.headers.authorization
  if (typeof header === 'string' && /^Bearer\s+/i.test(header)) return header.replace(/^Bearer\s+/i, '').trim()
  const direct = req.headers['x-gateway-token']
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  if (Array.isArray(direct) && typeof direct[0] === 'string') return direct[0].trim()
  return ''
}

const msSince = (start) => Number(process.hrtime.bigint() - start) / 1e6

const num = (value) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export function createGateway({ ctx, store, config = {}, version = '0.1.0', mcpPath = '', skill = null, tokenFile = null }) {
  const enabled = config.enabled !== false
  const defaultMaxPending = Number.isInteger(config.defaultMaxPendingPerSource)
    ? Math.max(1, Math.min(20, config.defaultMaxPendingPerSource))
    : DEFAULT_MAX_PENDING

  const STEER_RECEIPT_TIMEOUT_MS = 30_000
  const taskChanges = createTaskChangeHub()
  let stopping = false
  let gatewayEpoch = 0
  let approvals = null
  const unDispatched = new Set()
  const taskBoard = createTaskBoard({
    dir: store.dir,
    onWriteStopped: () => taskChanges.notifyAll(),
    onChange: (taskId, meta) => {
      taskChanges.notify(taskId)
      if (approvals === null) return
      const task = tasks.get(taskId)
      if (task === null) return
      const stillAdmissionHeld = task.status === 'unknown' && (task.admissionHold === true || task.admissionActive === true)
      if (isTerminalStatus(task.status) && !stillAdmissionHeld) progress.drop(taskId)
      if (isTerminalStatus(task.status)) unDispatched.delete(taskId)
      if (isTerminalStatus(task.status)) approvals.closeForTask?.(taskId)
      else if (task.deliver !== 'steer' && (task.status !== 'running' || meta?.leftRunning === true)) {
        approvals.closeForTask?.(taskId, 'superseded')
      }
      if (meta?.leftRunning === true) approvals.invalidateForTask?.(taskId)
    },
  })
  const tasks = createTaskWriter(taskBoard)
  const taskWritesStopped = () => tasks.isWriteStopped?.() === true
  const taskWriteError = () => ({
    ok: false, code: 'task-write-stopped',
    message: 'task storage failed; writes are stopped until the gateway restarts',
    ...tasks.writeStatus?.(),
  })
  const approvalTimeoutMs = Number.isInteger(config.approvalTimeoutMs)
    ? Math.max(5000, Math.min(600000, config.approvalTimeoutMs))
    : 120000
  approvals = createApprovalBroker({ store, tasks, timeoutMs: approvalTimeoutMs,
    currentGeneration: (sessionId) => progress?.stateFor(sessionId).cursor.generation })

  const annotateTokenFile = (source) => {
    if (source === null || source === undefined) return source
    if (source.tokenFile === null || source.tokenFile === undefined || tokenFile === null) return source
    return { ...source, tokenFile: { ...source.tokenFile, exists: tokenFile.exists(source.tokenFile.fileName) } }
  }

  const taskView = (task) => ({
    taskId: task.taskId,
    sessionId: task.sessionId,
    status: task.status,
    delivered: task.delivered === true,
    deliver: task.deliver ?? 'queue',
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.turn !== undefined && task.turn !== null ? { turn: task.turn } : {}),
    ...(task.result !== undefined ? { result: task.result } : {}),
    ...(task.partialResult !== undefined ? { partialResult: task.partialResult } : {}),
    ...(task.error !== undefined ? { error: task.error } : {}),
    ...(task.deliver === 'steer' ? {
      resultScope: 'parent-task',
      ...(task.parentTaskId === undefined ? {} : { parentTaskId: task.parentTaskId }),
      ...(task.receiptState === undefined ? {} : { receiptState: task.receiptState }),
      ...(task.observedTurn === undefined ? {} : { observedTurn: task.observedTurn }),
      ...(task.parentTurn === undefined ? {} : { parentTurn: task.parentTurn }),
    } : {}),
    ...(task.approval !== undefined ? {
      approval: (() => {
        const fromBroker = approvals === null ? null : approvals.get(task.sourceId, task.approval.approvalId)
        if (fromBroker !== null) return fromBroker
        if (task.approval.state === 'pending' && (isTerminalStatus(task.status) || task.status === 'queued')) {
          return { ...task.approval, state: 'cancelled' }
        }
        return task.approval
      })(),
    } : {}),
    ...(task.status === 'unknown' || task.deliveryPending === true ? { resend: false } : {}),
    ...(task.deliveryPending === true ? { deliveryPending: true } : {}),
    ...(task.admissionHold === true ? { admissionHold: true } : {}),
    ...(task.admissionActive === true ? { admissionActive: true } : {}),
  })

  const progress = createTaskProgress({ tasks, steerTimeoutMs: STEER_RECEIPT_TIMEOUT_MS })
  const { reconcile, snapshotStale, recordSnapshot } = progress

  /** Prove the parent task still owns an open turn before injecting a steer. */
  const parentTurnOpen = async (parent) => {
    const events = await monitor.read(parent.sessionId, { fresh: true })
    if (events === null) return { ok: false, code: 'parent-turn-unknown' }
    const evidence = taskEvidence(events, parent.taskId)
    if (evidence.requestSeq === null) return { ok: false, code: 'parent-turn-unknown' }
    if (evidence.ended !== null) return { ok: false, code: 'parent-turn-closed' }
    if (!Number.isInteger(evidence.turn) || evidence.openTurn === null) {
      return { ok: false, code: 'parent-turn-unknown' }
    }
    if (evidence.openTurn !== evidence.turn) return { ok: false, code: 'parent-turn-closed' }
    return { ok: true, turn: evidence.turn }
  }

  const monitor = createTaskMonitor({
    query: () => service('sessionQuery'),
    controller: () => service('sessionController'),
    tasks,
    reconcile,
    reconcileMany: progress.reconcileMany,
    onSessionRelease: (sessionId) => progress.clearSession(sessionId),
    lifecycle: ctx,
    snapshotStale,
    recordSnapshot,
    sessionStateFor: progress.stateFor,
  })
  const settleTask = (task, options) => task === null || isTerminalStatus(task.status) ? task : monitor.settle(task, options)
  const updateTaskWithRetry = async (taskId, patch, guard = null, attempts = 4) => {
    let result = null
    for (let i = 0; i < attempts; i += 1) {
      if (tasks.isWriteStopped?.() === true) return { ok: false, task: tasks.get(taskId) }
      if (typeof guard === 'function' && !guard()) return { ok: false, task: tasks.get(taskId) }
      const nextPatch = typeof patch === 'function' ? patch(tasks.get(taskId)) : patch
      if (nextPatch === null || nextPatch === undefined) return { ok: false, task: tasks.get(taskId) }
      result = typeof tasks.updateChecked === 'function'
        ? tasks.updateChecked(taskId, nextPatch)
        : { ok: true, task: tasks.update(taskId, nextPatch) }
      if (result?.ok !== false) return result
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return { ok: false, task: tasks.get(taskId) }
  }
  const recoverPendingDeliveries = async () => {
    const epoch = gatewayEpoch
    const currentEpoch = () => !stopping && epoch === gatewayEpoch
    for (const task of (typeof tasks.allAll === 'function' ? tasks.allAll() : tasks.activeAll())) {
      if (!isTerminalStatus(task.status) || task.deliveryPending !== true) continue
      const saved = await updateTaskWithRetry(task.taskId, { deliveryPending: false }, currentEpoch)
      if (saved.ok) monitor.releaseIdle(task.sessionId)
    }
    for (const task of tasks.activeAll()) {
      if (task.dispatchPhase !== 'preparing') continue
      const saved = await updateTaskWithRetry(task.taskId, {
        status: 'cancelled', error: 'gateway-stopped', dispatchPhase: 'cancelled',
      }, currentEpoch)
      if (saved.ok) monitor.releaseIdle(task.sessionId)
    }
    const evidenceOf = (task) => task !== null && (task.deliver === 'steer'
      ? task.status === 'completed' && task.receiptState === 'observed'
      : task.status === 'running' || task.status === 'completed' || task.delivered === true || task.queueEvidence === true)
    for (const task of tasks.activeAll()) {
      if (task.deliveryPending !== true) continue
      if (!currentEpoch()) return
      const deadline = Date.now() + 1_500
      let current = task
      try {
        current = (await monitor.confirmDelivery(task, 1_000, currentEpoch)) ?? task
      } catch { /* keep the snapshot */ }
      if (!currentEpoch()) return
      current = tasks.get(task.taskId) ?? current
      while (current !== null && !isTerminalStatus(current.status) && current.deliveryPending === true
        && !evidenceOf(current) && Date.now() < deadline) {
        const evidenceTask = monitor.checkPendingEvidence(tasks.get(task.taskId) ?? current)
        if (evidenceTask !== null) current = evidenceTask
        if (isTerminalStatus(current.status) || evidenceOf(current)) break
        await taskChanges.wait(task.taskId, Math.min(50, Math.max(1, deadline - Date.now())))
        if (!currentEpoch()) return
        current = tasks.get(task.taskId) ?? current
      }
      if (current !== null && !isTerminalStatus(current.status) && current.deliveryPending === true) {
        const evidenceTask = monitor.checkPendingEvidence(current)
        if (evidenceTask !== null) current = evidenceTask
      }
      if (current === null) continue
      if (isTerminalStatus(current.status)) {
        if (current.deliveryPending === true) tasks.update(task.taskId, { deliveryPending: false })
        monitor.releaseIdle(task.sessionId)
        continue
      }
      if (current.deliveryPending !== true) continue
      if (evidenceOf(current)) {
        tasks.update(task.taskId, {
          deliveryPending: false, dispatchError: null,
          ...(current.deliver !== 'steer' && current.delivered !== true
            ? { delivered: true, acceptedAt: Date.now() } : {}),
        })
        continue
      }
      const saved = await updateTaskWithRetry(task.taskId, {
        status: 'unknown', error: 'delivery-unknown', deliveryPending: false, admissionHold: true,
        ...(current.deliver === 'steer' ? { receiptState: 'unconfirmed' } : {}),
      }, currentEpoch)
      if (saved.ok) monitor.releaseIdle(task.sessionId)
    }
    recoverAdmissionHolds()
  }
  const recoverAdmissionHolds = () => {
    if (typeof tasks.allAll !== 'function') return
    const sessions = new Set(tasks.allAll()
      .filter((task) => task.status === 'unknown' && (task.admissionHold === true || task.admissionActive === true))
      .map((task) => task.sessionId))
    let modern = false
    try { modern = typeof service('sessionController')?.observeEvent === 'function' } catch { /* old host */ }
    for (const sessionId of sessions) {
      if (modern) void monitor.ensure(sessionId, { baseline: true })
      else void monitor.refreshHeld(sessionId)
    }
  }
  let approvalOff = null
  let approvalListenerActive = false
  const start = () => {
    stopping = false
    gatewayEpoch += 1
    tasks.open()
    for (const task of tasks.allAll?.() ?? []) {
      if (task.approval?.state !== 'pending') continue
      const live = approvals.get(task.sourceId, task.approval.approvalId)
      if (live === null || live.state !== 'pending') {
        tasks.updateChecked(task.taskId, { ...tasks.get(task.taskId), approval: { ...task.approval, state: 'cancelled' } })
      }
    }
    monitor.start()
    void recoverPendingDeliveries()
    startWorkspaceFollow()
    if (approvalOff === null && typeof ctx.on === 'function') {
      try {
        const off = ctx.on('approval/request', (req, next) => approvals.handle(req, next), { prepend: true })
        approvalOff = typeof off === 'function' ? off : null
        approvalListenerActive = true
      } catch (error) {
        console.error('[session-gateway] approval listener registration failed:', error)
      }
    }
  }
  const stop = () => {
    stopping = true
    gatewayEpoch += 1
    for (const taskId of [...unDispatched]) {
      const task = tasks.get(taskId)
      if (task !== null && !isTerminalStatus(task.status)) {
        tasks.update(taskId, { status: 'cancelled', error: 'gateway-stopped' })
      }
    }
    unDispatched.clear()
    monitor.stop()
    progress.clear()
    if (workspaceAbort !== null) { workspaceAbort.abort(); workspaceAbort = null }
    if (typeof approvalOff === 'function') { try { approvalOff() } catch { /* ignore */ } }
    approvalOff = null
    approvalListenerActive = false
    try { approvals.closeAll() } catch { /* ignore */ }
    try { approvals.resetHistory?.() } catch { /* ignore */ }
    tasks.close()
  }

  // ---- rate limiting, in memory only -------------------------------------
  const tokenWindows = new Map()
  const ipFailures = new Map()

  const allowed = (tokenId) => {
    const now = Date.now()
    const row = tokenWindows.get(tokenId)
    if (row === undefined || now - row.start >= RATE_WINDOW_MS) {
      tokenWindows.set(tokenId, { start: now, count: 1 })
      return true
    }
    if (row.count >= RATE_MAX) return false
    row.count += 1
    return true
  }

  const ipBlocked = (ip) => {
    const row = ipFailures.get(ip)
    return row !== undefined && row.blockedUntil > Date.now()
  }

  const noteFailure = (ip) => {
    const now = Date.now()
    const row = ipFailures.get(ip)
    if (row === undefined || now - row.firstAt > FAILURE_WINDOW_MS) {
      ipFailures.set(ip, { firstAt: now, count: 1, blockedUntil: 0 })
      return
    }
    row.count += 1
    if (row.count >= FAILURE_MAX) row.blockedUntil = now + FAILURE_BLOCK_MS
  }

  const clearFailures = (ip) => { ipFailures.delete(ip) }

  // ---- host services ------------------------------------------------------
  const service = (name) => {
    try { return ctx.get(name) } catch { return undefined }
  }

  const liveIds = () => {
    const ids = new Set()
    try {
      const agents = service('agents')
      for (const agent of agents?.list?.() || []) {
        const id = typeof agent?.id === 'string' ? agent.id : agent?.session?.id
        if (typeof id === 'string') ids.add(id)
      }
    } catch { /* ignore */ }
    return ids
  }

  const mapRecord = (record) => {
    const header = record?.header && typeof record.header === 'object' ? record.header : {}
    const id = record?.id ?? record?.sessionId ?? header.id
    if (typeof id !== 'string' || id === '') return null
    return {
      id,
      title: '',
      cwd: typeof record?.cwd === 'string' ? record.cwd : (typeof header.cwd === 'string' ? header.cwd : ''),
      updatedAt: record?.updatedAt ?? header.updatedAt ?? null,
      origin: typeof header.origin === 'string' ? header.origin : undefined,
      live: false,
      persisted: record?.persisted === true,
    }
  }

  const listSessions = async () => {
    const query = service('sessionQuery')
    if (query === undefined || typeof query.listSessions !== 'function') {
      return { items: [], warning: 'session-query-unavailable' }
    }
    // The controller list is the sidebar's visible set. Blank sessions (new
    // drafts that were never used) are not shown there, so keep them out of
    // the picker as well.
    let visible = null
    const controller = service('sessionController')
    if (controller !== undefined && typeof controller.list === 'function') {
      try {
        const value = await controller.list({}, new AbortController().signal)
        visible = new Map()
        for (const summary of Array.isArray(value?.items) ? value.items : []) {
          visible.set(String(summary.sessionId), summary)
        }
      } catch { visible = null }
    }
    try {
      const records = await query.listSessions()
      const items = []
      for (const record of Array.isArray(records) ? records : []) {
        const mapped = mapRecord(record)
        if (mapped === null) continue
        if (visible !== null) {
          const summary = visible.get(mapped.id)
          if (summary === undefined || summary.blank === true) continue
        }
        items.push(mapped)
      }
      const live = liveIds()
      for (const item of items) item.live = live.has(item.id)
      return { items }
    } catch (error) {
      return { items: [], warning: 'session-query-failed: ' + (error?.message || String(error)).slice(0, 120) }
    }
  }

  /**
   * Log-backed titles. SessionRecord carries no title; the title plugin folds
   * it from `session/title` events, so read it in one corpus observation.
   */
  const titlesOf = async (ids) => {
    const query = service('sessionQuery')
    const unique = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id !== ''))].slice(0, 500)
    if (query === undefined || unique.length === 0) return new Map()
    try {
      if (typeof query.readTitleSnapshots === 'function') {
        const results = await query.readTitleSnapshots(unique)
        const map = new Map()
        for (const result of Array.isArray(results) ? results : []) {
          const title = result?.status === 'fulfilled' ? result.value?.title?.title : undefined
          if (typeof title === 'string' && title.trim() !== '') map.set(result.sessionId, title.trim())
        }
        return map
      }
      if (typeof query.readTitle === 'function') {
        const map = new Map()
        await Promise.all(unique.map(async (id) => {
          try {
            const snapshot = await query.readTitle(id)
            const title = snapshot?.title
            if (typeof title === 'string' && title.trim() !== '') map.set(id, title.trim())
          } catch { /* isolated per session */ }
        }))
        return map
      }
      return new Map()
    } catch {
      return new Map()
    }
  }

  let workspaceState = null
  let workspaceAbort = null

  const applyWorkspaceFrame = (frame) => {
    if (frame === null || typeof frame !== 'object') return
    if (frame.type === 'baseline' || frame.type === 'replace') {
      const value = frame.value !== null && typeof frame.value === 'object' ? frame.value : {}
      workspaceState = {
        workspaces: Array.isArray(value.items) ? value.items.map((workspace) => ({ ...workspace })) : [],
        archived: new Set((Array.isArray(value.archivedSessionIds) ? value.archivedSessionIds : []).map(String)),
      }
      return
    }
    if (workspaceState === null) workspaceState = { workspaces: [], archived: new Set() }
    if (frame.type === 'upsert' && frame.workspace !== null && typeof frame.workspace === 'object') {
      const index = workspaceState.workspaces.findIndex((workspace) => workspace.workspaceId === frame.workspace.workspaceId)
      if (index === -1) workspaceState.workspaces.push({ ...frame.workspace })
      else workspaceState.workspaces[index] = { ...frame.workspace }
      return
    }
    if (frame.type === 'remove') {
      workspaceState.workspaces = workspaceState.workspaces.filter((workspace) => workspace.workspaceId !== frame.workspaceId)
      return
    }
    if (frame.type === 'order' && Array.isArray(frame.workspaceIds)) {
      const byId = new Map(workspaceState.workspaces.map((workspace) => [workspace.workspaceId, workspace]))
      const ordered = []
      for (const id of frame.workspaceIds) {
        const workspace = byId.get(id)
        if (workspace !== undefined) { ordered.push(workspace); byId.delete(id) }
      }
      workspaceState.workspaces = [...ordered, ...byId.values()]
      return
    }
    if (frame.type === 'archived') {
      workspaceState.archived = new Set((Array.isArray(frame.archivedSessionIds) ? frame.archivedSessionIds : []).map(String))
    }
  }

  const startWorkspaceFollow = () => {
    if (workspaceAbort !== null) return
    const controller = service('workspaceController')
    if (controller === undefined || typeof controller.follow !== 'function') return
    const abort = new AbortController()
    workspaceAbort = abort
    void (async () => {
      while (!abort.signal.aborted) {
        try {
          for await (const frame of controller.follow(abort.signal)) {
            if (abort.signal.aborted) break
            applyWorkspaceFrame(frame)
          }
        } catch (error) {
          if (abort.signal.aborted) break
          console.error('[session-gateway] workspace follow failed:', error)
        }
        if (abort.signal.aborted) break
        await sleep(2000)
      }
    })()
  }

  const workspaceSnapshot = async () => {
    if (workspaceState !== null) {
      return {
        workspaces: workspaceState.workspaces.map((workspace) => ({
          workspaceId: workspace.workspaceId,
          title: workspace.title,
          path: workspace.path,
          sessionIds: [...(workspace.sessionIds || [])],
        })),
        archived: new Set(workspaceState.archived),
      }
    }
    const registry = service('workspaceRegistry')
    if (registry !== undefined && typeof registry.list === 'function') {
      try {
        const archived = Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds.map(String) : []
        return {
          workspaces: registry.list().map((workspace) => ({
            workspaceId: workspace.id,
            title: workspace.title,
            path: workspace.path,
            sessionIds: [...(workspace.sessionIds || [])],
          })),
          archived: new Set(archived),
        }
      } catch { /* fall through */ }
    }
    return { workspaces: [], archived: new Set() }
  }

  const sessionGroups = (items, snapshot) => {
    const byId = new Map(items.map((item) => [item.id, item]))
    const seen = new Set()
    const groups = []
    for (const workspace of snapshot.workspaces) {
      const sessions = []
      for (const id of Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []) {
        if (seen.has(id)) continue
        seen.add(id)
        if (snapshot.archived.has(id)) continue
        const item = byId.get(id)
        if (item === undefined || item.origin === 'subagent') continue
        sessions.push(item)
      }
      if (sessions.length > 0) {
        groups.push({
          id: workspace.workspaceId || workspace.id || workspace.path || 'workspace',
          title: workspace.title || workspace.path || '',
          path: workspace.path || '',
          sessions,
        })
      }
    }
    const rest = items.filter((item) => !seen.has(item.id) && !snapshot.archived.has(item.id) && item.origin !== 'subagent')
    if (rest.length > 0) groups.push({ id: '__ungrouped', title: '', path: '', ungrouped: true, sessions: rest })
    return groups
  }

  const grantView = (grant, titles, live) => ({
    sessionId: grant.sessionId,
    title: titles.get(grant.sessionId) || grant.title || '',
    allowSteer: grant.allowSteer === true,
    approvalMode: grant.approvalMode === 'human' ? 'human' : 'delegated',
    maxPendingPerSource: Number.isInteger(grant.maxPendingPerSource) ? grant.maxPendingPerSource : defaultMaxPending,
    addedAt: grant.addedAt,
    live: live.has(grant.sessionId),
  })

  // ---- shared request helpers --------------------------------------------
  const parsePath = (req, prefix) => {
    const raw = req.url || '/'
    const pathname = raw.split('?')[0] || '/'
    const query = new URLSearchParams(raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : '')
    let rest = pathname
    if (rest === prefix) rest = ''
    else if (rest.startsWith(prefix + '/')) rest = rest.slice(prefix.length)
    return { rest, query, pathname }
  }

  const logConnection = (req, res, start, info) => {
    const finish = () => {
      try {
        store.recordConnection({
          sourceId: info.sourceId || null,
          sourceName: info.sourceName || '',
          tokenId: info.tokenId || null,
          transport: info.transport || transportOf(req),
          method: req.method || '',
          path: (req.url || '').split('?')[0] || '',
          status: res.statusCode,
          remote: remoteOf(req),
          forwarded: forwardedOf(req),
          latencyMs: Math.round(msSince(start)),
        })
      } catch { /* logging must never break the response */ }
    }
    if (res.writableEnded) finish()
    else res.once('finish', finish)
  }

  // ---- admin --------------------------------------------------------------
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  /** SSE view of one task: status changes, partial assistant text, final result. */
  const streamTask = async (req, res, source, taskId) => {
    const initial = tasks.get(taskId)
    if (initial === null || initial.sourceId !== source.id) {
      return fail(res, 404, 'task-not-found', 'no such task')
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write('retry: 1000\n\n')
    let closed = false
    req.on('close', () => { closed = true })
    res.on('close', () => { closed = true })
    const emit = (event, data) => {
      if (closed || res.writableEnded) return
      res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
    }
    try {
      let task = initial
      if (!isTerminalStatus(task.status)) {
        try { await monitor.ensure(task.sessionId, { baseline: true }) } catch { /* polling fallback */ }
        task = await settleTask(initial)
      }
      if (task === null) {
        emit('error', { code: 'task-not-found' })
        return res.end()
      }
      let view = taskView(task)
      emit('status', view)
      let lastStatus = view.status
      let lastText = view.partialResult || ''
      let lastApproval = JSON.stringify(view.approval || null)
      let lastPing = Date.now()
      let writeStoppedStream = false
      const deadline = Date.now() + 10 * 60_000
      while (!closed && !isTerminalStatus(view.status) && Date.now() < deadline) {
        if (taskWritesStopped()) { emit('error', taskWriteError()); writeStoppedStream = true; break }
        const changed = await taskChanges.wait(taskId, 1_000)
        if (closed) break
        if (taskWritesStopped()) { emit('error', taskWriteError()); writeStoppedStream = true; break }
        let fresh = tasks.get(taskId)
        if (fresh === null) {
          emit('error', { code: 'task-not-found' })
          break
        }
        if (!changed && Date.now() < deadline && !isTerminalStatus(fresh.status)) {
          fresh = (await settleTask(fresh)) ?? fresh
        }
        task = fresh
        view = taskView(task)
        const text = view.partialResult || ''
        if (text !== lastText) {
          emit('progress', {
            taskId,
            status: view.status,
            text,
            delta: text.startsWith(lastText) ? text.slice(lastText.length) : text,
            ...(view.approval === undefined ? {} : { approval: view.approval }),
          })
          lastText = text
        }
        const approvalKey = JSON.stringify(view.approval || null)
        if (approvalKey !== lastApproval) {
          emit('approval', view.approval || null)
          lastApproval = approvalKey
        }
        if (view.status !== lastStatus) {
          emit('status', view)
          lastStatus = view.status
        }
        if (!changed && Date.now() - lastPing >= 15_000) {
          res.write(': ping\n\n')
          lastPing = Date.now()
        }
      }
      if (writeStoppedStream) return res.end()
      if (!closed && !isTerminalStatus(view.status) && Date.now() >= deadline) {
        const settled = await settleTask(task, { fresh: true })
        if (taskWritesStopped()) { emit('error', taskWriteError()); return res.end() }
        if (settled !== null) {
          task = settled
          view = taskView(task)
          const text = view.partialResult || ''
          if (text !== lastText) {
            emit('progress', {
              taskId,
              status: view.status,
              text,
              delta: text.startsWith(lastText) ? text.slice(lastText.length) : text,
              ...(view.approval === undefined ? {} : { approval: view.approval }),
            })
          }
          const approvalKey = JSON.stringify(view.approval || null)
          if (approvalKey !== lastApproval) emit('approval', view.approval || null)
          if (view.status !== lastStatus) emit('status', view)
        }
      }
      if (isTerminalStatus(view.status)) emit('result', view)
      else emit('error', { code: 'stream-timeout', message: 'stream deadline reached' })
    } catch (error) {
      console.error('[session-gateway] task stream error:', error)
      emit('error', { code: 'internal-error', message: 'stream failed' })
    } finally {
      if (!res.writableEnded) res.end()
    }
  }

  const admin = async (req, res, peer) => {
    if (!enabled && req.method !== 'GET') {
      return fail(res, 503, 'gateway-disabled', 'the gateway is disabled in its configuration')
    }
    const { rest, query } = parsePath(req, ADMIN_PREFIX)
    const method = req.method || 'GET'
    const start = process.hrtime.bigint()
    const isMutation = method !== 'GET' && method !== 'HEAD'
    if (isMutation) {
      logConnection(req, res, start, { transport: 'http' })
    }
    const seg = rest.split('/').filter((part) => part !== '')

    try {
      if (method === 'GET' && (rest === '' || rest === '/' || (seg[0] === 'status' && seg.length === 1))) {
        return sendJson(res, 200, {
          ok: true,
          version,
          origin: (() => { try { return ctx.webServer.getOrigin() } catch { return '' } })(),
          dir: store.dir,
          mcpPath,
          enabled,
          peer: peer?.principal?.kind || 'owner',
          counts: {
            sources: store.listSources().length,
            grants: store.listSources().reduce((total, source) => total + source.grants.length, 0),
            defaultMaxPending,
          },
        })
      }

      if (method === 'GET' && seg[0] === 'skill' && seg.length === 1) {
        if (skill === null) return fail(res, 503, 'skill-unavailable', 'skill installer is not configured')
        return sendJson(res, 200, { ok: true, ...skill.status() })
      }

      if (method === 'POST' && seg[0] === 'skill' && seg.length === 2 && seg[1] === 'install') {
        if (skill === null) return fail(res, 503, 'skill-unavailable', 'skill installer is not configured')
        const installed = skill.install()
        store.audit?.('owner', 'skill.install', { version: installed.bundledVersion, path: installed.path })
        return sendJson(res, 200, { ok: true, ...installed })
      }

      if (method === 'GET' && seg[0] === 'sources' && seg.length === 1) {
        return sendJson(res, 200, { ok: true, items: store.listSources().map(annotateTokenFile) })
      }

      if (method === 'POST' && seg[0] === 'sources' && seg.length === 1) {
        const body = await readBody(req)
        const ttlHours = num(body.ttlHours)
        const created = store.createSource({
          name: body.name,
          origin: body.origin,
          scopes: body.scopes,
          ttlMs: ttlHours !== undefined && ttlHours > 0 ? ttlHours * 3600_000 : undefined,
        })
        let tokenFileInfo = null
        if (tokenFile !== null) {
          tokenFileInfo = tokenFile.write(created.source, created.raw)
          store.setTokenFile(created.source.id, tokenFileInfo)
        }
        return sendJson(res, 201, {
          ok: true,
          source: annotateTokenFile(store.listSources().find((entry) => entry.id === created.source.id) ?? created.source),
          credential: {
            token: created.raw,
            tokenId: created.token.id,
            scopes: created.token.scopes,
            expiresAt: created.token.expiresAt,
            tokenFile: tokenFileInfo,
          },
        })
      }

      if (seg[0] === 'sources' && seg.length >= 2) {
        const sourceId = decodeURIComponent(seg[1])
        if (method === 'PATCH' && seg.length === 2) {
          const body = await readBody(req)
          const updated = store.updateSource(sourceId, body)
          if (updated === null) return fail(res, 404, 'source-not-found', 'source not found')
          return sendJson(res, 200, { ok: true, source: updated })
        }
        if (method === 'DELETE' && seg.length === 2) {
          const existing = store.listSources().find((entry) => entry.id === sourceId)
          if (!store.deleteSource(sourceId)) return fail(res, 404, 'source-not-found', 'source not found')
          if (tokenFile !== null && existing !== undefined && existing.tokenFile !== null) tokenFile.remove(existing.tokenFile.fileName)
          return sendJson(res, 200, { ok: true, deleted: true })
        }
        if (method === 'POST' && seg.length === 3 && seg[2] === 'rotate') {
          const body = await readBody(req)
          const ttlHours = num(body.ttlHours)
          const rotated = store.rotateToken(sourceId, {
            scopes: body.scopes,
            ttlMs: ttlHours !== undefined && ttlHours > 0 ? ttlHours * 3600_000 : undefined,
          })
          if (rotated === null) return fail(res, 404, 'source-not-found', 'source not found')
          let tokenFileInfo = null
          if (tokenFile !== null) {
            const current = store.listSources().find((entry) => entry.id === sourceId)
            if (current !== undefined) {
              tokenFileInfo = tokenFile.write(current, rotated.raw)
              store.setTokenFile(sourceId, tokenFileInfo)
            }
          }
          return sendJson(res, 200, {
            ok: true,
            source: annotateTokenFile(store.listSources().find((entry) => entry.id === sourceId)),
            credential: {
              token: rotated.raw,
              tokenId: rotated.token.id,
              scopes: rotated.token.scopes,
              expiresAt: rotated.token.expiresAt,
              tokenFile: tokenFileInfo,
            },
          })
        }
        if (method === 'POST' && seg.length === 3 && seg[2] === 'revoke') {
          const source = store.listSources().find((entry) => entry.id === sourceId)
          if (source === undefined) return fail(res, 404, 'source-not-found', 'source not found')
          if (source.activeToken === null) {
            return sendJson(res, 200, { ok: true, revoked: false, source: annotateTokenFile(source) })
          }
          store.revokeToken(source.activeToken.id)
          if (tokenFile !== null && source.tokenFile !== null) {
            tokenFile.remove(source.tokenFile.fileName)
            store.clearTokenFile(sourceId)
          }
          return sendJson(res, 200, {
            ok: true,
            revoked: true,
            source: annotateTokenFile(store.listSources().find((entry) => entry.id === sourceId)),
          })
        }
      }

      if (seg[0] === 'sources' && seg.length >= 3 && seg[2] === 'sessions') {
        const sourceId = decodeURIComponent(seg[1])
        const sessionId = seg.length >= 4 ? decodeURIComponent(seg[3]) : undefined
        const source = store.listSources().find((entry) => entry.id === sourceId)
        if (source === undefined) return fail(res, 404, 'source-not-found', 'source not found')

        if (method === 'GET' && sessionId === undefined) {
          const grants = store.listGrants(sourceId)
          const titles = await titlesOf(grants.map((grant) => grant.sessionId))
          const live = liveIds()
          return sendJson(res, 200, { ok: true, sourceId, items: grants.map((grant) => grantView(grant, titles, live)) })
        }

        if (method === 'POST' && sessionId === undefined) {
          const body = await readBody(req)
          const clean = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
          if (clean === '') return fail(res, 400, 'invalid-session', 'sessionId is required')
          const listed = await listSessions()
          const found = listed.items.find((item) => item.id === clean)
          if (found !== undefined && found.origin === 'subagent') {
            return fail(res, 400, 'session-not-exposable', 'subagent sessions cannot be authorized')
          }
          const titles = await titlesOf([clean])
          const grant = store.addGrant(sourceId, { sessionId: clean, title: body.title || titles.get(clean) || '' })
          if (grant === null) return fail(res, 404, 'source-not-found', 'source not found')
          return sendJson(res, 201, { ok: true, grant })
        }

        if (sessionId !== undefined && method === 'PATCH') {
          const body = await readBody(req)
          const grant = store.updateGrant(sourceId, sessionId, body)
          if (grant === null) return fail(res, 404, 'grant-not-found', 'session grant not found')
          return sendJson(res, 200, { ok: true, grant })
        }

        if (sessionId !== undefined && method === 'DELETE') {
          if (!store.removeGrant(sourceId, sessionId)) return fail(res, 404, 'grant-not-found', 'session grant not found')
          return sendJson(res, 200, { ok: true, deleted: true })
        }
      }

      if (method === 'GET' && seg[0] === 'sessions' && seg.length === 1) {
        const q = (query.get('q') || '').trim().toLowerCase()
        const [listed, snapshot] = await Promise.all([listSessions(), workspaceSnapshot()])
        const titles = await titlesOf(listed.items.slice(0, 500).map((item) => item.id))
        const items = listed.items.map((item) => ({
          ...item,
          title: titles.get(item.id) || '',
        }))
        const matches = (item) => q === '' || item.title.toLowerCase().includes(q) || item.id.toLowerCase().includes(q)
        const visible = items.filter((item) => !snapshot.archived.has(item.id) && item.origin !== 'subagent' && matches(item))
        let groups = sessionGroups(items, snapshot)
        if (q !== '') {
          groups = groups
            .map((group) => ({ ...group, sessions: group.sessions.filter(matches) }))
            .filter((group) => group.sessions.length > 0)
        }
        return sendJson(res, 200, { ok: true, items: visible, groups, warning: listed.warning })
      }

      if (method === 'GET' && seg[0] === 'connections' && seg.length === 1) {
        const limit = num(query.get('limit')) ?? 100
        const sourceId = query.get('sourceId') || undefined
        return sendJson(res, 200, { ok: true, items: await store.recentConnections?.(limit, sourceId) ?? [] })
      }

      if (method === 'GET' && seg[0] === 'audit' && seg.length === 1) {
        const limit = num(query.get('limit')) ?? 100
        return sendJson(res, 200, { ok: true, items: await store.recentAudit?.(limit) ?? [] })
      }

      if (method === 'POST' && seg[0] === 'tasks' && seg.length === 3 && seg[2] === 'release-admission') {
        const taskId = decodeURIComponent(seg[1])
        const task = tasks.get(taskId)
        if (task === null) return fail(res, 404, 'task-not-found', 'no such task')
        if (task.admissionHold !== true && task.admissionActive !== true) return fail(res, 409, 'no-admission-hold', 'this task has no admission hold')
        const saved = tasks.updateChecked(taskId, { admissionHold: false, admissionActive: false })
        if (!saved.ok) return fail(res, 503, 'task-write-stopped', 'the task could not be updated')
        monitor.releaseIdle(task.sessionId)
        return sendJson(res, 200, { ok: true, task: taskView(saved.task) })
      }

      return fail(res, 404, 'not-found', 'no such admin endpoint')
    } catch (error) {
      if (error?.code === 'invalid-body' || error?.code === 'body-too-large') {
        return fail(res, 400, error.code, error.message)
      }
      if (error?.code === 'invalid-name' || error?.code === 'invalid-session') {
        return fail(res, 400, error.code, error.message)
      }
      console.error('[session-gateway] admin error:', error)
      return fail(res, 500, 'internal-error', 'admin request failed')
    }
  }

  // ---- v1 -----------------------------------------------------------------
  const v1 = async (req, res) => {
    const start = process.hrtime.bigint()
    const ip = remoteOf(req)
    if (ipBlocked(ip)) {
      logConnection(req, res, start, {})
      return fail(res, 429, 'too-many-failures', 'too many failed authentication attempts from this address')
    }
    if (!enabled) {
      logConnection(req, res, start, {})
      return fail(res, 503, 'gateway-disabled', 'the gateway is disabled in its configuration')
    }

    const raw = bearerOf(req)
    if (raw === '') {
      noteFailure(ip)
      logConnection(req, res, start, {})
      return fail(res, 401, 'token-required', 'provide a gateway token')
    }

    const verified = store.verify(raw)
    if (verified === null) {
      noteFailure(ip)
      logConnection(req, res, start, {})
      return fail(res, 401, 'invalid-token', 'the gateway token is invalid, revoked, or expired')
    }
    clearFailures(ip)

    const { source, token } = verified
    if (!allowed(token.id)) {
      logConnection(req, res, start, { sourceId: source.id, sourceName: source.name, tokenId: token.id })
      return fail(res, 429, 'rate-limited', 'too many requests for this token')
    }

    const info = { sourceId: source.id, sourceName: source.name, tokenId: token.id }
    logConnection(req, res, start, info)

    const { rest, query } = parsePath(req, V1_PREFIX)
    const method = req.method || 'GET'
    const seg = rest.split('/').filter((part) => part !== '')
    const needs = (scope) => {
      if (!store.hasScope(token, scope)) {
        fail(res, 403, 'scope-required', 'this token needs scope ' + scope)
        return false
      }
      return true
    }

    try {
      if (method === 'GET' && (rest === '' || rest === '/')) {
        return sendJson(res, 200, { ok: true, version, source: { id: source.id, name: source.name } })
      }

      if (method === 'GET' && seg[0] === 'health' && seg.length === 1) {
        const writeState = tasks.writeStatus?.() ?? { stopped: false, lastError: null }
        return sendJson(res, writeState.stopped ? 503 : 200, {
          ok: !writeState.stopped, version, taskWrites: writeState,
        })
      }

      if (method === 'GET' && seg[0] === 'me' && seg.length === 1) {
        if (!needs('sessions:read')) return
        const eventFeed = typeof service('sessionController')?.observeEvent === 'function'
        return sendJson(res, 200, {
          ok: true,
          source: { id: source.id, name: source.name, origin: source.origin },
          scopes: token.scopes.slice(),
          limits: { maxPendingPerSource: defaultMaxPending },
          features: {
            steer: true,
            approvals: approvalListenerActive,
            stream: true,
            approvalTimeoutMs,
            workspaceFollow: workspaceState !== null,
            eventFeed,
            taskMonitor: eventFeed ? 'event' : 'polling',
          },
        })
      }

      if (method === 'GET' && seg[0] === 'sessions' && seg.length === 1) {
        if (!needs('sessions:read')) return
        const grants = Array.isArray(source.grants) ? source.grants : []
        const titles = await titlesOf(grants.map((grant) => grant.sessionId))
        const live = liveIds()
        const items = grants.map((grant) => grantView(grant, titles, live))
        return sendJson(res, 200, { ok: true, items, total: items.length })
      }

      if (method === 'POST' && seg[0] === 'sessions' && seg.length === 3 && seg[2] === 'messages') {
        if (!needs('sessions:send')) return
        if (taskWritesStopped()) return sendJson(res, 503, taskWriteError())
        const targetId = decodeURIComponent(seg[1])
        const grant = store.getGrant(source.id, targetId)
        if (grant === null) {
          return fail(res, 404, 'session-not-authorized', 'this source is not authorized for that session')
        }
        const dispatchEpoch = gatewayEpoch
        const body = await readBody(req)
        if (stopping || dispatchEpoch !== gatewayEpoch) {
          return sendJson(res, 503, {
            ok: false, code: 'gateway-stopped', message: 'the gateway is stopping; this request was not dispatched',
          })
        }
        const text = typeof body.text === 'string' ? body.text : ''
        if (text.trim() === '') return fail(res, 400, 'invalid-text', 'text is required')
        const requested = body.deliver ?? 'auto'
        if (!['auto', 'queue', 'steer'].includes(requested)) {
          return fail(res, 400, 'invalid-delivery', 'deliver must be auto, queue or steer')
        }
        let parentTaskId = typeof body.parentTaskId === 'string' ? body.parentTaskId.trim() : ''
        const automatic = requested === 'auto' && !parentTaskId
        let deliver = requested === 'steer' || (requested === 'auto' && parentTaskId) ? 'steer' : 'queue'
        const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim() !== ''
          ? body.idempotencyKey.trim().slice(0, 200)
          : undefined
        const replay = () => {
          if (!idempotencyKey) return false
          const existing = tasks.findByKey(source.id, idempotencyKey)
          if (!existing) return false
          const conflict = (existing.deliver ?? 'queue') !== deliver
            || (deliver === 'steer' && existing.parentTaskId !== parentTaskId)
          if (existing.sessionId !== targetId || (!automatic && conflict)) {
            fail(res, 409, 'idempotency-key-conflict',
              'this idempotencyKey is already bound to a different session, delivery mode, or parent task')
          } else {
            sendJson(res, 200, { ok: true, task: taskView(existing), idempotent: true })
          }
          return true
        }
        if (replay()) return

        if (automatic && grant.allowSteer) {
          const candidates = () => tasks.active(targetId).filter(task => task.sourceId === source.id && task.deliver !== 'steer')
          const first = candidates()[0]
          if (first) {
            // Event hosts already track progress. Polling hosts need one current cut.
            await settleTask(first, { fresh: true })
            if (stopping || dispatchEpoch !== gatewayEpoch) return fail(res, 503, 'gateway-stopped', 'the gateway is stopping')
            if (replay()) return
            const running = candidates().filter(task => task.status === 'running')
            if (running.length > 1) return fail(res, 409, 'parent-ambiguous', 'specify a running parentTaskId or choose queue')
            if (running.length === 1) {
              deliver = 'steer'
              parentTaskId = running[0].taskId
            }
          }
        }
        let parent = null
        let parentTurn = null
        if (deliver === 'steer' && admissionView(tasks.all(targetId), targetId).uncertain.length > 0) {
          const uncertain = admissionView(tasks.all(targetId), targetId).uncertain
          return sendJson(res, 409, {
            ok: false, code: 'session-delivery-unconfirmed', message: 'a dispatch in this session is still unconfirmed',
            retryable: true, retryAfterMs: 5000, taskIds: uncertain.map((task) => task.taskId),
          })
        }
        if (deliver === 'steer') {
          if (grant.allowSteer !== true) {
            return fail(res, 403, 'steer-disabled', 'steer is not enabled for this session grant')
          }
          if (parentTaskId === '') {
            return fail(res, 400, 'parent-required', 'deliver=steer requires parentTaskId')
          }
          parent = tasks.get(parentTaskId)
          if (parent === null || parent.sourceId !== source.id || parent.sessionId !== targetId || parent.deliver === 'steer') {
            return fail(res, 409, 'parent-invalid', 'parentTaskId must be an active queue task in the same session and source')
          }
          if (parent.status !== 'running') {
            return fail(res, 409, 'parent-not-running', 'the parent task is not executing in an open turn')
          }
          const turn = await parentTurnOpen(parent)
          if (stopping || dispatchEpoch !== gatewayEpoch) {
            return sendJson(res, 503, {
              ok: false, code: 'gateway-stopped', message: 'the gateway is stopping; this request was not dispatched',
            })
          }
          if (!turn.ok) {
            return fail(res, 409, turn.code, 'the parent task no longer owns an open turn')
          }
          parentTurn = turn.turn
        }

        if (deliver === 'queue') {
          const all = tasks.all(targetId)
          const admission = canAdmitQueue(all, targetId, source.id)
          if (admission.code === 'session-delivery-unconfirmed') {
            return sendJson(res, 409, {
              ok: false, code: admission.code, message: 'a dispatch in this session is still unconfirmed',
              taskIds: admission.taskIds, retryable: true, retryAfterMs: 5000,
            })
          }
          if (admission.code === 'session-source-busy') {
            const foreign = tasks.get(admission.taskIds[0])
            const owner = store.listSources().find((entry) => entry.id === foreign?.sourceId)
            return sendJson(res, 409, {
              ok: false,
              code: 'session-source-busy',
              message: 'another source is using this session',
              owner: { name: owner?.name || '', origin: owner?.origin || '' },
              activeTasks: admissionView(all, targetId).active
                .filter((task) => task.deliver !== 'steer' || task.admissionActive === true).length,
              retryable: true,
              retryAfterMs: 5000,
            })
          }
          const ownActive = admission.activeCount
          const limit = Number.isInteger(grant.maxPendingPerSource) ? grant.maxPendingPerSource : defaultMaxPending
          if (ownActive >= limit) {
            return sendJson(res, 429, {
              ok: false,
              code: 'source-queue-full',
              message: 'too many pending tasks for this source',
              limit,
              activeTasks: ownActive,
              retryable: true,
            })
          }
        }

        const controller = service('sessionController')
        if (controller === undefined || typeof controller.prompt !== 'function') {
          return fail(res, 503, 'session-controller-unavailable', 'the session controller is not mounted')
        }

        if (replay()) return

        const taskId = 'tsk_' + crypto.randomBytes(8).toString('hex')
        const createdTask = tasks.createChecked({
          taskId,
          sourceId: source.id,
          sessionId: targetId,
          idempotencyKey,
          dispatchPhase: 'preparing',
          ...(deliver === 'steer' && parent !== null ? {
            deliver: 'steer',
            parentTaskId: parent.taskId,
            parentTurn,
            resultScope: 'parent-task',
            receiptState: 'pending',
          } : {}),
        })
        if (!createdTask.ok) {
          return fail(res, 503, 'task-persist-failed', 'the task could not be persisted; nothing was dispatched')
        }
        unDispatched.add(taskId)
        try {
          await monitor.ensure(targetId, { baseline: tasks.active(targetId).some((task) => task.taskId !== taskId) })
          monitor.track(tasks.get(taskId))
        } catch { /* tracking falls back to polling or the next sweep */ }
        if (stopping || dispatchEpoch !== gatewayEpoch) {
          return sendJson(res, 503, {
            ok: false,
            code: 'gateway-stopped',
            message: 'the gateway is stopping; this task was not dispatched',
            task: taskView(tasks.get(taskId)),
          })
        }
        if (deliver === 'steer' && parent !== null) {
          const rejectSteer = (code, message) => {
            tasks.update(taskId, { status: 'cancelled', error: code })
            monitor.releaseIdle(targetId)
            return sendJson(res, 409, { ok: false, code, message, task: taskView(tasks.get(taskId)) })
          }
          const parentNow = tasks.get(parent.taskId)
          if (parentNow === null || parentNow.sourceId !== source.id
            || parentNow.sessionId !== targetId || parentNow.deliver === 'steer') {
            return rejectSteer('parent-invalid', 'the parent task is no longer a queue task of this source and session')
          }
          if (parentNow.status !== 'running') {
            return rejectSteer('parent-not-running', 'the parent task is not executing in an open turn')
          }
          if (store.getGrant(source.id, targetId)?.allowSteer !== true) {
            return rejectSteer('steer-disabled', 'steer is no longer enabled for this session grant')
          }
          const still = await parentTurnOpen(parentNow)
          if (stopping || dispatchEpoch !== gatewayEpoch) {
            return sendJson(res, 503, {
              ok: false, code: 'gateway-stopped', message: 'the gateway is stopping; this task was not dispatched',
              task: taskView(tasks.get(taskId)),
            })
          }
          const parentAfter = tasks.get(parent.taskId)
          if (parentAfter === null || parentAfter.sourceId !== source.id
            || parentAfter.sessionId !== targetId || parentAfter.deliver === 'steer') {
            return rejectSteer('parent-invalid', 'the parent task is no longer a queue task of this source and session')
          }
          if (parentAfter.status !== 'running') {
            return rejectSteer('parent-not-running', 'the parent task is no longer executing in an open turn')
          }
          if (!Number.isInteger(parentAfter.turn) || parentAfter.turn !== parentTurn) {
            return rejectSteer('parent-turn-closed', 'the parent task no longer reports the same open turn')
          }
          if (store.getGrant(source.id, targetId)?.allowSteer !== true) {
            return rejectSteer('steer-disabled', 'steer is no longer enabled for this session grant')
          }
          if (!still.ok) return rejectSteer(still.code, 'the parent task no longer owns an open turn')
          if (!Number.isInteger(still.turn) || !Number.isInteger(parentTurn) || still.turn !== parentTurn) {
            return rejectSteer('parent-turn-closed', 'the parent turn changed before steer dispatch')
          }
        }
        const freshGrant = store.getGrant(source.id, targetId)
        if (freshGrant === null) {
          tasks.update(taskId, { status: 'cancelled', error: 'session-not-authorized' })
          monitor.releaseIdle(targetId)
          return fail(res, 404, 'session-not-authorized', 'this source is no longer authorized for that session')
        }
        if (deliver === 'steer' && freshGrant.allowSteer !== true) {
          tasks.update(taskId, { status: 'cancelled', error: 'steer-disabled' })
          monitor.releaseIdle(targetId)
          return fail(res, 403, 'steer-disabled', 'steer is no longer enabled for this session grant')
        }
        const others = tasks.all(targetId).filter((task) => task.taskId !== taskId)
        const rechecked = canAdmitQueue(others, targetId, source.id)
        const recheckCode = rechecked.code === 'session-delivery-unconfirmed' ? rechecked.code
          : (deliver === 'queue' ? rechecked.code : undefined)
        if (recheckCode !== undefined) {
          const conflictStatus = recheckCode === 'source-queue-full' ? 429 : 409
          tasks.update(taskId, { status: 'cancelled', error: recheckCode })
          monitor.releaseIdle(targetId)
          return sendJson(res, conflictStatus, {
            ok: false, code: recheckCode, message: 'the session changed while this input was being prepared',
            ...(recheckCode === 'session-delivery-unconfirmed'
              ? { taskIds: rechecked.taskIds, retryable: true, retryAfterMs: 5000 } : {}),
            task: taskView(tasks.get(taskId)),
          })
        }
        if (deliver === 'queue' && rechecked.activeCount >= (Number.isInteger(freshGrant.maxPendingPerSource) ? freshGrant.maxPendingPerSource : defaultMaxPending)) {
          tasks.update(taskId, { status: 'cancelled', error: 'source-queue-full' })
          monitor.releaseIdle(targetId)
          return sendJson(res, 429, {
            ok: false, code: 'source-queue-full', message: 'too many pending tasks for this source',
            retryable: true, task: taskView(tasks.get(taskId)),
          })
        }
        const marked = tasks.updateChecked(taskId, {
          deliveryPending: true, deliveryPendingAt: Date.now(), dispatchPhase: 'confirming',
        })
        if (!marked.ok) {
          tasks.update(taskId, { status: 'cancelled', error: 'task-persist-failed' })
          monitor.releaseIdle(targetId)
          return fail(res, 503, 'task-persist-failed', 'the delivery state could not be persisted; nothing was dispatched')
        }
        unDispatched.delete(taskId)
        try {
          await controller.prompt({
            requestId: taskId,
            sessionId: targetId,
            mode: deliver,
            content: [{ type: 'text', text }],
          }, new AbortController().signal)
        } catch (error) {
          const message = String(error?.message || error)
          const errorCode = typeof error?.code === 'string' ? error.code : ''
          const trimmed = message.trim()
          const fromCode = errorCode !== ''
          const archived = fromCode ? errorCode === 'session-archived'
            : /^(?:session[ -]?archived|session is archived)$/i.test(trimmed)
          const notActivatable = fromCode ? errorCode === 'session-not-activatable'
            : /^(?:session[ -]?not[ -]?activatable|session is not activatable)$/i.test(trimmed)
          const notFound = fromCode ? errorCode === 'session-not-found'
            : /^(?:session[ -]?not[ -]?found|session is not found)$/i.test(trimmed)
          const explicitlyRejected = fromCode ? errorCode === 'steer-rejected' : /^steer rejected$/i.test(trimmed)
          const status = archived ? 409 : notActivatable ? 409 : notFound ? 404 : 502
          const code = archived ? 'session-archived'
            : notActivatable ? 'session-not-activatable'
              : notFound ? 'session-not-found'
                : 'dispatch-failed'
          let current = tasks.get(taskId)
          const stillCurrent = () => !stopping && dispatchEpoch === gatewayEpoch
          const stoppedResponse = () => sendJson(res, 503, {
            ok: false, code: 'gateway-stopped', message: 'the gateway is stopping',
            task: taskView(tasks.get(taskId)),
          })
          if (!stillCurrent()) return stoppedResponse()
          if (current !== null && !isTerminalStatus(current.status)) {
            tasks.update(taskId, { dispatchError: code + ': ' + message.slice(0, 300), dispatchErrorCode: code })
          }
          const deliveryConfirmed = (task) => task !== null && (deliver === 'steer'
            ? task.status === 'completed' && task.receiptState === 'observed'
            : task.status === 'running' || task.status === 'completed'
              || (task.status === 'queued' && task.delivered === true))
          if (deliveryConfirmed(current)) {
            const saved = await updateTaskWithRetry(taskId, {
              delivered: true, acceptedAt: Date.now(), deliveryPending: false, dispatchError: null,
            }, stillCurrent)
            if (!saved.ok) {
              if (!stillCurrent()) return stoppedResponse()
              return sendJson(res, 503, {
                ok: false, code: 'task-persist-failed', message: 'the delivery state may not be saved; it may have been delivered, check the same taskId and do not resend',
                task: taskView(tasks.get(taskId)),
              })
            }
            return sendJson(res, 202, { ok: true, task: taskView(saved.task ?? tasks.get(taskId)) })
          }
          if (current !== null && isTerminalStatus(current.status)) {
            return sendJson(res, 502, { ok: false, code, message: message.slice(0, 300), task: taskView(current) })
          }
          // Events may be in the subscription buffer while prompt() has
          // already thrown. Give them a bounded confirmation window before
          // writing a failure over a task that actually started.
          if (current !== null) {
            const confirmUntil = Date.now() + 500
            while (Date.now() < confirmUntil) {
              await taskChanges.wait(taskId, Math.min(250, confirmUntil - Date.now()))
              if (!stillCurrent()) return stoppedResponse()
              current = tasks.get(taskId)
              if (current === null || deliveryConfirmed(current) || isTerminalStatus(current.status)) break
            }
            if (!stillCurrent()) return stoppedResponse()
            if (current !== null && !deliveryConfirmed(current) && !isTerminalStatus(current.status)) {
              try { current = (await monitor.confirmDelivery(current, 1_000, stillCurrent)) ?? current } catch { /* keep current */ }
              if (!stillCurrent()) return stoppedResponse()
            }
            if (current !== null) current = tasks.get(taskId) ?? current
            if (!stillCurrent()) return stoppedResponse()
            if (current !== null && isTerminalStatus(current.status)) monitor.releaseIdle(targetId)
          }
          if (!stillCurrent()) return stoppedResponse()
          if (deliveryConfirmed(current)) {
            const saved = await updateTaskWithRetry(taskId, {
              delivered: true, acceptedAt: Date.now(), deliveryPending: false, dispatchError: null,
            }, stillCurrent)
            if (!saved.ok) {
              if (!stillCurrent()) return stoppedResponse()
              return sendJson(res, 503, {
                ok: false, code: 'task-persist-failed', message: 'the delivery state may not be saved; it may have been delivered, check the same taskId and do not resend',
                task: taskView(tasks.get(taskId)),
              })
            }
            return sendJson(res, 202, { ok: true, task: taskView(saved.task ?? tasks.get(taskId)) })
          }
          if (current !== null && isTerminalStatus(current.status)) {
            return sendJson(res, 502, { ok: false, code, message: message.slice(0, 300), task: taskView(current) })
          }
          if (!stillCurrent()) return stoppedResponse()
          const explicitRejection = code === 'session-archived' || code === 'session-not-activatable'
            || code === 'session-not-found' || explicitlyRejected
          const failedPatch = explicitRejection
            ? {
                status: 'failed',
                error: code + ': ' + message.slice(0, 300),
                deliveryPending: false,
                ...(deliver === 'steer' ? { receiptState: 'unconfirmed' } : {}),
              }
            : {
                status: 'unknown',
                error: code + ': ' + message.slice(0, 300),
                deliveryPending: false,
                admissionHold: true,
                ...(deliver === 'steer' ? { receiptState: 'unconfirmed' } : {}),
              }
          const saved = await updateTaskWithRetry(taskId, failedPatch, stillCurrent)
          if (!saved.ok) {
            if (!stillCurrent()) return stoppedResponse()
            return sendJson(res, 503, {
              ok: false, code: 'task-persist-failed',
              message: 'the delivery state may not be saved; it may have been delivered, check the same taskId and do not resend',
              task: taskView(tasks.get(taskId)),
            })
          }
          monitor.releaseIdle(targetId)
          return sendJson(res, explicitRejection ? status : 502, {
            ok: false, code: explicitRejection ? code : 'delivery-unknown', message: message.slice(0, 300),
            task: taskView(tasks.get(taskId)),
          })
        }

        if (stopping || dispatchEpoch !== gatewayEpoch) {
          return sendJson(res, 503, {
            ok: false, code: 'gateway-stopped', message: 'the gateway is stopping',
            task: taskView(tasks.get(taskId)),
          })
        }
        const accepted = tasks.get(taskId)
        if (accepted !== null) {
          const patchFor = (current) => {
            if (current === null) return null
            const patch = { delivered: true, acceptedAt: Date.now(), deliveryPending: false, dispatchError: null }
            // Re-read every retry: a legal receipt may have completed the task
            // while a failed save was being retried. Only metadata may change then.
            if (deliver === 'steer' && current.status === 'queued' && current.receiptState !== 'observed') {
              patch.status = 'running'
              if (current.receiptState === undefined || current.receiptState === 'pending') patch.receiptState = 'pending'
            }
            return patch
          }
          const saved = await updateTaskWithRetry(taskId, patchFor,
            () => !stopping && dispatchEpoch === gatewayEpoch)
          if (!saved.ok) {
            if (stopping || dispatchEpoch !== gatewayEpoch) return sendJson(res, 503, {
              ok: false, code: 'gateway-stopped', message: 'the gateway is stopping',
              task: taskView(tasks.get(taskId)),
            })
            return sendJson(res, 503, {
              ok: false, code: 'task-persist-failed',
              message: 'the delivery state may not be saved; it may have been delivered, check the same taskId and do not resend',
              task: taskView(tasks.get(taskId)),
            })
          }
        }
        return sendJson(res, 202, { ok: true, task: taskView(tasks.get(taskId)) })
      }

      if (method === 'GET' && seg[0] === 'approvals' && seg.length === 1) {
        if (!needs('approvals:decide')) return
        const state = query.get('state') || ''
        const items = approvals.list(source.id, state)
        return sendJson(res, 200, { ok: true, items, total: items.length })
      }

      if (method === 'GET' && seg[0] === 'approvals' && seg.length === 2) {
        if (!needs('approvals:decide')) return
        const approval = approvals.get(source.id, decodeURIComponent(seg[1]))
        if (approval === null) return fail(res, 404, 'approval-not-found', 'no such approval for this source')
        return sendJson(res, 200, { ok: true, approval })
      }

      if (method === 'POST' && seg[0] === 'approvals' && seg.length === 3 && seg[2] === 'decide') {
        if (!needs('approvals:decide')) return
        if (taskWritesStopped()) return sendJson(res, 503, taskWriteError())
        const body = await readBody(req)
        const decision = body.decision === 'approve' ? 'approve' : body.decision === 'reject' ? 'reject' : ''
        if (decision === '') return fail(res, 400, 'invalid-decision', 'decision must be approve or reject')
        const result = approvals.decide(source.id, decodeURIComponent(seg[1]), decision, source.name)
        if (!result.ok) {
          if (result.code === 'approval-not-found') return fail(res, 404, 'approval-not-found', 'no such approval for this source')
          if (result.code === 'task-persist-failed') {
            return sendJson(res, 503, { ...taskWriteError(),
              message: 'the approval decision could not be persisted; it was handed back to the human approval chain' })
          }
          return sendJson(res, 409, {
            ok: false,
            code: 'approval-not-pending',
            message: 'the approval is no longer pending',
            state: result.state,
            approval: result.approval,
          })
        }
        return sendJson(res, 200, { ok: true, approval: result.approval })
      }

      if (method === 'GET' && seg[0] === 'tasks' && seg.length === 3 && seg[2] === 'stream') {
        if (!needs('tasks:read')) return
        return streamTask(req, res, source, decodeURIComponent(seg[1]))
      }

      if (method === 'GET' && seg[0] === 'tasks' && seg.length === 2) {
        if (!needs('tasks:read')) return
        const taskId = decodeURIComponent(seg[1])
        const found = tasks.get(taskId)
        if (found === null || found.sourceId !== source.id) {
          return fail(res, 404, 'task-not-found', 'no such task')
        }
        let task = await settleTask(found)
        const wait = query.get('wait') === 'true' || query.get('wait') === '1'
        if (wait && task !== null && !isTerminalStatus(task.status)) {
          const timeoutMs = Math.max(1000, Math.min(60000, num(query.get('timeoutMs')) ?? 30000))
          const deadline = Date.now() + timeoutMs
          try { await monitor.ensure(task.sessionId, { baseline: true }) } catch { /* polling fallback */ }
          while (task !== null && !isTerminalStatus(task.status) && Date.now() < deadline) {
            if (taskWritesStopped()) break
            const remaining = deadline - Date.now()
            if (remaining <= 0) break
            await taskChanges.wait(taskId, Math.min(remaining, 1000))
            task = tasks.get(taskId)
            if (taskWritesStopped()) break
          }
          if (task !== null && !isTerminalStatus(task.status) && Date.now() >= deadline && !taskWritesStopped()) {
            task = await settleTask(task, { fresh: true })
          }
        }
        return sendJson(res, 200, { ok: true, task: taskView(task) })
      }


      return fail(res, 404, 'not-found', 'no such endpoint')
    } catch (error) {
      console.error('[session-gateway] v1 error:', error)
      return fail(res, 500, 'internal-error', 'request failed')
    }
  }

  return {
    admin,
    v1,
    start,
    stop,
    scopes: SCOPES.slice(),
    defaultMaxPending,
    approvals,
    tasks,
  }
}
