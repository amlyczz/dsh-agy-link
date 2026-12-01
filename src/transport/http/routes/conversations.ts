// HTTP routes for `agy conversations <list|clean|compact>` storage management.
import {
  cleanAgyConversations,
  compactAgyConversations,
  listAgyConversations,
  type ConversationsRunnerDeps,
} from '../../../features/conversations/service.ts'
import type { HostServices } from '../../../host/services.ts'
import { methodOf, readBody, runRoute, sendJson, type RawRes, type RouteRegistrar } from '../respond.ts'

function runnerDeps(services: HostServices): ConversationsRunnerDeps {
  return {
    bin: () => services.bin(),
    cfg: () => services.getConfig(),
    resolveAccount: (accountId) => {
      if (accountId && accountId.trim() !== '') return services.pool.getAccount(accountId.trim())
      const activeId = services.pool.getActiveAccountId?.('google')
      return activeId ? services.pool.getAccount(activeId) : undefined
    },
  }
}

function queryParam(req: unknown, name: string): string {
  try {
    const u = new URL((req as { url?: string }).url ?? '/', 'http://localhost')
    return u.searchParams.get(name) ?? ''
  } catch {
    return ''
  }
}

function parseIds(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string')) return undefined
  return raw as string[]
}

function handleList(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (methodOf(req) !== 'GET') {
      sendJson(res as RawRes, 405, { error: 'GET only' })
      return
    }
    const rawLimit = queryParam(req, 'limit')
    const limit = rawLimit !== '' && /^\d+$/.test(rawLimit) ? Number(rawLimit) : 50
    const sort = queryParam(req, 'sort') === 'age' ? 'age' : 'size'
    const accountId = queryParam(req, 'accountId') || undefined
    const result = await listAgyConversations(runnerDeps(services), {
      limit,
      sort,
      ...(accountId ? { accountId } : {}),
    })
    sendJson(res as RawRes, result.ok ? 200 : 502, result)
  })
}

function handleClean(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') {
      sendJson(res as RawRes, 405, { error: 'POST only' })
      return
    }
    const body = await readBody(req)
    const ids = body.ids !== undefined ? parseIds(body.ids) : undefined
    if (body.ids !== undefined && ids === undefined) {
      sendJson(res as RawRes, 400, { ok: false, error: 'ids must be an array of conversation id strings' })
      return
    }
    const resClean = await cleanAgyConversations(runnerDeps(services), {
      dryRun: body.dryRun !== false,
      ...(typeof body.keepRecent === 'number' ? { keepRecent: body.keepRecent } : {}),
      ...(typeof body.minSize === 'string' ? { minSize: body.minSize } : {}),
      ...(typeof body.olderThan === 'string' ? { olderThan: body.olderThan } : {}),
      ...(ids ? { ids } : {}),
      ...(typeof body.accountId === 'string' && body.accountId.trim() !== '' ? { accountId: body.accountId.trim() } : {}),
    })
    sendJson(res as RawRes, resClean.ok ? 200 : 400, resClean)
  })
}

function handleCompact(services: HostServices, req: unknown, res: unknown): void {
  runRoute(res, async () => {
    if (methodOf(req) !== 'POST') {
      sendJson(res as RawRes, 405, { error: 'POST only' })
      return
    }
    const body = await readBody(req)
    const ids = body.ids !== undefined ? parseIds(body.ids) : undefined
    if (body.ids !== undefined && ids === undefined) {
      sendJson(res as RawRes, 400, { ok: false, error: 'ids must be an array of conversation id strings' })
      return
    }
    const resCompact = await compactAgyConversations(runnerDeps(services), {
      dryRun: body.dryRun === true,
      undo: body.undo === true,
      deleteBackups: body.deleteBackups === true,
      ...(ids ? { ids } : {}),
      ...(typeof body.accountId === 'string' && body.accountId.trim() !== '' ? { accountId: body.accountId.trim() } : {}),
    })
    sendJson(res as RawRes, resCompact.ok ? 200 : 400, resCompact)
  })
}

export function register(reg: RouteRegistrar, services: HostServices): void {
  reg({ kind: 'exact', path: '/plugins/agy-link/conversations/list', handler: (req, res) => handleList(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/conversations/clean', handler: (req, res) => handleClean(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/conversations/compact', handler: (req, res) => handleCompact(services, req, res) })
}
