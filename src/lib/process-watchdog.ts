import type { ChildProcess } from 'child_process'

const CHECK_INTERVAL_MS = 15_000

export class ProcessTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProcessTimeoutError'
  }
}

export interface ProcessWatchdog {
  /** Record progress: the idle limit counts from the last call. */
  touch(): void
  /** True once the watchdog has killed the child. */
  expired(): boolean
}

/**
 * Kill a child process that goes `idleLimitMs` without progress.
 *
 * Progress is a touch() call or a change in what `probe` returns (for example
 * the size and mtime of the file the child writes). With neither, the limit is
 * simply the longest the child may run.
 */
export function watchChildProcess(
  child: ChildProcess,
  idleLimitMs: number,
  probe?: () => string | undefined
): ProcessWatchdog {
  const intervalMs = Math.min(CHECK_INTERVAL_MS, idleLimitMs)
  let lastActivity = Date.now()
  let lastTick = lastActivity
  let lastProbe = probe?.()
  let expired = false

  const timer = setInterval(() => {
    const now = Date.now()
    // A tick this late means the whole process was suspended, not that the child stalled.
    if (now - lastTick > intervalMs * 4) lastActivity = now
    lastTick = now

    if (probe) {
      const current = probe()
      if (current !== lastProbe) {
        lastProbe = current
        lastActivity = now
      }
    }

    if (now - lastActivity >= idleLimitMs) {
      expired = true
      clearInterval(timer)
      child.kill('SIGKILL')
    }
  }, intervalMs)
  timer.unref()

  const stop = () => clearInterval(timer)
  child.once('close', stop)
  child.once('error', stop)

  return {
    touch: () => { lastActivity = Date.now() },
    expired: () => expired,
  }
}

export function formatTimeLimit(ms: number): string {
  const minutes = ms / 60_000
  return minutes >= 1 ? `${Math.round(minutes)} minute(s)` : `${Math.round(ms / 1000)} second(s)`
}
