/**
 * Local operator helper: create a source and its first token directly in the
 * gateway state directory.
 *
 * The running host keeps its own copy of the state in memory, so a token
 * created here only becomes usable after the plugin is reloaded (or DSH is
 * restarted). Prefer the Settings page for normal use.
 *
 *   node scripts/issue-token.mjs --name "Local test" [--origin thread-1] [--dir ~/.dsh/session-gateway]
 */
import path from 'node:path'
import os from 'node:os'
import { createStore } from '../lib/store.js'

const argv = process.argv.slice(2)
const read = (flag, fallback) => {
  const index = argv.indexOf(flag)
  if (index === -1 || index === argv.length - 1) return fallback
  return argv[index + 1]
}

const dir = read('--dir', process.env.DSH_SESSION_GATEWAY_DIR || path.join(os.homedir(), '.dsh', 'session-gateway'))
const name = read('--name', 'Local test')
const origin = read('--origin', '')

const store = createStore({ dir })
const created = store.createSource({ name, origin })
store.close()

console.log(JSON.stringify({ dir, source: created.source, token: created.raw }, null, 2))
console.error('Reload the session-gateway plugin (or restart DSH) before using this token.')
