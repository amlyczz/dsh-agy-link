// Platform-agnostic Gemini Desktop Driver contract and lazy driver registry.
// Platform implementations (macOS, Windows, Remote Worker) register here
// without coupling domain/provider code to OS-specific binaries or APIs.

import type {
  DriverCapabilities,
  GeminiAppAccount,
  GeminiAppDriverKind,
  HandoffJobSpec,
  HandoffProgressEvent,
} from '../../common/gemini-app-types.ts'

export interface DispatchTaskRequest {
  readonly spec: HandoffJobSpec
  readonly account: GeminiAppAccount
  readonly promptText: string
  readonly modelHint?: string
  readonly proxyEndpoint?: string
  readonly signal?: AbortSignal
}

export interface DispatchTaskReceipt {
  readonly jobId: string
  readonly threadTitle?: string
  readonly startedAt: number
}

export interface GeminiDesktopDriver {
  readonly kind: GeminiAppDriverKind
  /** Probe OS/app availability and supported capabilities without side effects. */
  probeCapabilities(signal?: AbortSignal): Promise<DriverCapabilities>
  /** Ensure the backing desktop app or remote worker is reachable. */
  ensureRunning(signal?: AbortSignal, account?: GeminiAppAccount): Promise<void>
  /** Identify the currently active account email/id if observable. */
  getCurrentAccount(signal?: AbortSignal): Promise<{ email?: string; accountId?: string } | null>
  /** Switch the active desktop account (no-op for dedicated remote workers). */
  switchAccount(account: GeminiAppAccount, signal?: AbortSignal): Promise<void>
  /** Submit a handoff job into the Gemini client (held under short dispatchLock). */
  dispatchTask(req: DispatchTaskRequest): Promise<DispatchTaskReceipt>
  /** Poll or inspect live status when file-watch fallback is needed. */
  pollStatus?(jobId: string, signal?: AbortSignal, account?: GeminiAppAccount): Promise<HandoffProgressEvent | null>
  /** Bring the desktop window / thread forward when user takeover is required. */
  focusForTakeover?(jobId: string, account?: GeminiAppAccount): Promise<boolean>
  /** Best-effort cancel of an in-flight task. */
  cancelTask?(jobId: string, account?: GeminiAppAccount): Promise<void>
}

export type GeminiDriverFactory = () => GeminiDesktopDriver

export class GeminiDriverRegistry {
  private readonly factories = new Map<GeminiAppDriverKind, GeminiDriverFactory>()
  private readonly instances = new Map<GeminiAppDriverKind, GeminiDesktopDriver>()

  register(kind: GeminiAppDriverKind, factory: GeminiDriverFactory): void {
    this.factories.set(kind, factory)
    this.instances.delete(kind)
  }

  has(kind: GeminiAppDriverKind): boolean {
    return this.factories.has(kind)
  }

  listKinds(): readonly GeminiAppDriverKind[] {
    return [...this.factories.keys()]
  }

  resolve(kind: GeminiAppDriverKind): GeminiDesktopDriver {
    const existing = this.instances.get(kind)
    if (existing) return existing
    const factory = this.factories.get(kind)
    if (!factory) {
      throw new Error(`no Gemini desktop driver registered for kind: ${kind}`)
    }
    const created = factory()
    this.instances.set(kind, created)
    return created
  }

  /** Pick the preferred local driver kind for a Node `process.platform` string. */
  static defaultDriverKindForPlatform(platform: NodeJS.Platform): GeminiAppDriverKind {
    if (platform === 'darwin') return 'local-macos'
    if (platform === 'win32') return 'local-windows'
    return 'remote-worker'
  }
}
