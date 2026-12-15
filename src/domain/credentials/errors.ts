// Error types for the credential-slot state machine. Kept in one module so the
// host facade re-exports the SAME class objects: callers rely on `instanceof`
// (adapter catches AbortedWaitError / WaitTimeoutError / SlotUnavailableError).

/** The caller's abort signal fired while queued on the mutex. */
export class AbortedWaitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AbortedWaitError'
  }
}

/** The bounded wait elapsed before the mutex became available. */
export class WaitTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WaitTimeoutError'
  }
}

export type SlotErrorTarget = 'primary' | 'account'

/** The slot cannot be handed over safely; the caller must abort the run. */
export class SlotUnavailableError extends Error {
  readonly target: SlotErrorTarget

  constructor(message: string, target: SlotErrorTarget = 'account') {
    super(message)
    this.name = 'SlotUnavailableError'
    this.target = target
  }
}
/** The primary account could not be verified because the identity probe hit a transient transport error. */
export class PrimaryIdentityTransientError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PrimaryIdentityTransientError'
  }
}
