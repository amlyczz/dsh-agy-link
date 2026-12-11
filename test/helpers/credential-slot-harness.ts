import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SlotIo } from "../../src/host/credential-slot.ts";
export function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function tokenDoc(refreshToken: string, accessToken = 'access-' + refreshToken, expiryMs = Date.now() + 3600_000): string {
  return JSON.stringify({
    token: {
      access_token: accessToken,
      token_type: 'Bearer',
      refresh_token: refreshToken,
      expiry: new Date(expiryMs).toISOString(),
    },
    auth_method: 'consumer',
  })
}

export function writeAccountToken(dir: string, raw: string): string {
  const file = join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
  writeFileSync(file, raw, 'utf8')
  return file
}

export function account(id: string, dir?: string, extra: Record<string, unknown> = {}): never {
  return {
    id,
    alias: id,
    dir,
    enabled: true,
    createdAt: 1,
    cooldowns: {},
    quotas: {},
    ...extra,
  } as never
}

export function fakePool(accounts: unknown[]): never {
  return { getAccounts: () => accounts } as never
}

/** In-memory credential slot standing in for Windows Credential Manager. */
export function memoryIo(initial?: string, overrides: Partial<SlotIo> = {}): SlotIo & { current: string | undefined } {
  const state = {
    current: initial,
    platform: 'win32' as NodeJS.Platform,
    readSlot: (): string | null => state.current ?? null,
    writeSlot: (raw: string): boolean => {
      state.current = raw
      return true
    },
    identify: async (): Promise<string | undefined> => 'primary@example.com',
    ...overrides,
  }
  return state as SlotIo & { current: string | undefined }
}

export function primaryPool(): never {
  return fakePool([account("acc_primary", undefined, { systemHome: true, email: "me@example.com" })]);
}

export function secondaryPool(): never {
  return primaryPool();
}
