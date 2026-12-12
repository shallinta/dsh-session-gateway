import fs from 'node:fs'
import path from 'node:path'

/**
 * Installs the bundled agent skill into the user-level DSH skills root.
 *
 * DSH discovers user skills at `$DSH_HOME/skills/<name>/SKILL.md`. The
 * installer copies the bundled file and records the installed version in the
 * gateway state directory, so the page can offer an update after the package
 * version changes.
 */
export function createSkillInstaller({ sourcePath, skillsRoot, statePath, version, name = 'dsh-session-gateway' }) {
  const targetDir = path.join(skillsRoot, name)
  const targetPath = path.join(targetDir, 'SKILL.md')

  const readState = () => {
    try { return JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch { return null }
  }

  const writeAtomic = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36)
    fs.writeFileSync(tmp, text, { mode: 0o600 })
    fs.renameSync(tmp, file)
  }

  const status = () => {
    const installed = fs.existsSync(targetPath)
    const state = readState()
    const installedVersion = installed && state !== null && typeof state.version === 'string' ? state.version : null
    return {
      name,
      installed,
      installedVersion,
      bundledVersion: version,
      updateAvailable: installed && installedVersion !== version,
      path: targetPath,
      installedAt: installed && state !== null && typeof state.installedAt === 'string' ? state.installedAt : null,
    }
  }

  const install = () => {
    const content = fs.readFileSync(sourcePath, 'utf8')
    writeAtomic(targetPath, content)
    writeAtomic(statePath, JSON.stringify({
      version,
      installedAt: new Date().toISOString(),
      path: targetPath,
    }, null, 2) + '\n')
    return status()
  }

  return { status, install, targetPath, sourcePath }
}
