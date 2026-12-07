// Lightweight in-process change bus that wakes any turn parked in
// waitForPoolReset() the instant authMode, fallback order, selection policy,
// pool state, or Gemini API key pool state changes.

export class RoutingChangeBus {
  private version = 0
  private readonly listeners = new Set<() => void>()

  get currentVersion(): number {
    return this.version
  }

  notify(): void {
    this.version += 1
    for (const fn of [...this.listeners]) {
      try {
        fn()
      } catch {
        // listener errors must not break publisher paths
      }
    }
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
}
