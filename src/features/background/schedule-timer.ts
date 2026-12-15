// Chunked setTimeout for model-provided one-shot schedule delays: Node turns a
// delay above 2^31-1 ms into a ~1 ms wake, so long timers are re-armed in safe
// steps until their real wall-clock deadline.
export const MAX_TIMER_STEP_MS = 2_147_000_000

export function armChunkedTimer(
  dueAt: number,
  onTimer: (timer: NodeJS.Timeout) => void,
  onDue: () => void,
): void {
  const arm = (): void => {
    const remaining = Math.max(0, dueAt - Date.now())
    const timer = setTimeout(() => {
      if (Date.now() < dueAt) {
        arm()
        return
      }
      onDue()
    }, Math.min(remaining, MAX_TIMER_STEP_MS))
    timer.unref?.()
    onTimer(timer)
  }
  arm()
}
