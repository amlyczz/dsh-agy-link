// Session binding store (spec ADR-4): DSH session id -> agy conversation.
// Atomic tmp+rename writes with dirty-key merge on reload keep concurrent
// host processes (web + headless) from clobbering each other — the
// pi-bridge-proven JSON layout, adapted to the DSH state directory.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { writeFileAtomicSync } from '../common/atomic-write.ts'
import { SENT_IMAGE_IDS_MAX } from '../common/media-types.ts'
import { baseSessionKey, type SessionBinding } from '../common/session-binding.ts'
export { SENT_IMAGE_IDS_MAX, type SessionBinding }
export { baseSessionKey }

/** True when `binding` beats `other` for the same conversation: newest write wins, ties broken by key order. */
function supersedes(
  key: string,
  binding: SessionBinding,
  otherKey: string,
  other: SessionBinding | undefined,
): boolean {
  const mine = binding.updatedAt ?? 0
  const theirs = other?.updatedAt ?? 0
  return mine > theirs || (mine === theirs && key < otherKey)
}

/** Binding keys bucketed by conversationId, each bucket in `Object.entries(map)` order. */
type ConversationIndex = Map<string, string[]>

/**
 * Collision detection only ever compares bindings that share a conversationId,
 * so bucket once instead of scanning the whole table per binding (O(B^2) on
 * `all()`/`persist()`/`get()`). Bucket order follows map insertion order so the
 * first conflicting owner — and therefore the warning text — stays identical.
 */
function buildConversationIndex(
  map: Readonly<Record<string, SessionBinding>>,
): ConversationIndex {
  const index: ConversationIndex = new Map()
  for (const [key, binding] of Object.entries(map)) {
    const conversationId = binding?.conversationId
    if (!conversationId) continue
    const bucket = index.get(conversationId)
    if (bucket === undefined) index.set(conversationId, [key])
    else bucket.push(key)
  }
  return index
}

/** Return another key that already owns `conversationId` under a different DSH base session. */
function findConflictingOwner(
  index: ConversationIndex,
  map: Readonly<Record<string, SessionBinding>>,
  key: string,
  conversationId: string | undefined,
): string | undefined {
  if (!conversationId) return undefined
  const bucket = index.get(conversationId)
  if (bucket === undefined) return undefined
  const base = baseSessionKey(key)
  const current = map[key]
  for (const other of bucket) {
    if (other === key) continue
    const binding = map[other]
    if (binding?.conversationId !== conversationId) continue
    if (baseSessionKey(other) === base) continue
    // A pre-existing on-disk loser must not block the key's current winner from
    // updating: when `key` already wins this collision, the loser is ignored.
    if (current !== undefined && supersedes(key, current, other, binding)) continue
    return other
  }
  return undefined
}

/** For pre-existing on-disk collisions, keep only the newest writer so two sessions never ping-pong. */
function isSupersededByCollision(
  index: ConversationIndex,
  map: Readonly<Record<string, SessionBinding>>,
  key: string,
  binding: SessionBinding,
): string | undefined {
  if (!binding.conversationId) return undefined
  const bucket = index.get(binding.conversationId)
  if (bucket === undefined) return undefined
  const base = baseSessionKey(key)
  for (const other of bucket) {
    if (other === key) continue
    const otherBinding = map[other]
    if (otherBinding?.conversationId !== binding.conversationId) continue
    if (baseSessionKey(other) === base) continue
    if (!supersedes(key, binding, other, otherBinding)) return other
  }
  return undefined
}

function warnCollision(message: string): void {
  if (typeof console?.warn === 'function') {
    console.warn('[dsh-agy-link] ' + message)
  }
}

export class SessionStore {
  private data: Record<string, SessionBinding> = {};
  /** Keys written by THIS process since the last persist. */
  private readonly dirty = new Set<string>();
  /** Keys deleted by THIS process since the last persist. */
  private readonly removed = new Set<string>();
  private lastMtimeMs = 0;
  /** Built on demand from `data`; every mutation of `data` drops it. */
  private conversationIndex: ConversationIndex | null = null;

  constructor(private readonly file: string) {
    this.load();
  }

  private invalidateConversationIndex(): void {
    this.conversationIndex = null;
  }

  private conversationIndexForData(): ConversationIndex {
    if (this.conversationIndex === null) {
      this.conversationIndex = buildConversationIndex(this.data)
    }
    return this.conversationIndex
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
      this.lastMtimeMs = statSync(this.file).mtimeMs
    } catch {
      this.lastMtimeMs = 0
    }
  }

  private load(): void {
    const primary = this.readParsed(this.file)
    if (primary !== null) {
      this.data = primary
      this.invalidateConversationIndex()
      this.updateStatMtime()
      return
    }
    const backup = this.readParsed(this.file + '.last-good')
    if (backup !== null) {
      this.data = backup
      this.invalidateConversationIndex()
    }
    this.updateStatMtime()
  }

  /** Lazily merge bindings written by another host process when mtime advances. */
  private reloadIfChanged(): void {
    try {
      const mtime = statSync(this.file).mtimeMs
      if (mtime === this.lastMtimeMs) return
      const onDisk = this.readParsed(this.file)
      this.lastMtimeMs = mtime
      if (!onDisk) return
      // Rebuild from the on-disk baseline (so deletions/replacements by another
      // host are visible immediately), then overlay this process's unpersisted
      // local edits and drop superseded collision losers.
      const next: Record<string, SessionBinding> = {}
      const onDiskIndex = buildConversationIndex(onDisk)
      for (const [k, diskVal] of Object.entries(onDisk)) {
        if (this.removed.has(k) || this.dirty.has(k)) continue
        const owner = isSupersededByCollision(onDiskIndex, onDisk, k, diskVal)
        if (owner !== undefined) {
          warnCollision(`ignoring superseded collided binding on reload: ${k} (${diskVal?.conversationId}); newer owner is ${owner}`)
          continue
        }
        next[k] = diskVal
      }
      for (const k of this.dirty) {
        const b = this.data[k]
        if (b !== undefined) next[k] = b
      }
      this.data = next
      this.invalidateConversationIndex()
    } catch {
      // best effort
    }
  }

  get(key: string): SessionBinding | undefined {
    this.reloadIfChanged()
    const binding = this.data[key]
    if (binding === undefined) return undefined
    const owner = isSupersededByCollision(this.conversationIndexForData(), this.data, key, binding)
    if (owner !== undefined) {
      warnCollision(`refusing collided binding for ${key} (${binding.conversationId}); newer owner is ${owner}`)
      return undefined
    }
    return binding
  }

  set(key: string, b: SessionBinding): void {
    this.reloadIfChanged()
    const conflict = findConflictingOwner(this.conversationIndexForData(), this.data, key, b.conversationId)
    if (conflict !== undefined) {
      warnCollision(`refusing to bind ${key} to ${b.conversationId}: already owned by ${conflict}`)
      return
    }
    this.data[key] = b;
    this.dirty.add(key);
    this.removed.delete(key);
    this.invalidateConversationIndex()
    this.persist();
  }

  delete(key: string): void {
    delete this.data[key];
    this.invalidateConversationIndex()
    this.dirty.delete(key);
    this.removed.add(key);
    this.persist();
  }

  clear(): void {
    this.reloadIfChanged()
    for (const key of Object.keys(this.data)) this.removed.add(key);
    this.data = {};
    this.invalidateConversationIndex()
    this.dirty.clear();
    this.persist();
  }

  all(): Readonly<Record<string, SessionBinding>> {
    this.reloadIfChanged()
    const visible: Record<string, SessionBinding> = {}
    const index = this.conversationIndexForData()
    for (const [key, binding] of Object.entries(this.data)) {
      const owner = isSupersededByCollision(index, this.data, key, binding)
      if (owner !== undefined) {
        warnCollision(`refusing collided binding for ${key} (${binding.conversationId}); newer owner is ${owner}`)
        continue
      }
      visible[key] = binding
    }
    return visible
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
    if (pruned > 0) {
      this.invalidateConversationIndex()
      this.persist()
    }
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
      this.invalidateConversationIndex()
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
      let index = buildConversationIndex(merged)
      for (const key of this.dirty) {
        const b = this.data[key]
        if (b !== undefined) {
          const conflict = findConflictingOwner(index, merged, key, b.conversationId)
          if (conflict !== undefined) {
            warnCollision(`refusing to persist ${key} -> ${b.conversationId}: already owned by ${conflict}`)
            continue
          }
          const existing = merged[key]
          if (!existing || (b.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
            const hadKey = Object.prototype.hasOwnProperty.call(merged, key)
            const previousConversationId = existing?.conversationId
            merged[key] = b
            // Keep the bucket index in step with the merge so later keys in
            // this batch see the same map a per-key full scan would have seen.
            if (!hadKey) {
              if (b.conversationId) {
                const bucket = index.get(b.conversationId)
                if (bucket === undefined) index.set(b.conversationId, [key])
                else bucket.push(key)
              }
            } else if (previousConversationId !== b.conversationId) {
              // A key that moved to another conversation keeps its map position;
              // rebuild to preserve the exact scan order. Rare path.
              index = buildConversationIndex(merged)
            }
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
      this.invalidateConversationIndex()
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
