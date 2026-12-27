/** A burst owns one retry timer; keep dirty state for manual flush after exhaustion. */
export class PersistRetry {
  private attempts = 0
  private timer: ReturnType<typeof setTimeout> | undefined

  reset(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.attempts = 0
  }

  schedule(flush: () => Promise<void>): void {
    if (this.timer || this.attempts >= 4) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void flush()
    }, 100 * 2 ** this.attempts++)
    this.timer.unref?.()
  }
}
