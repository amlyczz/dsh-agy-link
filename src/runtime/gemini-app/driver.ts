// Platform-agnostic Gemini Desktop Driver contract and lazy driver registry.
// Platform implementations (macOS, Windows, Remote Worker) register here
// without coupling domain/provider code to OS-specific binaries or APIs.

import type {
  DriverCapabilities,
  GeminiAppAccount,
  GeminiAppChatTool,
  GeminiAppDriverKind,
  GeminiAppMode,
  GeminiAppUsageLimits,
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
  /** Explicit Gemini App mode ('task' default for backward compatibility, 'chat' for media/research). */
  readonly appMode?: GeminiAppMode
  /** Optional Chat-mode creation/research tool chip to select before sending. */
  readonly chatTool?: GeminiAppChatTool
  /** Optional local attachment paths to supply when supported by the driver. */
  readonly attachments?: readonly string[]
  /** Optional isolated download directory prepared for this profile/run. */
  readonly downloadDir?: string
  /** When true, send `promptText` verbatim into Gemini App instead of wrapping with `.gemini-handoff` instructions. */
  readonly nativeMode?: boolean
  /** When true, continue the existing Gemini App conversation instead of clicking New chat. */
  readonly isFollowUp?: boolean
  /** Sidebar title of the thread to reuse on follow-up turns. */
  readonly threadTitle?: string
  /** First user turn fingerprint to disambiguate duplicate sidebar titles. */
  readonly firstUserHint?: string
}

export interface ChatMediaPollRequest {
  readonly account: GeminiAppAccount
  readonly chatTool: GeminiAppChatTool
  readonly prevRespCount: number
  readonly prevRespId?: string
  /** Auto-click "Start research" confirmation button when Deep Research presents a plan. */
  readonly autoConfirmResearch?: boolean
  /** Trigger the media download button once generation finishes. */
  readonly triggerDownload?: boolean
  readonly signal?: AbortSignal
}

export interface ChatMediaPollSnapshot {
  readonly phase: 'running' | 'completed' | 'quota_reached' | 'awaiting_takeover' | 'failed' | ''
  readonly isGenerating: boolean
  readonly hasDownloadButton?: boolean
  readonly downloadTriggered?: boolean
  readonly researchConfirmed?: boolean
  readonly responseText?: string
  readonly quotaMessage?: string
  readonly errorMessage?: string
}

export interface DispatchTaskReceipt {
  readonly jobId: string
  readonly threadTitle?: string
  readonly firstUserHint?: string
  readonly startedAt: number
  readonly reusedThread?: boolean
  readonly beforeUserCount?: number
  readonly beforeRespCount?: number
  readonly beforeRespId?: string
}

export interface NativeTurnPollRequest {
  readonly account: GeminiAppAccount
  readonly workdir?: string
  readonly prevRespCount: number
  readonly prevRespId?: string
  readonly expandThinking?: boolean
  readonly signal?: AbortSignal
}

export interface NativeTurnSnapshot {
  readonly phase: 'running' | 'completed' | 'awaiting_takeover' | ''
  readonly hasNewResponse: boolean
  readonly isGenerating: boolean
  readonly respId?: string
  readonly respCount?: number
  readonly userCount?: number
  readonly hasActionBar?: boolean
  readonly thinkingDone?: boolean
  readonly thinkingSummary?: string
  readonly thinkingSteps?: readonly string[]
  readonly responseText?: string
  readonly threadTitle?: string
  readonly autoAllowed?: boolean
  readonly message?: string
  readonly takeoverReason?: string
}

export interface GeminiDesktopDriver {
  readonly kind: GeminiAppDriverKind
  /** Probe OS/app availability and supported capabilities without side effects. */
  probeCapabilities(signal?: AbortSignal): Promise<DriverCapabilities>
  /** Optional per-account live capability probe (e.g., isolated multi-profile instances). */
  probeAccount?(account: GeminiAppAccount, signal?: AbortSignal): Promise<DriverCapabilities>
  /** Optional explicit launch + focus of an account instance for interactive sign-in. */
  launchAccount?(account: GeminiAppAccount, signal?: AbortSignal): Promise<DriverCapabilities>
  /** Ensure the backing desktop app or remote worker is reachable. */
  ensureRunning(signal?: AbortSignal, account?: GeminiAppAccount): Promise<void>
  /** Identify the currently active account email/id if observable. */
  getCurrentAccount(signal?: AbortSignal): Promise<{ email?: string; accountId?: string } | null>
  /** Switch the active desktop account (no-op for dedicated remote workers). */
  switchAccount(account: GeminiAppAccount, signal?: AbortSignal): Promise<void>
  /** Submit a handoff job into the Gemini client (held under short dispatchLock). */
  dispatchTask(req: DispatchTaskRequest): Promise<DispatchTaskReceipt>
  /** Poll or inspect live status when file-watch fallback is needed. */
  pollStatus?(jobId: string, signal?: AbortSignal, account?: GeminiAppAccount, workdir?: string): Promise<HandoffProgressEvent | null>
  /** Best-effort approval of a pending in-app permission card during a handoff (e.g. macOS folder access). */
  approvePendingPrompt?(signal?: AbortSignal): Promise<string | null>
  /** Read native thinking summary, step activities, response Markdown, and completion state from the desktop UI. */
  pollNativeTurn?(req: NativeTurnPollRequest): Promise<NativeTurnSnapshot | null>
  /** Poll Chat-mode media/research generation state, auto-confirm Deep Research, and optionally trigger download. */
  pollChatMediaTurn?(req: ChatMediaPollRequest): Promise<ChatMediaPollSnapshot | null>
  /** Prepare/return the isolated download directory used by this account when downloading Chat media. */
  prepareDownloadDir?(account: GeminiAppAccount, baseDownloadRoot: string): string | null
  /** Optional on-demand read-only scrape of official Usage limits settings page. */
  readUsageLimits?(account: GeminiAppAccount, signal?: AbortSignal): Promise<GeminiAppUsageLimits | null>
  /** Bring the desktop window / thread forward when user takeover is required. */
  focusForTakeover?(jobId: string, account?: GeminiAppAccount): Promise<boolean>
  /** Move a running Windows account profile onto the isolated background desktop. */
  moveToBackground?(account: GeminiAppAccount, signal?: AbortSignal): Promise<DriverCapabilities>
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
