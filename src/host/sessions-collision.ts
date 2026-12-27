import { baseSessionKey, type SessionBinding } from '../common/session-binding.ts'

export function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
}

export function supersedes(
  key: string,
  binding: SessionBinding,
  otherKey: string,
  other: SessionBinding | undefined,
): boolean {
  const mine = binding.updatedAt ?? 0
  const theirs = other?.updatedAt ?? 0
  return mine > theirs || (mine === theirs && key < otherKey)
}

export type ConversationIndex = Map<string, string[]>

export function buildConversationIndex(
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

export function findConflictingOwner(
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
    if (current !== undefined && supersedes(key, current, other, binding)) continue
    return other
  }
  return undefined
}

export function isSupersededByCollision(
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

export function warnCollision(message: string): void {
  if (typeof console?.warn === 'function') {
    console.warn('[dsh-agy-link] ' + message)
  }
}
