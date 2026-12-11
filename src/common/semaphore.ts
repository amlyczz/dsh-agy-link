// Cross-session concurrency limiter (ADR-12). max() <= 0 means unlimited.

export class Semaphore {
  private active = 0
  private queue: Array<() => void> = []
  constructor(private readonly max: () => number) {}

  private makeReleaser(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.releaseOne()
    }
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new Error('aborted before semaphore acquisition')
    const limit = this.max()
    if (limit <= 0 || this.active < limit) {
      this.active++
      return this.makeReleaser()
    }
    return new Promise((resolve, reject) => {
      let entry: () => void
      const onAbort = () => {
        const idx = this.queue.indexOf(entry)
        if (idx >= 0) this.queue.splice(idx, 1)
        reject(new Error('aborted while waiting for semaphore slot'))
      }
      entry = () => {
        signal?.removeEventListener('abort', onAbort)
        this.active++
        resolve(this.makeReleaser())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.queue.push(entry)
    })
  }

  private releaseOne(): void {
    if (this.active > 0) this.active--
    const next = this.queue.shift()
    if (next) next()
  }
}
