// The plugin's HTTP surface: registers every /plugins/agy-link/* route with
// the host webServer and returns one disposer that tears them all down.
// Route bodies live in ./routes/*; this module only wires them up.
import type { HostServices } from '../../host/services.ts'
import { authorizePluginRequest, type HttpRequestLike } from '../../host/media-route.ts'
import { isAnthropicClient, writeAnthropicBlocked } from '../../host/mcp-anthropic-guard.ts'
import { methodOf, sendJson, type RawRes, type RouteRegistrar, type WebServerLike } from './respond.ts'
import { register as registerStatus } from './routes/status.ts'
import { register as registerSessionView } from './routes/session-view.ts'
import { register as registerPool } from './routes/pool.ts'
import { register as registerPoolExtras } from './routes/pool-extras.ts'
import { register as registerAuth } from './routes/auth.ts'
import { register as registerConfig } from './routes/config.ts'
import { register as registerTranslate } from './routes/translate.ts'
import { register as registerMedia } from './routes/media.ts'
import { register as registerEmbed } from './routes/embed.ts'
import { register as registerEcosystem } from './routes/ecosystem.ts'
import { register as registerLease } from './routes/lease.ts'
import { register as registerBtw } from './routes/btw.ts'
import { register as registerOrchestration } from './routes/orchestration.ts'
import { register as registerToolSeats } from './routes/tool-seats.ts'
import { register as registerConversations } from './routes/conversations.ts'
import { register as registerGeminiApp } from './routes/gemini-app.ts'

export type { WebServerLike, Route, RouteHandler, RouteRegistrar } from './respond.ts'

const ROUTER_AUTH_EXEMPT_EXACT = new Set([
  '/plugins/agy-link/open',
  '/plugins/agy-link/media',
  '/plugins/agy-link/embed',
  '/plugins/agy-link/mermaid.min.js',
])

function isRouterAuthExempt(path: string): boolean {
  return (
    ROUTER_AUTH_EXEMPT_EXACT.has(path) ||
    path.startsWith('/plugins/agy-link/lease') ||
    path.startsWith('/plugins/agy-link/assets')
  )
}

export function registerRoutes(webServer: WebServerLike, services: HostServices): () => void {
  const disposers: Array<() => void> = []
  const reg: RouteRegistrar = (route) => {
    const exempt = isRouterAuthExempt(route.path)
    const guarded = exempt
      ? route
      : {
          ...route,
          handler: (req: unknown, res: unknown) => {
            // MITNC-1.0 policy: application-layer middleware parity with
            // no-claude-middleware — Anthropic/Claude clients answer 451.
            if (isAnthropicClient((req as { headers?: Record<string, unknown> } | null)?.headers as never)) {
              writeAnthropicBlocked(res as RawRes)
              return
            }
            const m = methodOf(req)
            if (m !== 'OPTIONS') {
              const rejection = authorizePluginRequest(req as HttpRequestLike, services.connection?.())
              if (rejection !== undefined) {
                sendJson(res as RawRes, rejection, {
                  ok: false,
                  error: rejection === 401 ? 'authentication required' : 'cross-origin request denied',
                })
                return
              }
            }
            route.handler(req, res)
          },
        }
    const d = webServer.register(guarded) as unknown as () => void | undefined
    if (typeof d === 'function') disposers.push(d)
  }
  registerStatus(reg, services)
  registerSessionView(reg, services)
  registerPool(reg, services)
  registerPoolExtras(reg, services)
  registerAuth(reg, services)
  registerConfig(reg, services)
  registerTranslate(reg, services)
  registerMedia(reg, services)
  registerEmbed(reg, services)
  registerEcosystem(reg, services)
  const disposeBtwStreams = registerBtw(reg, services)
  registerOrchestration(reg, services)
  registerToolSeats(reg, services)
  registerConversations(reg, services)
  registerGeminiApp(reg, services)
  const disposeLease = registerLease(reg, services, webServer.port)
  return () => {
    disposeBtwStreams()
    disposeLease()
    for (const d of disposers) {
      try {
        d()
      } catch {
        // route already gone (server teardown) — nothing to do
      }
    }
  }
}
