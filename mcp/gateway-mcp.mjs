#!/usr/bin/env node
/**
 * Minimal MCP stdio bridge for the session gateway.
 *
 * The bridge speaks MCP on stdio and forwards each tool call to the gateway's
 * loopback HTTP API. It holds no state of its own; the token identifies one
 * source, and the gateway enforces that source's session grants.
 *
 * Env:
 *   DSH_GATEWAY_URL    base URL, e.g. http://127.0.0.1:49366/api/session-gateway
 *   DSH_GATEWAY_TOKEN  source token (required)
 *   DSH_SESSION_GATEWAY_DIR  fallback endpoint.json location
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const VERSION = '0.4.0'
const TOKEN = process.env.DSH_GATEWAY_TOKEN || ''

const normalizeBase = (url) => {
  const trimmed = String(url).replace(/\/+$/u, '')
  return trimmed.endsWith('/api/session-gateway') ? trimmed : trimmed + '/api/session-gateway'
}

const base = (() => {
  if (typeof process.env.DSH_GATEWAY_URL === 'string' && process.env.DSH_GATEWAY_URL.trim() !== '') {
    return normalizeBase(process.env.DSH_GATEWAY_URL.trim())
  }
  const dir = process.env.DSH_SESSION_GATEWAY_DIR || path.join(os.homedir(), '.dsh', 'session-gateway')
  try {
    const endpoint = JSON.parse(fs.readFileSync(path.join(dir, 'endpoint.json'), 'utf8'))
    if (typeof endpoint.origin === 'string' && typeof endpoint.api === 'string') {
      return endpoint.origin.replace(/\/+$/u, '') + endpoint.api
    }
  } catch { /* fall through */ }
  return 'http://127.0.0.1:3080/api/session-gateway'
})()

const TOOLS = [
  {
    name: 'gateway_me',
    description: 'Show the source and scopes behind this gateway token.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'gateway_sessions',
    description: 'List the DSH sessions this source is authorized for.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'gateway_send',
    description: 'Send input. Default auto steers into the running parent of this source and session when permitted, otherwise queues. Set queue for a new turn or steer with parentTaskId for a specific turn. Wait returns the task result or steer receipt.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        text: { type: 'string' },
        deliver: { type: 'string', enum: ['auto', 'queue', 'steer'], default: 'auto' },
        parentTaskId: { type: 'string' },
        idempotencyKey: { type: 'string' },
        wait: { type: 'boolean' },
        timeoutMs: { type: 'number' },
      },
      required: ['sessionId', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'gateway_approvals',
    description: 'List delegated approval requests for this source. Use state=pending for only open requests.',
    inputSchema: {
      type: 'object',
      properties: { state: { type: 'string', enum: ['pending', 'decided', 'expired', 'cancelled', 'superseded'] } },
      additionalProperties: false,
    },
  },
  {
    name: 'gateway_approval_decide',
    description: 'Approve or reject a pending delegated approval. Decisions are one-shot.',
    inputSchema: {
      type: 'object',
      properties: {
        approvalId: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'reject'] },
      },
      required: ['approvalId', 'decision'],
      additionalProperties: false,
    },
  },
  {
    name: 'gateway_task',
    description: 'Read a gateway task. Set wait=true to block until it settles or the timeout expires.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        wait: { type: 'boolean' },
        timeoutMs: { type: 'number' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
]

async function callGateway(method, suffix, body) {
  if (TOKEN === '') throw new Error('DSH_GATEWAY_TOKEN is not set')
  const response = await fetch(base + '/v1' + suffix, {
    method,
    headers: {
      authorization: 'Bearer ' + TOKEN,
      'content-type': 'application/json',
      'x-gateway-transport': 'mcp',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const json = await response.json().catch(() => ({}))
  if (!response.ok || json.ok === false) {
    const code = json.code || ('HTTP ' + response.status)
    const error = new Error(json.message ? code + ': ' + json.message : code)
    error.code = code
    if (json.task !== undefined) error.task = json.task
    if (json.taskIds !== undefined) error.taskIds = json.taskIds
    throw error
  }
  return json
}

const waitQuery = (args) => {
  if (args.wait !== true) return ''
  const timeout = Number.isFinite(args.timeoutMs) ? Math.max(1000, Math.min(60000, Number(args.timeoutMs))) : 30000
  return '?wait=true&timeoutMs=' + timeout
}

async function invoke(name, args) {
  if (name === 'gateway_me') return callGateway('GET', '/me')
  if (name === 'gateway_sessions') return callGateway('GET', '/sessions')
  if (name === 'gateway_send') {
    const sessionId = String(args.sessionId || '')
    if (sessionId === '') throw new Error('sessionId is required')
    const receipt = await callGateway('POST', '/sessions/' + encodeURIComponent(sessionId) + '/messages', {
      text: String(args.text || ''),
      deliver: args.deliver ?? 'auto',
      ...(typeof args.parentTaskId === 'string' ? { parentTaskId: args.parentTaskId } : {}),
      ...(typeof args.idempotencyKey === 'string' ? { idempotencyKey: args.idempotencyKey } : {}),
    })
    const taskId = receipt.task?.taskId
    if (args.wait === true && typeof taskId === 'string') {
      return callGateway('GET', '/tasks/' + encodeURIComponent(taskId) + waitQuery(args))
    }
    return receipt
  }
  if (name === 'gateway_approvals') {
    const state = typeof args.state === 'string' ? '?state=' + encodeURIComponent(args.state) : ''
    return callGateway('GET', '/approvals' + state)
  }
  if (name === 'gateway_approval_decide') {
    const approvalId = String(args.approvalId || '')
    if (approvalId === '') throw new Error('approvalId is required')
    const decision = args.decision === 'reject' ? 'reject' : 'approve'
    return callGateway('POST', '/approvals/' + encodeURIComponent(approvalId) + '/decide', { decision })
  }
  if (name === 'gateway_task') {
    const taskId = String(args.taskId || '')
    if (taskId === '') throw new Error('taskId is required')
    return callGateway('GET', '/tasks/' + encodeURIComponent(taskId) + waitQuery(args))
  }
  throw new Error('unknown tool: ' + name)
}

const send = (message) => {
  process.stdout.write(JSON.stringify(message) + '\n')
}

async function handle(message) {
  const id = message.id
  const method = message.method
  const params = message.params || {}
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-session-gateway', version: VERSION },
      },
    })
    return
  }
  if (method === 'notifications/initialized') return
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return }
  if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools: TOOLS } }); return }
  if (method === 'tools/call') {
    try {
      const result = await invoke(String(params.name || ''), params.arguments || {})
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: false },
      })
    } catch (error) {
      const structured = error?.task !== undefined || error?.taskIds !== undefined
      const text = structured ? JSON.stringify({ error: String(error?.message || error), code: error?.code,
        ...(error.task !== undefined ? { task: error.task } : {}),
        ...(error.taskIds !== undefined ? { taskIds: error.taskIds } : {}) }, null, 2)
        : String(error?.message || error)
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text }], isError: true },
      })
    }
    return
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + String(method) } })
  }
}

let buffer = ''
let pending = 0
let ended = false
const maybeExit = () => { if (ended && pending === 0) process.exit(0) }

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line === '') continue
    let message
    try { message = JSON.parse(line) } catch {
      process.stderr.write('[dsh-session-gateway] invalid JSON line\n')
      continue
    }
    pending += 1
    void handle(message).catch((error) => {
      process.stderr.write('[dsh-session-gateway] handler error: ' + String(error?.message || error) + '\n')
    }).finally(() => {
      pending -= 1
      maybeExit()
    })
  }
})
process.stdin.on('end', () => { ended = true; maybeExit() })
