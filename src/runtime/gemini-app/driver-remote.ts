// Remote / Apple Silicon VM Worker driver (HTTP + JSON with Bearer auth).
// Enables Linux hosts to orchestrate remote macOS/Windows Gemini.app nodes
// and allows multi-VM physical concurrency on Apple Silicon Macs.

import type {
  DriverCapabilities,
  GeminiAppAccount,
  HandoffProgressEvent,
} from '../../common/gemini-app-types.ts'
import type {
  ChatMediaPollRequest,
  ChatMediaPollSnapshot,
  DispatchTaskReceipt,
  DispatchTaskRequest,
  GeminiDesktopDriver,
} from './driver.ts'

export type FetchLike = (
  input: string,
  init?: {
    method?: string
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>

export interface RemoteGeminiWorkerDriverOptions {
  readonly defaultEndpoint?: string
  readonly authToken?: string
  readonly fetchImpl?: FetchLike
}

export class RemoteGeminiWorkerDriver implements GeminiDesktopDriver {
  readonly kind = 'remote-worker' as const
  private readonly defaultEndpoint: string | undefined
  private readonly authToken: string | undefined
  private readonly fetchImpl: FetchLike
  private activeEndpoint: string | undefined
  private readonly jobEndpoints = new Map<string, string>()

  constructor(opts: RemoteGeminiWorkerDriverOptions = {}) {
    this.defaultEndpoint = opts.defaultEndpoint?.replace(/\/+$/, '')
    this.activeEndpoint = this.defaultEndpoint
    this.authToken = opts.authToken
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {}),
    }
  }

  private requireEndpoint(account?: GeminiAppAccount, jobId?: string): string {
    const mapped = jobId ? this.jobEndpoints.get(jobId) : undefined
    const raw = (account?.workerEndpoint ?? mapped ?? this.activeEndpoint ?? this.defaultEndpoint ?? '').trim().replace(/\/+$/, '')
    if (!raw) {
      throw new Error('DRIVER_UNAVAILABLE: remote-worker account has no workerEndpoint configured')
    }
    return raw
  }

  async probeCapabilities(signal?: AbortSignal): Promise<DriverCapabilities> {
    const endpoint = this.activeEndpoint ?? this.defaultEndpoint
    if (!endpoint) {
      return {
        platform: 'remote',
        driverKind: 'remote-worker',
        taskMode: false,
        connectedFolders: false,
        backgroundDelivery: true,
        multiAccountMode: 'remote-worker',
        maxConcurrentTasks: 15,
        supportsDynamicProxy: false,
      }
    }
    const res = await this.fetchImpl(`${endpoint}/capabilities`, {
      method: 'GET',
      headers: this.headers(),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      throw new Error(`DRIVER_UNAVAILABLE: remote worker capabilities returned HTTP ${res.status}`)
    }
    const body = (await res.json()) as Partial<DriverCapabilities>
    return {
      platform: 'remote',
      driverKind: 'remote-worker',
      taskMode: body.taskMode !== false,
      connectedFolders: body.connectedFolders !== false,
      backgroundDelivery: true,
      multiAccountMode: 'remote-worker',
      maxConcurrentTasks: typeof body.maxConcurrentTasks === 'number' ? body.maxConcurrentTasks : 15,
      supportsDynamicProxy: body.supportsDynamicProxy === true,
      ...(typeof body.appVersion === 'string' ? { appVersion: body.appVersion } : {}),
    }
  }

  async ensureRunning(signal?: AbortSignal, account?: GeminiAppAccount): Promise<void> {
    const endpoint = this.requireEndpoint(account)
    const res = await this.fetchImpl(`${endpoint}/health`, {
      method: 'GET',
      headers: this.headers(),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) {
      throw new Error(`DRIVER_UNAVAILABLE: remote worker health check failed (${res.status})`)
    }
  }

  async getCurrentAccount(_signal?: AbortSignal): Promise<{ email?: string; accountId?: string } | null> {
    return null
  }

  async switchAccount(account: GeminiAppAccount, _signal?: AbortSignal): Promise<void> {
    this.activeEndpoint = this.requireEndpoint(account)
  }

  async dispatchTask(req: DispatchTaskRequest): Promise<DispatchTaskReceipt> {
    const endpoint = this.requireEndpoint(req.account)
    this.jobEndpoints.set(req.spec.jobId, endpoint)
    const res = await this.fetchImpl(`${endpoint}/dispatch`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        jobId: req.spec.jobId,
        workdir: req.spec.workdir,
        promptFile: req.spec.promptFile,
        progressFile: req.spec.progressFile,
        resultFile: req.spec.resultFile,
        promptText: req.promptText,
        ...(req.appMode ? { appMode: req.appMode } : {}),
        ...(req.chatTool ? { chatTool: req.chatTool } : {}),
        ...(req.downloadDir ? { downloadDir: req.downloadDir } : {}),
        ...(req.modelHint ? { modelHint: req.modelHint } : {}),
        ...(req.account.proxyUrl ? { proxyUrl: req.account.proxyUrl } : {}),
      }),
      ...(req.signal ? { signal: req.signal } : {}),
    })
    if (!res.ok) {
      this.jobEndpoints.delete(req.spec.jobId)
      const detail = await res.text()
      throw new Error(detail || `EXECUTION_FAILED: remote worker dispatch failed (${res.status})`)
    }
    const body = (await res.json()) as Partial<DispatchTaskReceipt>
    const returnedId = body.jobId ?? req.spec.jobId
    this.jobEndpoints.set(returnedId, endpoint)
    return {
      jobId: returnedId,
      ...(body.threadTitle ? { threadTitle: body.threadTitle } : {}),
      startedAt: typeof body.startedAt === 'number' ? body.startedAt : Date.now(),
    }
  }

  async pollStatus(
    jobId: string,
    signal?: AbortSignal,
    account?: GeminiAppAccount,
  ): Promise<HandoffProgressEvent | null> {
    const endpoint = this.requireEndpoint(account, jobId)
    const res = await this.fetchImpl(`${endpoint}/status/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers: this.headers(),
      ...(signal ? { signal } : {}),
    })
    if (!res.ok) return null
    const parsed = (await res.json()) as HandoffProgressEvent
    if (parsed.phase === 'completed' || parsed.phase === 'failed' || parsed.phase === 'cancelled') {
      this.jobEndpoints.delete(jobId)
    }
    return parsed
  }

  async focusForTakeover(jobId: string, account?: GeminiAppAccount): Promise<boolean> {
    const endpoint = this.requireEndpoint(account, jobId)
    const res = await this.fetchImpl(`${endpoint}/takeover/${encodeURIComponent(jobId)}`, {
      method: 'POST',
      headers: this.headers(),
    })
    return res.ok
  }

  async pollChatMediaTurn(req: ChatMediaPollRequest): Promise<ChatMediaPollSnapshot | null> {
    const endpoint = this.requireEndpoint(req.account)
    const res = await this.fetchImpl(`${endpoint}/chat-media/poll`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        chatTool: req.chatTool,
        prevRespCount: req.prevRespCount,
        ...(req.prevRespId ? { prevRespId: req.prevRespId } : {}),
        ...(req.autoConfirmResearch ? { autoConfirmResearch: true } : {}),
        ...(req.triggerDownload ? { triggerDownload: true } : {}),
      }),
      ...(req.signal ? { signal: req.signal } : {}),
    }).catch(() => null)
    if (!res || !res.ok) return null
    return (await res.json()) as ChatMediaPollSnapshot
  }

  async cancelTask(jobId: string, account?: GeminiAppAccount): Promise<void> {
    const endpoint = this.requireEndpoint(account, jobId)
    try {
      await this.fetchImpl(`${endpoint}/cancel/${encodeURIComponent(jobId)}`, {
        method: 'POST',
        headers: this.headers(),
      })
    } finally {
      this.jobEndpoints.delete(jobId)
    }
  }
}
