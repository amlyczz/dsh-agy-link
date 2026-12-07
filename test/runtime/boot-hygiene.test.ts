import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { restoreTokenFromMacKeychain } from '../../src/host/boot-hygiene.ts'
import { GO_KEYRING_PREFIX, unwrapGoKeyringPayload } from '../../src/runtime/agy/keychain.ts'

test('restoreTokenFromMacKeychain returns null when no keychain file exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'boot-hygiene-test-'))
  try {
    const tokenFile = join(dir, '.gemini/antigravity-cli/antigravity-oauth-token')
    const res = restoreTokenFromMacKeychain(dir, tokenFile)
    assert.equal(res, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('restoreTokenFromMacKeychain unlocks non-interactively first and skips find-generic-password on unlock failure (issue #292)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'boot-hygiene-unlock-'))
  const origDesc = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
  try {
    const kcDir = join(dir, 'Library', 'Keychains')
    mkdirSync(kcDir, { recursive: true })
    const kcFile = join(kcDir, 'login.keychain-db')
    writeFileSync(kcFile, 'kc-bytes')
    const tokenFile = join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
    mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })

    // Locked with unknown passphrase: unlock-keychain -p '' fails -> never calls find-generic-password
    const failedCalls: string[] = []
    const resLocked = restoreTokenFromMacKeychain(dir, tokenFile, undefined, (_file, args) => {
      failedCalls.push(args.join(' '))
      if (args[0] === 'unlock-keychain') throw new Error('errSecAuthFailed')
      return ''
    })
    assert.equal(resLocked, null)
    assert.equal(failedCalls.length, 1)
    assert.match(failedCalls[0] ?? '', /^unlock-keychain -p {2}/)

    // Unlocked empty-passphrase keychain: unlock-keychain precedes find-generic-password and restores token
    const okCalls: string[] = []
    const payload = JSON.stringify({ token: { access_token: 'ya29.ok', refresh_token: '1//ok' } })
    const encoded = GO_KEYRING_PREFIX + Buffer.from(payload, 'utf8').toString('base64')
    const resOk = restoreTokenFromMacKeychain(dir, tokenFile, undefined, (_file, args) => {
      okCalls.push(args.join(' '))
      if (args[0] === 'find-generic-password') return encoded
      return ''
    })
    assert.equal(resOk, payload)
    assert.equal(okCalls.length, 2)
    assert.match(okCalls[0] ?? '', /^unlock-keychain -p {2}/)
    assert.match(okCalls[1] ?? '', /^find-generic-password/)
    assert.equal(readFileSync(tokenFile, 'utf8'), payload)
  } finally {
    if (origDesc) Object.defineProperty(process, 'platform', origDesc)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unwrapGoKeyringPayload decodes go-keyring-base64 and preserves plain JSON', () => {
  const plain = JSON.stringify({ refresh_token: '1//abc' })
  const b64 = 'go-keyring-base64:' + Buffer.from(plain, 'utf8').toString('base64')
  assert.equal(unwrapGoKeyringPayload(b64), plain)
  assert.equal(unwrapGoKeyringPayload(plain), plain)
})
