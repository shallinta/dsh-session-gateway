// Optional, write-only from the gateway's perspective. Only the admin
// history views read these files. No task or authorization state lives here.
import { appendFile, open } from 'node:fs/promises'

export function createRecords() {
  let pending = Promise.resolve()
  return {
    append(file, row) {
      pending = pending.then(() => appendFile(file, JSON.stringify(row) + '\n', { mode: 0o600 }))
        .catch(error => console.error('[session-gateway] record append failed:', error.message))
    },

    async recent(file, limit, sourceId) {
      await pending
      const max = Math.max(1, Math.min(1000, Number(limit) || 100))
      const rows = []
      try {
        const handle = await open(file, 'r')
        try {
          const { size } = await handle.stat()
          const start = Math.max(0, size - 4 * 1024 * 1024)
          const data = Buffer.alloc(size - start)
          const { bytesRead } = await handle.read(data, 0, data.length, start)
          const lines = data.toString('utf8', 0, bytesRead).split('\n')
          for (let i = lines.length - 1; i >= (start ? 1 : 0) && rows.length < max; i--) {
            if (!lines[i]) continue
            try {
              const row = JSON.parse(lines[i])
              if (row && (sourceId === undefined || row.sourceId === sourceId)) rows.push(row)
            } catch { /* skip incomplete records */ }
          }
        } finally { await handle.close() }
      } catch { return [] }
      return rows
    },
  }
}
