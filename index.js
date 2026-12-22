/**
 * Host half: mounts the gateway routes on the DSH webServer.
 *
 * The gateway deliberately rides the existing webServer instead of opening its
 * own listener. Access control is the per-source token; the webServer's bind
 * address is the operator's choice.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore } from './lib/store.js'
import { createSkillInstaller } from './lib/skill.js'
import { createTokenFileWriter } from './lib/tokenfile.js'
import { createGateway, ADMIN_PREFIX, V1_PREFIX } from './lib/gateway.js'

export const name = 'dsh-session-gateway'
export const inject = ['webServer']

const VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return '0.1.0' }
})()

/**
 * Token files used to live next to SKILL.md. Move any leftovers into the
 * plugin workspace so credentials and runtime data share one private root.
 */
function migrateLegacyTokenFiles(fromDir, toDir) {
  let entries = []
  try { entries = fs.readdirSync(fromDir) } catch { return }
  for (const name of entries) {
    if (!name.endsWith('.env')) continue
    const source = path.join(fromDir, name)
    const target = path.join(toDir, name)
    try {
      fs.mkdirSync(toDir, { recursive: true, mode: 0o700 })
      if (fs.existsSync(target)) fs.rmSync(source, { force: true })
      else fs.renameSync(source, target)
    } catch (error) {
      console.error('[session-gateway] token file migration failed:', error)
    }
  }
}

export function apply(ctx, config = {}) {
  const dir = path.resolve(
    typeof config.dir === 'string' && config.dir.trim() !== ''
      ? config.dir
      : process.env.DSH_SESSION_GATEWAY_DIR || path.join(os.homedir(), '.dsh', 'session-gateway'),
  )
  const store = createStore({ dir, records: config.records })
  const packageDir = path.dirname(fileURLToPath(import.meta.url))
  const agentsHome = process.env.DSH_AGENTS_HOME || process.env.AGENTS_HOME || path.join(os.homedir(), '.agents')
  const skillDir = path.join(agentsHome, 'skills', 'dsh-session-gateway')
  const skill = createSkillInstaller({
    sourcePath: path.join(packageDir, 'skill', 'dsh-session-gateway', 'SKILL.md'),
    skillsRoot: path.dirname(skillDir),
    statePath: path.join(dir, 'skill-state.json'),
    version: VERSION,
  })
  const tokenDir = path.join(dir, 'tokens')
  migrateLegacyTokenFiles(skillDir, tokenDir)
  const tokenFile = createTokenFileWriter({ dir: tokenDir })
  const gateway = createGateway({
    ctx,
    store,
    config,
    version: VERSION,
    mcpPath: path.join(packageDir, 'mcp', 'gateway-mcp.mjs'),
    skill,
    tokenFile,
  })
  gateway.start()

  const writeEndpoint = () => {
    let origin = ''
    try { origin = ctx.webServer.getOrigin() } catch { /* not listening yet */ }
    try {
      store.writeEndpoint({
        origin,
        api: '/api/session-gateway',
        version: VERSION,
        pid: process.pid,
      })
    } catch (error) {
      console.error('[session-gateway] endpoint write failed:', error)
    }
  }
  writeEndpoint()
  const timer = setTimeout(writeEndpoint, 3000)
  timer.unref?.()
  ctx.effect(() => () => clearTimeout(timer))

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ADMIN_PREFIX,
    auth: 'required',
    handler: (req, res, peer) => gateway.admin(req, res, peer),
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: V1_PREFIX,
    auth: 'anonymous',
    handler: (req, res) => gateway.v1(req, res),
  }))

  ctx.effect(() => () => {
    try { gateway.stop() } catch { /* ignore */ }
    try { store.close() } catch { /* ignore */ }
  })

  console.log('[session-gateway] mounted; state dir:', dir)
}
