import assert from 'node:assert/strict'
import test from 'node:test'
import { rmSync } from 'node:fs'
import {
  PrimaryIdentityTransientError,
  acquireCredentialSlot,
  resolvePrimaryCredential,
} from '../../src/host/credential-slot.ts'
import { memoryIo, primaryPool, tmp, tokenDoc } from '../helpers/credential-slot-harness.ts'

test('resolvePrimaryCredential throws a retryable transient error when the identity probe hits a network failure', async () => {
  const baseDir = tmp('agy-slot-transient-base-')
  const homeDir = tmp('agy-slot-transient-home-')
  try {
    const io = memoryIo(tokenDoc('PRIMARY'), {
      identify: async () => { throw new Error('fetch failed: getaddrinfo ENOTFOUND oauth2.googleapis.com') },
    })
    await assert.rejects(
      resolvePrimaryCredential(undefined, { baseDir, homeDir, io, log: () => {} }),
      (err: unknown) => err instanceof PrimaryIdentityTransientError && /over the network/.test(err.message),
    )
  } finally {
    for (const d of [baseDir, homeDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('resolvePrimaryCredential still returns null for a permanently unidentifiable credential', async () => {
  const baseDir = tmp('agy-slot-permanent-base-')
  const homeDir = tmp('agy-slot-permanent-home-')
  try {
    const io = memoryIo(tokenDoc('PRIMARY'), { identify: async () => undefined })
    const primary = await resolvePrimaryCredential(undefined, { baseDir, homeDir, io, log: () => {} })
    assert.equal(primary, null)
  } finally {
    for (const d of [baseDir, homeDir]) rmSync(d, { recursive: true, force: true })
  }
})

test('slot acquisition propagates the transient error without quarantining the account', async () => {
  const baseDir = tmp('agy-slot-acquire-base-')
  const homeDir = tmp('agy-slot-acquire-home-')
  const pool = primaryPool() as { getAccounts(): Array<{ authRequired?: string }> }
  try {
    const io = memoryIo(tokenDoc('PRIMARY'), {
      identify: async () => { throw new Error('socket hang up') },
    })
    const acc = pool.getAccounts()[0] as never
    await assert.rejects(
      acquireCredentialSlot(acc, pool as never, { baseDir, homeDir, io, log: () => {} }),
      (err: unknown) => err instanceof PrimaryIdentityTransientError,
    )
    assert.equal(pool.getAccounts()[0]?.authRequired, undefined, 'transient identity failure must not quarantine the account')
  } finally {
    for (const d of [baseDir, homeDir]) rmSync(d, { recursive: true, force: true })
  }
})
