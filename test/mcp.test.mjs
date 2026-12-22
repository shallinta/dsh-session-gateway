import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mcp', 'gateway-mcp.mjs')

const run = (lines, env = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [script], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, DSH_GATEWAY_TOKEN: '', ...env },
  })
  let stdout = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.on('error', reject)
  const timer = setTimeout(() => { child.kill(); reject(new Error('mcp bridge timed out')) }, 5000)
  child.on('close', () => { clearTimeout(timer); resolve(stdout) })
  child.stdin.write(lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
  child.stdin.end()
})

test('mcp bridge answers initialize and tools/list', async () => {
  const stdout = await run([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ])
  const messages = stdout.trim().split('\n').map((line) => JSON.parse(line))
  const init = messages.find((message) => message.id === 1)
  assert.equal(init.result.serverInfo.name, 'dsh-session-gateway')
  const tools = messages.find((message) => message.id === 2).result.tools.map((tool) => tool.name)
  assert.deepEqual(tools, ['gateway_me', 'gateway_sessions', 'gateway_send', 'gateway_approvals', 'gateway_approval_decide', 'gateway_task'])
})

test('mcp bridge reports a missing token as a tool error', async () => {
  const stdout = await run([
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gateway_me', arguments: {} } },
  ])
  const message = JSON.parse(stdout.trim().split('\n')[0])
  assert.equal(message.result.isError, true)
  assert.match(message.result.content[0].text, /DSH_GATEWAY_TOKEN/)
})

test('mcp bridge forwards a tool call to the gateway with the bearer token', async () => {
  const server = http.createServer((request, response) => {
    if (request.url === '/api/session-gateway/v1/me' && request.headers.authorization === 'Bearer test-token') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true, source: { id: 'src_test', name: 'MCP test' } }))
      return
    }
    response.writeHead(401, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: false, code: 'invalid-token', message: 'no' }))
  })
  const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
  try {
    const stdout = await run([
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'gateway_me', arguments: {} } },
    ], {
      DSH_GATEWAY_URL: 'http://127.0.0.1:' + port + '/api/session-gateway',
      DSH_GATEWAY_TOKEN: 'test-token',
    })
    const message = JSON.parse(stdout.trim().split('\n')[0])
    assert.equal(message.result.isError, false)
    assert.match(message.result.content[0].text, /MCP test/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('mcp bridge forwards approval list and decision calls', async () => {
  const server = http.createServer((request, response) => {
    const send = (body) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(body))
    }
    if (request.method === 'GET' && request.url === '/api/session-gateway/v1/approvals?state=pending') {
      send({ ok: true, items: [{ approvalId: 'apr_1', state: 'pending' }] })
      return
    }
    if (request.method === 'POST' && request.url === '/api/session-gateway/v1/approvals/apr_1/decide') {
      let body = ''
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        assert.match(body, /approve/)
        send({ ok: true, approval: { approvalId: 'apr_1', state: 'decided', outcome: 'allowed-once' } })
      })
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: false, code: 'not-found' }))
  })
  const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
  try {
    const stdout = await run([
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'gateway_approvals', arguments: { state: 'pending' } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'gateway_approval_decide', arguments: { approvalId: 'apr_1', decision: 'approve' } } },
    ], {
      DSH_GATEWAY_URL: 'http://127.0.0.1:' + port + '/api/session-gateway',
      DSH_GATEWAY_TOKEN: 'test-token',
    })
    const messages = stdout.trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(messages.find((message) => message.id === 5).result.isError, false)
    assert.match(messages.find((message) => message.id === 5).result.content[0].text, /apr_1/)
    assert.equal(messages.find((message) => message.id === 6).result.isError, false)
    assert.match(messages.find((message) => message.id === 6).result.content[0].text, /allowed-once/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('MCP sends auto by default and preserves explicit queue and steer', async () => {
  const received = []
  const server = http.createServer(async (request, response) => {
    let raw = ''
    for await (const part of request) raw += part
    received.push(JSON.parse(raw))
    response.writeHead(202, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ok: true, task: { taskId: 'child' } }))
  })
  const port = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
  try {
    for (const opts of [{}, { deliver: 'queue' }, { deliver: 'steer', parentTaskId: 'parent' }]) {
      const args = { sessionId: 'test', text: 'message', ...opts }
      const result = await run([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gateway_send', arguments: args } }], {
        DSH_GATEWAY_URL: 'http://127.0.0.1:' + port + '/api/session-gateway', DSH_GATEWAY_TOKEN: 'test-token',
      })
      assert.equal(JSON.parse(result).result.isError, false)
    }
    assert.deepEqual(received.map(r => r.deliver), ['auto', 'queue', 'steer'])
    assert.equal(received[2].parentTaskId, 'parent')
  } finally { await new Promise(resolve => server.close(resolve)) }
})
