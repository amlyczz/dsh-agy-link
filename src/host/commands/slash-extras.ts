// Handlers for `/amodel`, `/aadddir`, and `/acontext` slash shortcuts.
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { resolveModelSlug, type Catalog, type CatalogEntry } from '../../domain/models/parse.ts'
import type { SessionExtraDirsStore } from '../session-slash-state.ts'
import { err, ok, type CommandDeps } from './shared.ts'

interface InvocationAgentLike {
  id?: unknown
  options?: { model?: unknown }
  model?: { current?: () => { id?: unknown; model?: unknown } | null | undefined }
  session?: { header?: { cwd?: string }; messages?: unknown[] }
  messages?: unknown[]
}

export type SlashDispatchFn = (
  invocation: CommandInvocation | undefined,
  text: string,
  requireAgy: boolean,
) => CommandResult

export function resolveOneShotModelEntry(query: string, catalog: Catalog | undefined): CatalogEntry | null {
  const q = query.trim().toLowerCase()
  if (q === '') return null
  const models = catalog?.models ?? []
  const exact = models.find((m) => m.id.toLowerCase() === q || (m.name ?? '').toLowerCase() === q)
  if (exact) return exact
  return models.find((m) => m.id.toLowerCase().includes(q) || (m.name ?? '').toLowerCase().includes(q)) ?? null
}

export function handleAmodelCommand(
  deps: CommandDeps,
  armOneShotModel: (sessionId: string, modelId: string) => void,
  clearOneShotModel: ((sessionId: string) => void) | undefined,
  dispatchUserTurn: SlashDispatchFn,
  invocation?: CommandInvocation,
): CommandResult {
  const raw = (invocation?.rawInput ?? '').trim()
  const cat = deps.catalog().get()
  const models = cat?.models ?? []
  if (raw === '' || /^list$/i.test(raw) || /^help$/i.test(raw) || /^--help$/i.test(raw)) {
    const lines = [
      '**/amodel** — One-shot model override for a single turn (reverts automatically on the next turn).',
      '- Usage: `/amodel <model-or-alias> <prompt>` (e.g. `/amodel carbon review this logic`)',
      '- List models: `/amodel list`',
    ]
    if (models.length > 0) {
      lines.push('', '**Available models**:')
      for (const m of models) lines.push(`- \`${m.id}\`${m.name && m.name !== m.id ? ` (${m.name})` : ''}`)
    }
    return ok(lines.join('\n'))
  }
  const spaceIdx = raw.search(/\s+/)
  if (spaceIdx === -1) return err('Usage: `/amodel <model-or-alias> <prompt>`, or `/amodel list` to view available models.')
  const modelQuery = raw.slice(0, spaceIdx).trim()
  const prompt = raw.slice(spaceIdx).trim()
  if (prompt === '') return err('Please include a prompt after the model name, e.g. `/amodel carbon review this`.')
  const matched = resolveOneShotModelEntry(modelQuery, cat)
  if (!matched) {
    const hint = models.slice(0, 8).map((m) => `\`${m.id}\``).join(', ')
    return err(`No model matched "${modelQuery}". Available: ${hint || 'none cached — run /agy models first'}`)
  }
  const agent = invocation?.agent as InvocationAgentLike | undefined
  const sid = agent?.id !== undefined ? String(agent.id) : ''
  if (sid === '') return err('No active conversation session found for `/amodel`.')
  armOneShotModel(sid, matched.id)
  try {
    const res = dispatchUserTurn(invocation, prompt, true)
    if (res.kind !== 'success') clearOneShotModel?.(sid)
    return res
  } catch (e) {
    clearOneShotModel?.(sid)
    throw e
  }
}

export function handleAadddirCommand(
  deps: CommandDeps,
  extraDirsStore: SessionExtraDirsStore,
  invocation?: CommandInvocation,
): CommandResult {
  const agent = invocation?.agent as InvocationAgentLike | undefined
  const sid = agent?.id !== undefined ? String(agent.id) : ''
  if (sid === '') return err('No active conversation session found for `/aadddir`.')
  const raw = (invocation?.rawInput ?? '').trim()
  if (raw === '' || /^list$/i.test(raw)) {
    const dirs = extraDirsStore.list(sid)
    if (dirs.length === 0) {
      return ok('No extra directories mounted for this session.\n- Mount: `/aadddir <path>`\n- Remove: `/aadddir rm <path>`\n- Clear all: `/aadddir clear`')
    }
    return ok([
      '**Extra directories mounted for this session**:',
      ...dirs.map((d, i) => `${i + 1}. \`${d}\``),
      '',
      'Remove one: `/aadddir rm <path>` · Clear all: `/aadddir clear`',
    ].join('\n'))
  }
  if (/^clear$/i.test(raw)) {
    extraDirsStore.clear(sid)
    return ok('Cleared all session-scoped extra directories.')
  }
  const rmMatch = /^(?:rm|remove|del|delete)\s+(.+)$/i.exec(raw)
  const targetInput = (rmMatch ? rmMatch[1] ?? '' : raw).trim().replace(/^["']|["']$/g, '')
  const expanded = targetInput.startsWith('~') ? join(homedir(), targetInput.slice(1)) : targetInput
  const sessionCwd = agent?.session?.header?.cwd ?? (deps.sessions?.()?.get?.(sid) as { header?: { cwd?: string } } | undefined)?.header?.cwd
  const absPath = resolve(sessionCwd || process.cwd(), expanded)
  if (rmMatch) {
    const removed = extraDirsStore.remove(sid, absPath)
    return removed ? ok(`Unmounted session directory: \`${absPath}\``) : err(`Directory is not mounted in this session: \`${absPath}\``)
  }
  try {
    if (!existsSync(absPath) || !statSync(absPath).isDirectory()) {
      return err(`Path does not exist or is not a directory: \`${absPath}\``)
    }
  } catch (e) {
    return err(`Cannot access directory: ${e instanceof Error ? e.message : String(e)}`)
  }
  extraDirsStore.add(sid, absPath)
  const all = extraDirsStore.list(sid)
  return ok(`Mounted extra directory for this session: \`${absPath}\` (${all.length} mounted; run \`/aadddir list\` to inspect).`)
}

function estimateTextChars(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const rec = part as Record<string, unknown>
    if (typeof rec.text === 'string') total += rec.text.length
    else if (typeof rec.thinking === 'string') total += rec.thinking.length
    else if (typeof rec.content === 'string') total += rec.content.length
    else if (Array.isArray(rec.content)) total += estimateTextChars(rec.content)
    else if (rec.arguments !== undefined) total += JSON.stringify(rec.arguments).length
  }
  return total
}

export function handleAcontextCommand(
  deps: CommandDeps,
  extraDirsStore: SessionExtraDirsStore,
  invocation?: CommandInvocation,
): CommandResult {
  const agent = invocation?.agent as InvocationAgentLike | undefined
  const sid = agent?.id !== undefined ? String(agent.id) : ''
  const session = sid !== ''
    ? (agent?.session ?? (deps.sessions?.()?.get?.(sid) as { messages?: unknown[] } | undefined))
    : undefined
  const binding = sid !== '' ? deps.store().get(sid) : undefined
  const last = deps.lastRun?.()
  const cfg = deps.cfg()
  const curModel = agent?.model?.current?.()?.id ?? agent?.model?.current?.()?.model
  const activeModel = curModel || agent?.options?.model || binding?.model || cfg.defaultModel || 'unknown'
  const modelSlug = resolveModelSlug(String(activeModel))
  const windowLimit = cfg.contextWindowDefault > 0 ? cfg.contextWindowDefault : 1_048_576

  let userCount = 0, assistantCount = 0, toolCount = 0
  let userChars = 0, assistantChars = 0, toolChars = 0
  const msgs = Array.isArray(session?.messages) ? session.messages : Array.isArray(agent?.messages) ? agent.messages : []
  for (const m of msgs) {
    const rec = m as { role?: unknown; content?: unknown } | undefined
    const role = String(rec?.role ?? '')
    const chars = estimateTextChars(rec?.content)
    if (role === 'user') { userCount++; userChars += chars }
    else if (role === 'assistant') { assistantCount++; assistantChars += chars }
    else if (role === 'tool' || role === 'toolResult') { toolCount++; toolChars += chars }
  }
  const totalChars = userChars + assistantChars + toolChars
  const estTokens = Math.round(totalChars / 3)
  const pct = windowLimit > 0 ? ((estTokens / windowLimit) * 100).toFixed(1) : '0.0'
  const extraDirs = sid !== '' ? extraDirsStore.list(sid) : []

  const lines = [
    '**📊 Session Context Breakdown (`/acontext`)**',
    `- **Model**: \`${modelSlug || activeModel}\` (window ~${Math.round(windowLimit / 1000)}K tokens)`,
    `- **Messages**: ${msgs.length} total (${userCount} user / ${assistantCount} assistant / ${toolCount} tool)`,
    `- **Estimated footprint**: ~${estTokens.toLocaleString()} tokens (~**${pct}%** of window)`,
    `  - User prompts: ~${Math.round(userChars / 3).toLocaleString()} tokens`,
    `  - Assistant replies: ~${Math.round(assistantChars / 3).toLocaleString()} tokens`,
    `  - Tool outputs: ~${Math.round(toolChars / 3).toLocaleString()} tokens`,
  ]
  if (binding) {
    const measured = typeof binding.lastInputTokens === 'number' && binding.lastInputTokens > 0
      ? ` · last measured input: ${binding.lastInputTokens.toLocaleString()} tokens`
      : ''
    lines.push(`- **Bound AGY conversation**: \`${binding.conversationId}\`${measured}`)
  }
  if (last?.tokenSpeed && last.tokenSpeed.outputTokens > 0) {
    const tps = last.tokenSpeed.avgTps !== null ? ` (${last.tokenSpeed.avgTps.toFixed(1)} tok/s)` : ''
    lines.push(`- **Last turn output**: ${last.tokenSpeed.outputTokens.toLocaleString()} tokens${tps}`)
  }
  if (extraDirs.length > 0) lines.push(`- **Session extra dirs**: ${extraDirs.map((d) => `\`${d}\``).join(', ')}`)
  if (Number(pct) >= 50) lines.push('', '💡 Tip: Context is over 50% full — run `/acompact` anytime to summarize and reclaim headroom.')
  return ok(lines.join('\n'))
}
