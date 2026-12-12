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
  assert.deepEqual(tools, ['gateway_me', 'gateway_sessions', 'gateway_send', 'gateway_task'])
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
