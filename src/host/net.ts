// Proxy-aware & account-isolated fetch for Google endpoints.
//
// Node's built-in fetch ignores HTTP_PROXY/HTTPS_PROXY env vars, which
// silently broke every quota/OAuth call behind a proxy ("fetch failed"
// while curl worked). We use undici's OWN fetch with EnvHttpProxyAgent:
// mixing an external undici dispatcher into Node's built-in fetch throws
// UND_ERR_INVALID_ARG (bundled-undici version skew), so the dispatcher and
// the fetch must come from the same undici copy.
//
// Anti-correlation invariant: dispatchers are keyed by `accountScope@@proxy`
// so two Google accounts sharing one proxy never multiplex Bearer tokens over
// the same upstream TCP socket / TLS session.
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type {
  EnvHttpProxyAgent as EnvHttpProxyAgentType,
  ProxyAgent as ProxyAgentType,
  fetch as UndiciFetchType,
} from 'undici'
import { detectSystemProxy } from './wincred.ts'

interface UndiciRuntime {
  EnvHttpProxyAgent: typeof EnvHttpProxyAgentType
  ProxyAgent: typeof ProxyAgentType
  fetch: typeof UndiciFetchType
}

let undiciRuntime: UndiciRuntime | null = null
let defaultEnvAgent: EnvHttpProxyAgentType | null = null
const perProxyAgents = new Map<string, ProxyAgentType>()
const perScopeEnvAgents = new Map<string, EnvHttpProxyAgentType>()

const MAX_CACHED_AGENTS = 32

function loadUndiciSync(): UndiciRuntime {
  if (undiciRuntime !== null) return undiciRuntime
  const req = createRequire(import.meta.url)
  const bundled = fileURLToPath(new URL('./undici-runtime.cjs', import.meta.url))
  if (existsSync(bundled)) {
    undiciRuntime = req(bundled) as UndiciRuntime
  } else {
    // Keep specifier opaque to bundlers so undici is never inlined into dist/index.js.
    const pkg = 'undici'
    undiciRuntime = req(pkg) as UndiciRuntime
  }
  return undiciRuntime
}

function getDefaultEnvAgent(): EnvHttpProxyAgentType {
  defaultEnvAgent ??= new (loadUndiciSync().EnvHttpProxyAgent)()
  return defaultEnvAgent
}

export function dispatcherKeyFor(proxyUrl?: string, accountScope?: string): string {
  const scope = accountScope && accountScope.trim() !== '' ? accountScope.trim() : 'global'
  const effective = (proxyUrl ?? '').trim() || (detectSystemProxy() ?? '').trim() || 'env'
  return `${scope}@@${effective}`
}

export function agentForScope(proxyUrl?: string, accountScope?: string): EnvHttpProxyAgentType | ProxyAgentType {
  const effective = (proxyUrl ?? '').trim() || (detectSystemProxy() ?? '').trim()
  if (effective) {
    const parsed = new URL(effective)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const key = dispatcherKeyFor(effective, accountScope)
      let agent = perProxyAgents.get(key)
      if (agent) {
        // Refresh LRU recency so primary/hot accounts are never evicted first.
        perProxyAgents.delete(key)
        perProxyAgents.set(key, agent)
      } else {
        if (perProxyAgents.size >= MAX_CACHED_AGENTS) {
          const oldestKey = perProxyAgents.keys().next().value
          if (oldestKey !== undefined) {
            const old = perProxyAgents.get(oldestKey)
            perProxyAgents.delete(oldestKey)
            void old?.close().catch(() => undefined)
          }
        }
        agent = new (loadUndiciSync().ProxyAgent)(effective)
        perProxyAgents.set(key, agent)
      }
      return agent
    }
  }
  if (accountScope && accountScope.trim() !== '') {
    const scopeKey = accountScope.trim()
    let envScoped = perScopeEnvAgents.get(scopeKey)
    if (envScoped) {
      perScopeEnvAgents.delete(scopeKey)
      perScopeEnvAgents.set(scopeKey, envScoped)
    } else {
      if (perScopeEnvAgents.size >= MAX_CACHED_AGENTS) {
        const oldestKey = perScopeEnvAgents.keys().next().value
        if (oldestKey !== undefined) {
          const old = perScopeEnvAgents.get(oldestKey)
          perScopeEnvAgents.delete(oldestKey)
          void old?.close().catch(() => undefined)
        }
      }
      envScoped = new (loadUndiciSync().EnvHttpProxyAgent)()
      perScopeEnvAgents.set(scopeKey, envScoped)
    }
    return envScoped
  }
  return getDefaultEnvAgent()
}

/** Close cached per-proxy, per-account, and default dispatchers on plugin disposal. */
export async function closeProxyAgents(): Promise<void> {
  if (undiciRuntime === null) return
  const agents: Array<{ close(): Promise<void> }> = [
    ...perProxyAgents.values(),
    ...perScopeEnvAgents.values(),
  ]
  if (defaultEnvAgent !== null) {
    agents.push(defaultEnvAgent)
    defaultEnvAgent = null
  }
  perProxyAgents.clear()
  perScopeEnvAgents.clear()
  await Promise.allSettled(agents.map((a) => a.close()))
}

export const AGY_FETCH_TIMEOUT_MS = 10_000

/** fetch() honoring env/per-account proxies and per-account connection-pool isolation. */
export function agyFetch(
  url: string,
  init: RequestInit = {},
  proxyUrl?: string,
  accountScope?: string,
  timeoutMs = AGY_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const dispatcher = agentForScope(proxyUrl, accountScope)
  const callerSignal = (init as { signal?: AbortSignal | null }).signal ?? undefined
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : AGY_FETCH_TIMEOUT_MS
  const signal = callerSignal !== undefined
    ? AbortSignal.any([AbortSignal.timeout(effectiveTimeout), callerSignal])
    : AbortSignal.timeout(effectiveTimeout)
  return loadUndiciSync().fetch(url, {
    ...(init as object),
    signal,
    dispatcher,
  }) as unknown as Promise<Response>
}
