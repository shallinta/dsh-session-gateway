/**
 * In-process task notifications. Wait and SSE readers subscribe here instead
 * of polling the session log; the monitor and dispatch paths notify through
 * the task board's onChange hook.
 */
export function createTaskChangeHub() {
  const waiters = new Map()

  const notify = (taskId) => {
    const set = waiters.get(taskId)
    if (set === undefined) return
    waiters.delete(taskId)
    for (const finish of [...set]) finish(true)
  }

  const wait = (taskId, timeoutMs) => new Promise((resolve) => {
    let done = false
    let timer = null
    const finish = (changed) => {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      const set = waiters.get(taskId)
      if (set !== undefined) {
        set.delete(finish)
        if (set.size === 0) waiters.delete(taskId)
      }
      resolve(changed)
    }
    let set = waiters.get(taskId)
    if (set === undefined) {
      set = new Set()
      waiters.set(taskId, set)
    }
    set.add(finish)
    const ms = Math.max(1, Number.isFinite(timeoutMs) ? timeoutMs : 1000)
    timer = setTimeout(() => finish(false), ms)
    timer.unref?.()
  })

  const notifyAll = () => {
    for (const [taskId, set] of [...waiters]) {
      waiters.delete(taskId)
      for (const finish of [...set]) finish(true)
    }
  }

  return { notify, notifyAll, wait }
}
