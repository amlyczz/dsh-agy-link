// Native mid-turn steering over ACP.
//
// `agy acp` accepts a second `session/prompt` while one is running: the new text
// joins the running turn, the FIRST request answers `end_turn` right away, and
// the turn's real outcome arrives on the second one. Running tools are not
// interrupted (verified against agy 1.5.25). So a steered turn has several
// requests in flight, and only the newest may settle it.
import type { AttemptInput } from '../../provider/attempt-types.ts'

/** Inject text into the running turn. False = agy did not take it over. */
export type AcpSteer = (text: string) => Promise<boolean>

/** agy hands the turn over in the same instant; this only bounds a server that queues instead. */
export const STEER_HANDOVER_MS = 3_000

export interface SteerablePromptOptions {
  request: (prompt: ReadonlyArray<Record<string, unknown>>) => Promise<Record<string, unknown>>
  prompt: ReadonlyArray<Record<string, unknown>>
  onResult: (res: Record<string, unknown>) => void
  onError: (err: Error) => void
  /** The turn was taken over by a steered prompt. */
  onSteered?: () => void
  handoverMs?: number
}

/** Send the opening prompt and return the function that steers the turn it started. */
export function sendSteerablePrompt(opts: SteerablePromptOptions): AcpSteer {
  const open = new Set<number>()
  const handover = new Map<number, () => void>()
  let issued = 0
  let owner = 0
  let done = false

  const send = (prompt: ReadonlyArray<Record<string, unknown>>, onRefused?: () => void): number => {
    const id = ++issued
    const previous = owner
    owner = id
    open.add(id)
    const close = (): boolean => {
      open.delete(id)
      handover.get(id)?.()
      return !done && owner === id
    }
    opts.request(prompt).then(
      (res) => {
        if (!close()) return
        done = true
        opts.onResult(res)
      },
      (err) => {
        if (!close()) return
        // Refused while the turn it tried to join is still running: that turn goes on.
        if (open.has(previous)) {
          owner = previous
          onRefused?.()
          return
        }
        done = true
        opts.onError(err instanceof Error ? err : new Error(String(err)))
      },
    )
    return previous
  }

  send(opts.prompt)
  return (text) => {
    if (done) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      let answered = false
      const answer = (accepted: boolean) => {
        if (answered) return
        answered = true
        clearTimeout(timer)
        if (accepted) opts.onSteered?.()
        resolve(accepted)
      }
      const timer = setTimeout(() => answer(false), opts.handoverMs ?? STEER_HANDOVER_MS)
      timer.unref?.()
      const previous = send([{ type: 'text', text }], () => answer(false))
      handover.set(previous, () => answer(true))
    })
  }
}

/** The part of a run recording this module drives. */
interface SteerableRun {
  readonly isSettled: boolean
  readonly isAbortRequested: boolean
  steer: ((req: { text: string; messages: AttemptInput['messages']; activeModel: string }) => Promise<boolean>) | null
}

/** Expose the live turn's steer on its recording, limited to requests this run can serve. */
export function bindRunSteer(rec: SteerableRun, input: AttemptInput): (steer: AcpSteer | null) => void {
  return (steer) => {
    rec.steer = steer === null || input.isAux ? null : async (req) => {
      if (req.activeModel !== input.activeModel || rec.isSettled || rec.isAbortRequested) return false
      if (!(await steer(req.text))) return false
      // The run now also answers these messages, so its binding must cover them.
      input.messages = req.messages
      return true
    }
  }
}
