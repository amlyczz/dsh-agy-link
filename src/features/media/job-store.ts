// Durable, bounded JSON store for asynchronous media & research jobs
// (Veo video LROs, Lyria music interactions, Deep Research runs).
// Persisted atomically at `<stateDir>/media-jobs.json` with 0o600 permissions
// so long-running jobs survive DSH restarts.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../../common/atomic-write.ts'
import {
  isMediaBackendId,
  isMediaCapability,
  type MediaJobRecord,
  type MediaJobStatus,
} from '../../common/media-capability-types.ts'

const MAX_RETAINED_JOBS = 100

interface MediaJobsFile {
  readonly version: 1
  readonly jobs: readonly MediaJobRecord[]
}

const VALID_STATUSES: ReadonlySet<string> = new Set<MediaJobStatus>([
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
])

function normalizeJob(raw: unknown): MediaJobRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  const capability = typeof r.capability === 'string' ? r.capability : ''
  const status = typeof r.status === 'string' ? r.status : ''
  const backend = typeof r.backend === 'string' ? r.backend : ''
  const prompt = typeof r.prompt === 'string' ? r.prompt : ''
  if (!id || !isMediaCapability(capability) || !VALID_STATUSES.has(status) || !isMediaBackendId(backend)) {
    return null
  }
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : createdAt
  return {
    id,
    capability,
    status: status as MediaJobStatus,
    backend,
    prompt,
    createdAt,
    updatedAt,
    ...(typeof r.accountId === 'string' && r.accountId ? { accountId: r.accountId } : {}),
    ...(typeof r.remoteOperationName === 'string' && r.remoteOperationName ? { remoteOperationName: r.remoteOperationName } : {}),
    ...(typeof r.remoteInteractionId === 'string' && r.remoteInteractionId ? { remoteInteractionId: r.remoteInteractionId } : {}),
    ...(r.params && typeof r.params === 'object' && !Array.isArray(r.params)
      ? { params: r.params as MediaJobRecord['params'] }
      : {}),
    ...(typeof r.artifactPath === 'string' && r.artifactPath ? { artifactPath: r.artifactPath } : {}),
    ...(typeof r.audioPath === 'string' && r.audioPath ? { audioPath: r.audioPath } : {}),
    ...(typeof r.mime === 'string' && r.mime ? { mime: r.mime } : {}),
    ...(typeof r.bytes === 'number' && Number.isFinite(r.bytes) ? { bytes: r.bytes } : {}),
    ...(typeof r.width === 'number' && Number.isFinite(r.width) ? { width: r.width } : {}),
    ...(typeof r.height === 'number' && Number.isFinite(r.height) ? { height: r.height } : {}),
    ...(typeof r.durationSec === 'number' && Number.isFinite(r.durationSec) ? { durationSec: r.durationSec } : {}),
    ...(typeof r.reportText === 'string' ? { reportText: r.reportText } : {}),
    ...(typeof r.errorCode === 'string' && r.errorCode ? { errorCode: r.errorCode as MediaJobRecord['errorCode'] } : {}),
    ...(typeof r.error === 'string' && r.error ? { error: r.error } : {}),
    ...(typeof r.completedAt === 'number' && Number.isFinite(r.completedAt) ? { completedAt: r.completedAt } : {}),
  }
}

export class MediaJobStore {
  readonly filePath: string
  private readonly jobs = new Map<string, MediaJobRecord>()
  private readonly maxRetained: number

  constructor(baseDir: string, maxRetained = MAX_RETAINED_JOBS) {
    this.filePath = join(baseDir, 'media-jobs.json')
    this.maxRetained = Math.max(10, Math.floor(maxRetained))
    this.load()
  }

  private load(): void {
    if (!existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<MediaJobsFile>
      if (!parsed || !Array.isArray(parsed.jobs)) return
      for (const item of parsed.jobs) {
        const job = normalizeJob(item)
        if (job) this.jobs.set(job.id, job)
      }
    } catch (err) {
      void err
    }
  }

  private persist(): void {
    const ordered = this.list(this.maxRetained)
    const payload: MediaJobsFile = { version: 1, jobs: ordered }
    try {
      writeFileAtomicSync(this.filePath, JSON.stringify(payload, null, 2) + '\n', 0o600)
    } catch (err) {
      void err
    }
  }

  private evictIfNeeded(): void {
    if (this.jobs.size <= this.maxRetained) return
    const ordered = [...this.jobs.values()].sort((a, b) => a.updatedAt - b.updatedAt)
    // Prefer evicting terminal jobs first so in-flight jobs are preserved while
    // keeping total retained count strictly bounded by maxRetained.
    const terminal = ordered.filter((j) => j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled')
    const active = ordered.filter((j) => j.status === 'queued' || j.status === 'running')
    const pool = [...terminal, ...active]
    let toRemove = this.jobs.size - this.maxRetained
    for (const job of pool) {
      if (toRemove <= 0) break
      this.jobs.delete(job.id)
      toRemove -= 1
    }
  }

  get(id: string): MediaJobRecord | undefined {
    const found = this.jobs.get(id)
    return found ? { ...found } : undefined
  }

  list(limit = 30): readonly MediaJobRecord[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, limit))
      .map((j) => ({ ...j }))
  }

  upsert(job: MediaJobRecord): MediaJobRecord {
    const copy: MediaJobRecord = { ...job }
    this.jobs.set(copy.id, copy)
    this.evictIfNeeded()
    this.persist()
    return { ...copy }
  }

  patch(id: string, update: Partial<Omit<MediaJobRecord, 'id' | 'capability' | 'createdAt'>>): MediaJobRecord | undefined {
    const cur = this.jobs.get(id)
    if (!cur) return undefined
    const next: MediaJobRecord = {
      ...cur,
      ...update,
      id: cur.id,
      capability: cur.capability,
      createdAt: cur.createdAt,
      updatedAt: update.updatedAt ?? Date.now(),
    }
    this.jobs.set(id, next)
    this.persist()
    return { ...next }
  }

  delete(id: string): boolean {
    if (!this.jobs.delete(id)) return false
    this.persist()
    return true
  }
}
