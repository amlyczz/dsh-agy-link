// Session binding store (spec ADR-4): DSH session id -> agy conversation.
// Atomic tmp+rename writes with dirty-key merge on reload keep concurrent
// host processes (web + headless) from clobbering each other — the
// pi-bridge-proven JSON layout, adapted to the DSH state directory.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeFileAtomicSync } from '../common/atomic-write.ts'

export interface SessionBinding {
  conversationId: string
  /** DSH message count at bind/update time (digest watermark). */
  lastMessageCount: number
  /**
   * Total characters of the message texts DSH handed us on the last turn.
   * DSH can compact without changing `lastMessageCount` (it prunes tool results
   * in place), so this is the second watermark compaction detection uses
   * (issue #286).
   */
  lastSurfaceChars?: number
  /**
   * Identity of the newest `<compacted-summary>` / `compact-checkpoint` message.
   * A small compaction can replace one summary and drop a couple of nodes —
   * under the 20% count threshold — but the artifact id/length still rotates
   * (issue #286).
   */
  lastCompactionKey?: string
  updatedAt: number
  model?: string
  /**
   * Attachment ids already forwarded to this agy conversation. Images ride
   * as staged files referenced from the prompt; without this watermark every
   * tool-hop continuation re-attached the whole history's screenshots.
   * Capped (see `SENT_IMAGE_IDS_MAX`) — order is oldest-first.
   */
  sentImageIds?: string[]
  /** Hashes acknowledged by this agy conversation on a successful turn. */
  sentSystemHash?: string
  sentSnapshotHashes?: Record<string, string>
  /** Earliest expiry of a referenced system/snapshot archive. */
  prefixFilesExpireAt?: number
  /**
   * The last turn on this conversation was cut mid-flight (Stop button, steer
   * preemption, idle watchdog). agy's server-side turn has no finalized reply,
   * so the next prompt carries an explicit "do not continue that unfinished
   * work" boundary — without it the model answers the interrupted question
   * instead of the newest user message.
   */
  interrupted?: boolean
  /** Last measured per-call context input tokens for this session. */
  lastInputTokens?: number
  /** Original working directory where this agy conversation was opened (preserves prompt cache on resume). */
  cwd?: string
}

/** Keep the binding file small; the oldest ids are dropped first. */
export const SENT_IMAGE_IDS_MAX = 64

export class SessionStore {
  private data: Record<string, SessionBinding> = {};
  /** Keys written by THIS process since the last persist. */
  private readonly dirty = new Set<string>();
  /** Keys deleted by THIS process since the last persist. */
  private readonly removed = new Set<string>();
  private lastMtimeMs = 0;

  constructor(private readonly file: string) {
    this.load();
  }

  private readParsed(target: string): Record<string, SessionBinding> | null {
    try {
      if (!existsSync(target)) return null
      const v = JSON.parse(readFileSync(target, 'utf8'))
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        return v as Record<string, SessionBinding>
      }
    } catch {
      // ignore corrupt/unreadable JSON
    }
    return null
  }

  private updateStatMtime(): void {
    try {
      this.lastMtimeMs = existsSync(this.file) ? statSync(this.file).mtimeMs : 0
    } catch {
      this.lastMtimeMs = 0
    }
  }

  private load(): void {
    const primary = this.readParsed(this.file)
    if (primary !== null) {
      this.data = primary
      this.updateStatMtime()
      return
    }
    const backup = this.readParsed(this.file + '.last-good')
    if (backup !== null) {
      this.data = backup
    }
    this.updateStatMtime()
  }

  /** Lazily merge bindings written by another host process when mtime advances. */
  private reloadIfChanged(): void {
    try {
      if (!existsSync(this.file)) return
      const mtime = statSync(this.file).mtimeMs
      if (mtime === this.lastMtimeMs) return
      const onDisk = this.readParsed(this.file)
      this.lastMtimeMs = mtime
      if (!onDisk) return
      for (const [k, diskVal] of Object.entries(onDisk)) {
        if (this.removed.has(k) || this.dirty.has(k)) continue
        const cur = this.data[k]
        if (!cur || (diskVal?.updatedAt ?? 0) >= (cur.updatedAt ?? 0)) {
          this.data[k] = diskVal
        }
      }
    } catch {
      // best effort
    }
  }

  get(key: string): SessionBinding | undefined {
    this.reloadIfChanged()
    return this.data[key]
  }

  set(key: string, b: SessionBinding): void {
    this.data[key] = b;
    this.dirty.add(key);
    this.removed.delete(key);
    this.persist();
  }

  delete(key: string): void {
    delete this.data[key];
    this.dirty.delete(key);
    this.removed.add(key);
    this.persist();
  }

  clear(): void {
    this.reloadIfChanged()
    for (const key of Object.keys(this.data)) this.removed.add(key);
    this.data = {};
    this.dirty.clear();
    this.persist();
  }

  all(): Readonly<Record<string, SessionBinding>> {
    this.reloadIfChanged()
    return this.data;
  }

  /**
   * Prune bindings older than `cutoffMs` and cap total entries at `maxEntries`
   * (keeping newest `updatedAt` first) so `sessions.json` never grows unboundedly.
   */
  pruneStaleBindings(
    cutoffMs = Date.now() - 30 * 86_400_000,
    maxEntries = 2_000,
  ): number {
    this.reloadIfChanged()
    let pruned = 0
    for (const [key, b] of Object.entries(this.data)) {
      if ((b?.updatedAt ?? 0) < cutoffMs) {
        delete this.data[key]
        this.dirty.delete(key)
        this.removed.add(key)
        pruned++
      }
    }
    const entries = Object.entries(this.data)
    if (entries.length > maxEntries) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      for (let i = maxEntries; i < entries.length; i++) {
        const key = entries[i]![0]
        delete this.data[key]
        this.dirty.delete(key)
        this.removed.add(key)
        pruned++
      }
    }
    if (pruned > 0) this.persist()
    return pruned
  }

  /**
   * Purge bindings associated with accounts that no longer exist in the pool.
   * Prevents deleted account ids from lingering in sessions.json.
   */
  cleanupStaleAccounts(validAccountIds: Set<string>): void {
    this.reloadIfChanged()
    let changed = false;
    for (const key of Object.keys(this.data)) {
      // Session ids may themselves contain ':' (composite keys produced by
      // other plugins). The account id is the LAST segment and always has the
      // pool shape `acc_<...>`; split on the last ':' and require that shape so
      // a colon-containing session key is never mistaken for an account id and
      // a LIVE binding is never wrongly purged.
      const colon = key.lastIndexOf(':');
      if (colon >= 0) {
        const accId = key.slice(colon + 1);
        if (/^acc_[A-Za-z0-9_]+$/.test(accId) && !validAccountIds.has(accId)) {
          delete this.data[key];
          this.dirty.delete(key);
          this.removed.add(key);
          changed = true;
        }
      }
    }
    if (changed) {
      this.persist();
    }
  }

  /**
   * Atomic write: tmp file + rename, MERGING with whatever another host
   * process wrote in the meantime (web + headless share this file). Only the
   * keys this process touched are overwritten and only the keys it deleted are
   * dropped, so a concurrent writer's bindings survive instead of being
   * clobbered — which used to cost a session its agy conversation (fresh
   * digest-only prompt, or a binding pointing at the wrong conversation).
   */
  private persist(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      let merged: Record<string, SessionBinding> = {};
      if (this.dirty.size > 0 || this.removed.size > 0) {
        try {
          if (existsSync(this.file)) {
            const onDisk = JSON.parse(readFileSync(this.file, 'utf8'))
            if (onDisk && typeof onDisk === 'object') merged = onDisk as Record<string, SessionBinding>
          }
        } catch {
          // unreadable/partial file: fall back to this process's view
        }
      }
      for (const key of this.removed) delete merged[key];
      for (const key of this.dirty) {
        const b = this.data[key]
        if (b !== undefined) {
          const existing = merged[key]
          if (!existing || (b.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
            merged[key] = b
          }
        }
      }
      // Unique temp name + rename: concurrent host processes never share a
      // temp file (see common/atomic-write.ts).
      const body = JSON.stringify(merged, null, 2)
      writeFileAtomicSync(this.file, body);
      try {
        writeFileAtomicSync(this.file + '.last-good', body);
      } catch {
        // best-effort recovery copy
      }
      this.updateStatMtime()
      // Adopt the merge so this process sees keys other hosts contributed.
      this.data = merged;
      this.dirty.clear();
      this.removed.clear();
    } catch (err) {
      try {
        console.error('[dsh-agy-link] sessions persist failed: ' + String(err))
      } catch {
        // ignore
      }
    }
  }
}
