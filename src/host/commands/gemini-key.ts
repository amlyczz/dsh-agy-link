// /agy auth-mode, fallback-order, pool-policy, and /agy gemini-key handlers.
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { asAuthMode } from '../../common/config-coercers.ts'
import { GEMINI_KEY_ACCOUNT_ID, geminiKeyAccountId, LLM_GATEWAY_ACCOUNT_ID } from '../../common/pool-types.ts'
import { ensureGatewayHome } from '../gateway-store.ts'
import { buildGeminiKeyPoolView } from '../../domain/keys/selection.ts'
import { readGeminiKeyPoolSnapshot } from '../gemini-key-pool.ts'
import {
  clearGeminiApiKey,
  ensureGeminiKeyHome,
  hasGeminiApiKey,
  maskGeminiApiKey,
  writeGeminiApiKey,
} from '../gemini-key-store.ts'
import { err, ok, type CommandContext, type CommandDeps } from './shared.ts'

function resolveKeyEntryId(deps: CommandDeps, selector: string): string | undefined {
  const mgr = deps.geminiKeys?.()
  const keys = mgr ? mgr.getPublicView().keys : buildGeminiKeyPoolView(readGeminiKeyPoolSnapshot(), maskGeminiApiKey).keys
  const clean = selector.trim()
  if (clean === '') return undefined
  const found = keys.find(
    (k) => k.id === clean || geminiKeyAccountId(k.id) === clean || k.alias.toLowerCase() === clean.toLowerCase(),
  )
  return found?.id
}

function renderKeyList(deps: CommandDeps): string {
  const mgr = deps.geminiKeys?.()
  const view = mgr ? mgr.getPublicView() : buildGeminiKeyPoolView(readGeminiKeyPoolSnapshot(), maskGeminiApiKey)
  const cfg = deps.cfg()
  const base = cfg.geminiBaseUrl.trim() || '(default Google endpoint)'
  const activeId = view.activeKeyId ?? view.resolvedActiveKeyId
  const lines = [
    `**Gemini API Key Pool**`,
    `- Active authMode: **${cfg.authMode}** (fallbackOrder=${cfg.poolFallbackOrder})`,
    `- Default Base URL: \`${base}\``,
  ]
  if (view.keys.length === 0) {
    lines.push(`- Keys: (not configured)`)
  } else {
    for (const k of view.keys) {
      const activeTag = k.id === activeId ? ' *(active)*' : ''
      const status = !k.enabled ? 'disabled' : k.authInvalid ? 'auth-invalid' : (k.cooldownUntil && k.cooldownUntil > Date.now() ? 'cooling' : 'ready')
      lines.push(`- **${k.alias}** (\`${k.id}\`)${activeTag}: \`${k.masked}\` [${status}]`)
    }
  }
  lines.push(`- Commands: \`list\` · \`add <key> [alias]\` · \`set <key>\` · \`use <id|alias>\` · \`enable|disable <id|alias>\` · \`rm <id|alias>\` · \`clear-cooldown [id|alias]\` · \`clear\``)
  return lines.join('\n')
}

function handleGeminiKeyCommand(deps: CommandDeps, parts: readonly string[]): CommandResult {
  const action = (parts[1] ?? '').trim().toLowerCase()
  const mgr = deps.geminiKeys?.()
  if (action === '' || action === 'status' || action === 'list') return ok(renderKeyList(deps))
  if (action === 'clear') {
    if (mgr) mgr.clearAllKeys()
    else clearGeminiApiKey()
    deps.evictAcpGeminiKeys?.(false)
    deps.notifyPicker?.()
    deps.routingBus?.()?.notify()
    return ok('Cleared saved `GEMINI_API_KEY` entries.')
  }
  if (action === 'set' || action === 'add') {
    const key = (parts[2] ?? '').trim()
    if (key === '') return err(`usage: /agy gemini-key ${action} <api-key>${action === 'add' ? ' [alias]' : ''}`)
    const alias = parts.slice(3).join(' ').trim() || undefined
    if (/[\r\n\0]/.test(key) || (alias && /[\r\n\0]/.test(alias))) {
      return err('apiKey and alias must be single-line strings')
    }
    let catalogTargetId = GEMINI_KEY_ACCOUNT_ID
    try {
      if (mgr) {
        const added = action === 'set'
          ? mgr.addKey({ id: GEMINI_KEY_ACCOUNT_ID, apiKey: key, ...(alias ? { alias } : {}) })
          : mgr.addKey({ apiKey: key, ...(alias ? { alias } : {}) })
        ensureGeminiKeyHome(undefined, added.id)
        catalogTargetId = geminiKeyAccountId(added.id)
      } else {
        writeGeminiApiKey(key)
        ensureGeminiKeyHome()
      }
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
    if (action === 'set') deps.evictAcpGeminiKeys?.(false)
    deps.notifyPicker?.()
    deps.routingBus?.()?.notify()
    if (deps.cfg().authMode !== 'google_pool' && (mgr?.hasEnabledKey() ?? hasGeminiApiKey())) {
      void deps.catalog().forceRefreshAndNotify?.(catalogTargetId).catch(() => undefined)
    }
    return ok(`Saved Gemini API Key (\`${maskGeminiApiKey(key)}\`).`)
  }
  if (!mgr) return err('Multi-key manager unavailable in this command context.')
  if (action === 'clear-cooldown') {
    const sel = parts.slice(2).join(' ').trim()
    const targetId = sel ? resolveKeyEntryId(deps, sel) : undefined
    if (sel && !targetId) return err(`Key "${sel}" not found.`)
    mgr.clearCooldown(targetId)
    deps.notifyPicker?.()
    deps.routingBus?.()?.notify()
    return ok(targetId ? `Cleared cooldown for key \`${targetId}\`.` : 'Cleared cooldowns for all Gemini keys.')
  }
  const sel = parts.slice(2).join(' ').trim()
  const targetId = resolveKeyEntryId(deps, sel)
  if (!targetId) return err(`usage: /agy gemini-key ${action} <id|alias> (key not found)`)
  if (action === 'use') {
    if (!mgr.setActiveKey(targetId)) return err(`Key \`${targetId}\` cannot be activated (disabled or invalid).`)
    deps.notifyPicker?.()
    deps.routingBus?.()?.notify()
    if (deps.cfg().authMode !== 'google_pool') {
      void deps.catalog().forceRefreshAndNotify?.(geminiKeyAccountId(targetId)).catch(() => undefined)
    }
    return ok(`Active Gemini API Key switched to \`${targetId}\`.`)
  }
  if (action === 'enable' || action === 'disable') {
    const enabling = action === 'enable'
    mgr.updateKey(targetId, { enabled: enabling })
    if (!enabling) deps.evictAcpAccount?.(geminiKeyAccountId(targetId))
    else if (deps.cfg().authMode !== 'google_pool') {
      void deps.catalog().forceRefreshAndNotify?.(geminiKeyAccountId(targetId)).catch(() => undefined)
    }
    deps.notifyPicker?.()
    deps.routingBus?.()?.notify()
    return ok(`Key \`${targetId}\` ${action}d.`)
  }
  if (action === 'rm' || action === 'delete' || action === 'remove') {
    mgr.removeKey(targetId)
    deps.evictAcpAccount?.(geminiKeyAccountId(targetId))
    deps.notifyPicker?.()
    deps.routingBus?.()?.notify()
    return ok(`Removed Gemini API Key \`${targetId}\`.`)
  }
  return err('usage: /agy gemini-key [status|list|add <key> [alias]|set <key>|use <id|alias>|enable|disable|rm|clear-cooldown|clear]')
}

export function handleAuthModeAndGeminiKey(deps: CommandDeps, ctx: CommandContext): CommandResult {
  const { sub, arg, parts } = ctx
  if (sub === 'auth-mode') {
    const val = arg.trim().toLowerCase()
    const cur = deps.cfg().authMode
    const usage = 'usage: /agy auth-mode <google_pool|gateway_fallback|llm_gateway|pool_fallback|gemini_api_key>'
    if (val === '') return ok(`Current auth mode: **${cur}** (${usage})`)
    const parsed = asAuthMode(val)
    if (parsed === undefined) {
      return err(usage)
    }
    if (parsed === 'gemini_api_key' || parsed === 'pool_fallback') ensureGeminiKeyHome()
    if (parsed === 'llm_gateway' || parsed === 'gateway_fallback') ensureGatewayHome()
    deps.setOverride('authMode', parsed)
    deps.onConfigWritten?.('authMode', parsed)
    deps.notifyPicker?.()
    deps.routingBus?.()?.notify()
    if (parsed === 'gemini_api_key' && (deps.geminiKeys?.()?.hasConfiguredKey() ?? hasGeminiApiKey())) {
      void deps.catalog().forceRefreshAndNotify?.(GEMINI_KEY_ACCOUNT_ID).catch(() => undefined)
    } else if (parsed === 'llm_gateway' || parsed === 'gateway_fallback') {
      void deps.catalog().forceRefreshAndNotify?.(LLM_GATEWAY_ACCOUNT_ID).catch(() => undefined)
    }
    return ok(`Auth mode set to **${parsed}** — effective immediately.`)
  }
  if (sub === 'fallback-order') {
    const val = arg.trim().toLowerCase()
    if (val === '') return ok(`Current fallback order: **${deps.cfg().poolFallbackOrder}**`)
    if (val !== 'credits_then_key' && val !== 'key_then_credits') return err('usage: /agy fallback-order <credits_then_key|key_then_credits>')
    deps.setOverride('poolFallbackOrder', val)
    deps.onConfigWritten?.('poolFallbackOrder', val)
    deps.routingBus?.()?.notify()
    return ok(`Fallback order set to **${val}**.`)
  }
  if (sub === 'pool-policy') {
    const val = arg.trim().toLowerCase()
    if (val === '') return ok(`Current pool selection policy: **${deps.cfg().poolSelectionPolicy}**`)
    if (val !== 'expiry_first' && val !== 'manual_order') return err('usage: /agy pool-policy <expiry_first|manual_order>')
    deps.setOverride('poolSelectionPolicy', val)
    deps.onConfigWritten?.('poolSelectionPolicy', val)
    deps.routingBus?.()?.notify()
    return ok(`Pool selection policy set to **${val}**.`)
  }
  if (sub === 'gemini-key') return handleGeminiKeyCommand(deps, parts)
  return err(`Unknown auth command \`${sub}\`.`)
}
