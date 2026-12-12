import fs from 'node:fs'
import path from 'node:path'

/**
 * Writes one `export DSH_GATEWAY_TOKEN=...` file per source into the installed
 * skill directory. The file name is stable for the source, so rotating a token
 * rewrites the same file instead of scattering stale copies.
 */
const slug = (value) => {
  const base = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32)
  return base === '' ? 'source' : base
}

export function createTokenFileWriter({ dir }) {
  if (typeof dir !== 'string' || dir === '') throw new Error('token file writer requires a directory')
  const pathOf = (fileName) => path.join(dir, fileName)
  const fileNameFor = (source) => 'dsh-gateway-' + slug(source.name) + '-' + String(source.id).slice(-6) + '.env'

  const ensure = () => fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const write = (source, raw) => {
    ensure()
    const fileName = source.tokenFile && typeof source.tokenFile.fileName === 'string'
      ? source.tokenFile.fileName
      : fileNameFor(source)
    const target = pathOf(fileName)
    const tmp = target + '.tmp-' + process.pid + '-' + Date.now().toString(36)
    fs.writeFileSync(tmp, 'export DSH_GATEWAY_TOKEN=' + raw + '\n', { mode: 0o600 })
    fs.renameSync(tmp, target)
    return { fileName, path: target, createdAt: new Date().toISOString() }
  }

  const remove = (fileName) => {
    if (typeof fileName !== 'string' || fileName === '') return false
    try { fs.unlinkSync(pathOf(fileName)); return true } catch { return false }
  }

  const exists = (fileName) => {
    if (typeof fileName !== 'string' || fileName === '') return false
    try { return fs.statSync(pathOf(fileName)).isFile() } catch { return false }
  }

  return { dir, pathOf, fileNameFor, write, remove, exists }
}
