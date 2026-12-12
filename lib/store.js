/**
 * Persistence for the session gateway.
 *
 * state.json        sources (each with its own session grants) and tokens (atomic rewrite)
 * connections.jsonl one line per authenticated request
 * audit.jsonl       configuration and security decisions
 * endpoint.json     where the host currently serves the API
 *
 * Everything lives under ~/.dsh/session-gateway (override with
 * DSH_SESSION_GATEWAY_DIR). Directory 0700, files 0600. Tokens are stored as
 * domain-separated SHA-256 digests; the raw token is returned once.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'

export const SCOPES = ['sessions:read', 'sessions:send', 'tasks:read', 'approvals:decide']
export const DEFAULT_SCOPES = SCOPES.slice()
export const DEFAULT_MAX_PENDING = 3
export const MAX_MAX_PENDING = 20
export const TOKEN_DIGEST_PREFIX = 'dsh-session-gateway-token:'

const uid = (prefix) => prefix + crypto.randomBytes(6).toString('hex')

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dir, 0o700) } catch { /* best effort */ }
}

function writePrivate(file, text) {
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(3).toString('hex')
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  try { fs.chmodSync(tmp, 0o600) } catch { /* best effort */ }
  fs.renameSync(tmp, file)
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

/** Last `maxLines` lines; bounded read of at most 4 MiB from the tail. */
function readTailLines(file, maxLines) {
  let text = ''
  try {
    const stat = fs.statSync(file)
    const cap = 4 * 1024 * 1024
    const start = stat.size > cap ? stat.size - cap : 0
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(stat.size - start)
      fs.readSync(fd, buf, 0, buf.length, start)
      text = buf.toString('utf8')
      if (start > 0) text = text.slice(text.indexOf('\n') + 1)
    } finally { fs.closeSync(fd) }
  } catch { return [] }
  const lines = text.split('\n')
  const out = []
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const line = lines[i].trim()
    if (line === '') continue
    try { out.push(JSON.parse(line)) } catch { /* skip malformed */ }
  }
  return out.reverse()
}

export function tokenDigest(raw) {
  return crypto.createHash('sha256').update(TOKEN_DIGEST_PREFIX + raw).digest('hex')
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const ba = Buffer.from(a, 'hex')
  const bb = Buffer.from(b, 'hex')
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

const stringOf = (value, max) => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > max) return undefined
  return trimmed
}

const normalizeScopes = (value) => {
  const list = Array.isArray(value) ? value : DEFAULT_SCOPES
  const out = []
  for (const scope of list) if (SCOPES.includes(scope) && !out.includes(scope)) out.push(scope)
  return out.length > 0 ? out : ['sessions:read']
}

const normalizeMaxPending = (value) => {
  if (!Number.isInteger(value)) return DEFAULT_MAX_PENDING
  return Math.max(1, Math.min(MAX_MAX_PENDING, value))
}

const normalizeApprovalMode = (value) => (value === 'human' ? 'human' : 'delegated')

export function createStore(options = {}) {
  const dir = path.resolve(options.dir || process.env.DSH_SESSION_GATEWAY_DIR || path.join(os.homedir(), '.dsh', 'session-gateway'))
  ensureDir(dir)
  const statePath = path.join(dir, 'state.json')
  const connectionsPath = path.join(dir, 'connections.jsonl')
  const auditPath = path.join(dir, 'audit.jsonl')
  const endpointPath = path.join(dir, 'endpoint.json')

  const loaded = readJson(statePath, null)
  const state = {
    version: 1,
    sources: (Array.isArray(loaded?.sources) ? loaded.sources : []).map((source) => ({
      ...source,
      grants: Array.isArray(source?.grants) ? source.grants : [],
    })),
    tokens: Array.isArray(loaded?.tokens) ? loaded.tokens : [],
  }

  const counters = { bySource: new Map(), byToken: new Map() }
  const bump = (map, key) => {
    let row = map.get(key)
    if (row === undefined) {
      row = { requests: 0, failures: 0, lastSeenAt: 0, lastRemote: '' }
      map.set(key, row)
    }
    return row
  }
  const rebuildCounters = () => {
    counters.bySource.clear()
    counters.byToken.clear()
    for (const row of readTailLines(connectionsPath, 50000)) {
      if (row.sourceId) {
        const s = bump(counters.bySource, row.sourceId)
        s.requests += 1
        if (Number(row.status) >= 400) s.failures += 1
        if (Number(row.ts) >= s.lastSeenAt) { s.lastSeenAt = Number(row.ts); s.lastRemote = row.remote || '' }
      }
      if (row.tokenId) {
        const t = bump(counters.byToken, row.tokenId)
        t.requests += 1
        if (Number(row.status) >= 400) t.failures += 1
        if (Number(row.ts) >= t.lastSeenAt) { t.lastSeenAt = Number(row.ts); t.lastRemote = row.remote || '' }
      }
    }
  }
  rebuildCounters()

  let saveTimer = null
  let closed = false
  const saveSoon = () => {
    if (closed) return
    if (saveTimer !== null) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      if (closed) return
      try { writePrivate(statePath, JSON.stringify(state, null, 2) + '\n') } catch (error) {
        console.error('[session-gateway] state save failed:', error)
      }
    }, 2000)
    saveTimer.unref?.()
  }
  const saveNow = () => {
    if (closed) return
    writePrivate(statePath, JSON.stringify(state, null, 2) + '\n')
  }
  saveNow()

  const appendLine = (file, row) => {
    try { fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 }) } catch (error) {
      console.error('[session-gateway] append failed:', error)
    }
  }

  const sourceOf = (sourceId) => state.sources.find((s) => s.id === sourceId)
  const tokenOf = (tokenId) => state.tokens.find((t) => t.id === tokenId)
  const activeTokenOf = (sourceId) => state.tokens.find((t) => t.sourceId === sourceId && !t.revokedAt && (t.expiresAt === null || Date.now() < t.expiresAt))

  const statsOfSource = (sourceId) => {
    const row = counters.bySource.get(sourceId)
    return { requests: row?.requests || 0, failures: row?.failures || 0, lastSeenAt: row?.lastSeenAt || null, lastRemote: row?.lastRemote || '' }
  }
  const statsOfToken = (tokenId) => {
    const row = counters.byToken.get(tokenId)
    return { requests: row?.requests || 0, failures: row?.failures || 0, lastSeenAt: row?.lastSeenAt || null, lastRemote: row?.lastRemote || '' }
  }

  const publicToken = (t) => ({
    id: t.id,
    sourceId: t.sourceId,
    scopes: t.scopes.slice(),
    createdAt: t.createdAt,
    expiresAt: t.expiresAt,
    revokedAt: t.revokedAt,
    lastUsedAt: t.lastUsedAt,
    stats: statsOfToken(t.id),
  })

  const publicSource = (s) => {
    const active = activeTokenOf(s.id)
    const latest = state.tokens.filter((t) => t.sourceId === s.id).sort((a, b) => b.createdAt - a.createdAt)[0]
    return {
      id: s.id,
      name: s.name,
      origin: s.origin,
      createdAt: s.createdAt,
      lastSeenAt: s.lastSeenAt,
      stats: statsOfSource(s.id),
      activeToken: active ? publicToken(active) : null,
      latestToken: latest ? publicToken(latest) : null,
      tokenFile: s.tokenFile && typeof s.tokenFile.fileName === 'string' ? { ...s.tokenFile } : null,
      grants: (Array.isArray(s.grants) ? s.grants : []).map((grant) => ({ ...grant })),
    }
  }

  const issue = (sourceId, { scopes, ttlMs } = {}) => {
    for (const t of state.tokens) {
      if (t.sourceId === sourceId && !t.revokedAt) t.revokedAt = Date.now()
    }
    const raw = 'dsg_' + crypto.randomBytes(32).toString('base64url')
    const now = Date.now()
    const token = {
      id: uid('tok_'),
      sourceId,
      hash: tokenDigest(raw),
      scopes: normalizeScopes(scopes),
      createdAt: now,
      expiresAt: Number.isFinite(ttlMs) && ttlMs > 0 ? now + ttlMs : null,
      revokedAt: null,
      lastUsedAt: null,
    }
    state.tokens.push(token)
    return { token, raw }
  }

  const api = {
    dir,
    paths: { statePath, connectionsPath, auditPath, endpointPath },

    listSources() {
      return state.sources.map(publicSource)
    },

    createSource({ name, origin, scopes, ttlMs } = {}) {
      const cleanName = stringOf(name, 80)
      if (cleanName === undefined) {
        const error = new Error('source name must be 1-80 characters')
        error.code = 'invalid-name'
        throw error
      }
      const now = Date.now()
      const source = {
        id: uid('src_'),
        name: cleanName,
        origin: stringOf(origin, 200) || '',
        createdAt: now,
        lastSeenAt: null,
        grants: [],
      }
      state.sources.push(source)
      const issued = issue(source.id, { scopes, ttlMs })
      saveNow()
      appendLine(auditPath, { ts: now, actor: 'owner', action: 'source.create', detail: { sourceId: source.id, name: source.name } })
      return { source: publicSource(source), raw: issued.raw, token: publicToken(issued.token) }
    },

    updateSource(sourceId, patch = {}) {
      const source = sourceOf(sourceId)
      if (source === undefined) return null
      if (patch.name !== undefined) {
        const cleanName = stringOf(patch.name, 80)
        if (cleanName === undefined) {
          const error = new Error('source name must be 1-80 characters')
          error.code = 'invalid-name'
          throw error
        }
        source.name = cleanName
      }
      if (patch.origin !== undefined) source.origin = stringOf(patch.origin, 200) || ''
      saveNow()
      appendLine(auditPath, { ts: Date.now(), actor: 'owner', action: 'source.update', detail: { sourceId } })
      return publicSource(source)
    },

    deleteSource(sourceId) {
      const index = state.sources.findIndex((s) => s.id === sourceId)
      if (index === -1) return false
      for (const token of state.tokens) if (token.sourceId === sourceId && !token.revokedAt) token.revokedAt = Date.now()
      state.sources.splice(index, 1)
      saveNow()
      appendLine(auditPath, { ts: Date.now(), actor: 'owner', action: 'source.delete', detail: { sourceId } })
      return true
    },

    rotateToken(sourceId, options = {}) {
      const source = sourceOf(sourceId)
      if (source === undefined) return null
      const issued = issue(sourceId, options)
      saveNow()
      appendLine(auditPath, { ts: Date.now(), actor: 'owner', action: 'token.rotate', detail: { sourceId, tokenId: issued.token.id } })
      return { source: publicSource(source), raw: issued.raw, token: publicToken(issued.token) }
    },

    revokeToken(tokenId) {
      const token = tokenOf(tokenId)
      if (token === undefined) return false
      if (token.revokedAt === null) {
        token.revokedAt = Date.now()
        saveNow()
        appendLine(auditPath, { ts: Date.now(), actor: 'owner', action: 'token.revoke', detail: { tokenId, sourceId: token.sourceId } })
      }
      return true
    },

    setTokenFile(sourceId, meta) {
      const source = sourceOf(sourceId)
      if (source === undefined) return null
      source.tokenFile = {
        fileName: String(meta.fileName),
        createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : new Date().toISOString(),
      }
      saveNow()
      return publicSource(source)
    },

    clearTokenFile(sourceId) {
      const source = sourceOf(sourceId)
      if (source === undefined) return false
      if (source.tokenFile === undefined) return false
      delete source.tokenFile
      saveNow()
      return true
    },

    verify(raw) {
      if (typeof raw !== 'string' || raw.length < 20) return null
      const digest = tokenDigest(raw)
      const now = Date.now()
      for (const token of state.tokens) {
        if (token.revokedAt !== null) continue
        if (token.expiresAt !== null && now >= token.expiresAt) continue
        if (!safeEqualHex(token.hash, digest)) continue
        const source = sourceOf(token.sourceId)
        if (source === undefined) return null
        token.lastUsedAt = now
        source.lastSeenAt = now
        saveSoon()
        return { source, token }
      }
      return null
    },

    hasScope(token, scope) {
      return Array.isArray(token?.scopes) && token.scopes.includes(scope)
    },

    listGrants(sourceId) {
      const source = sourceOf(sourceId)
      return source === undefined ? [] : source.grants.map((grant) => ({ ...grant }))
    },

    getGrant(sourceId, sessionId) {
      const source = sourceOf(sourceId)
      if (source === undefined) return null
      const row = source.grants.find((grant) => grant.sessionId === sessionId)
      return row ? { ...row } : null
    },

    addGrant(sourceId, { sessionId, title } = {}) {
      const source = sourceOf(sourceId)
      if (source === undefined) return null
      const cleanId = stringOf(sessionId, 200)
      if (cleanId === undefined) {
        const error = new Error('sessionId is required')
        error.code = 'invalid-session'
        throw error
      }
      const existing = source.grants.find((grant) => grant.sessionId === cleanId)
      if (existing !== undefined) return { ...existing }
      const row = {
        sessionId: cleanId,
        title: stringOf(title, 200) || '',
        allowSteer: false,
        approvalMode: 'delegated',
        maxPendingPerSource: DEFAULT_MAX_PENDING,
        addedAt: new Date().toISOString(),
      }
      source.grants.push(row)
      saveNow()
      appendLine(auditPath, { ts: Date.now(), actor: 'owner', action: 'grant.add', detail: { sourceId, sessionId: cleanId } })
      return { ...row }
    },

    updateGrant(sourceId, sessionId, patch = {}) {
      const source = sourceOf(sourceId)
      if (source === undefined) return null
      const row = source.grants.find((grant) => grant.sessionId === sessionId)
      if (row === undefined) return null
      if (patch.title !== undefined) row.title = stringOf(patch.title, 200) || ''
      if (patch.allowSteer !== undefined) row.allowSteer = patch.allowSteer === true
      if (patch.approvalMode !== undefined) row.approvalMode = normalizeApprovalMode(patch.approvalMode)
      if (patch.maxPendingPerSource !== undefined) row.maxPendingPerSource = normalizeMaxPending(patch.maxPendingPerSource)
      saveNow()
      appendLine(auditPath, { ts: Date.now(), actor: 'owner', action: 'grant.update', detail: { sourceId, sessionId } })
      return { ...row }
    },

    removeGrant(sourceId, sessionId) {
      const source = sourceOf(sourceId)
      if (source === undefined) return false
      const index = source.grants.findIndex((grant) => grant.sessionId === sessionId)
      if (index === -1) return false
      source.grants.splice(index, 1)
      saveNow()
      appendLine(auditPath, { ts: Date.now(), actor: 'owner', action: 'grant.remove', detail: { sourceId, sessionId } })
      return true
    },

    recordConnection(entry) {
      const row = {
        ts: Date.now(),
        sourceId: entry.sourceId || null,
        sourceName: entry.sourceName || '',
        tokenId: entry.tokenId || null,
        transport: entry.transport === 'mcp' ? 'mcp' : 'http',
        method: entry.method || '',
        path: entry.path || '',
        status: Number(entry.status) || 0,
        remote: entry.remote || '',
        forwarded: entry.forwarded || '',
        latencyMs: Number(entry.latencyMs) || 0,
      }
      appendLine(connectionsPath, row)
      if (row.sourceId) {
        const s = bump(counters.bySource, row.sourceId)
        s.requests += 1
        if (row.status >= 400) s.failures += 1
        s.lastSeenAt = row.ts
        s.lastRemote = row.remote
      }
      if (row.tokenId) {
        const t = bump(counters.byToken, row.tokenId)
        t.requests += 1
        if (row.status >= 400) t.failures += 1
        t.lastSeenAt = row.ts
        t.lastRemote = row.remote
      }
      return row
    },

    recentConnections(limit = 100, sourceId) {
      const max = Math.max(1, Math.min(1000, Number(limit) || 100))
      const rows = readTailLines(connectionsPath, max * 4)
        .filter((row) => sourceId === undefined || row.sourceId === sourceId)
        .slice(-max)
      return rows.reverse()
    },

    audit(actor, action, detail) {
      appendLine(auditPath, { ts: Date.now(), actor: actor || 'owner', action, detail: detail || {} })
    },

    recentAudit(limit = 100) {
      const max = Math.max(1, Math.min(1000, Number(limit) || 100))
      return readTailLines(auditPath, max).reverse()
    },

    writeEndpoint(value) {
      writePrivate(endpointPath, JSON.stringify({ ...value, updatedAt: new Date().toISOString() }, null, 2) + '\n')
    },

    readState() {
      return JSON.parse(JSON.stringify(state))
    },

    close() {
      closed = true
      if (saveTimer !== null) { clearTimeout(saveTimer); saveTimer = null }
    },
  }

  return api
}
