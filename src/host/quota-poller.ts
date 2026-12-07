// Dynamic background quota poller: restarts cleanly whenever `enabled` or
// `quotaPollIntervalMs` changes at runtime via config updates.
export interface QuotaPollerDeps {
  getConfig: () => { enabled: boolean; quotaPollIntervalMs: number }
  waitVersionProbe: () => Promise<unknown>
  getArgonSignature: () => string
  refreshAllQuotas: () => Promise<unknown>
  notifyPicker: () => void
}

export interface QuotaPollerHandle {
  sync(): void
  stop(): void
}

export function createQuotaPoller(deps: QuotaPollerDeps): QuotaPollerHandle {
  let bootTimer: ReturnType<typeof setTimeout> | null = null
  let intervalTimer: ReturnType<typeof setInterval> | null = null
  let activeEnabled = false
  let activeIntervalMs = 0
  let running = false

  const stop = (): void => {
    if (bootTimer !== null) {
      clearTimeout(bootTimer)
      bootTimer = null
    }
    if (intervalTimer !== null) {
      clearInterval(intervalTimer)
      intervalTimer = null
    }
    activeEnabled = false
    activeIntervalMs = 0
  }

  const run = (): void => {
    if (running || !activeEnabled || !deps.getConfig().enabled) return
    running = true
    void (async () => {
      await deps.waitVersionProbe().catch(() => undefined)
      if (!activeEnabled || !deps.getConfig().enabled) return
      const prevArgon = deps.getArgonSignature()
      await deps.refreshAllQuotas()
      if (activeEnabled && deps.getArgonSignature() !== prevArgon) deps.notifyPicker()
    })().catch(() => undefined).finally(() => { running = false })
  }

  const sync = (): void => {
    const cfg = deps.getConfig()
    const targetEnabled = cfg.enabled
    const rawMs = Number.isFinite(cfg.quotaPollIntervalMs) ? cfg.quotaPollIntervalMs : 3_600_000
    const targetIntervalMs = Math.max(60_000, rawMs)
    if (targetEnabled === activeEnabled && targetIntervalMs === activeIntervalMs) return
    const wasEnabled = activeEnabled
    stop()
    if (!targetEnabled) return
    activeEnabled = true
    activeIntervalMs = targetIntervalMs
    if (!wasEnabled) {
      bootTimer = setTimeout(() => {
        bootTimer = null
        run()
      }, 5_000)
      bootTimer.unref?.()
    }
    intervalTimer = setInterval(run, targetIntervalMs)
    intervalTimer.unref?.()
  }

  return { sync, stop }
}
