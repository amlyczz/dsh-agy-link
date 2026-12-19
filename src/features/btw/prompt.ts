// Pure prompt builders, read-only permissions, model selection, and tool-step
// formatting helpers for `/atw` side questions (split out of service.ts to stay
// well below the per-file size budget).
import type { BtwToolStep } from '../../common/btw-types.ts'
import { isGeminiFamilyModel, pickPreferredGemini, PREFERRED_GEMINI_FLASH, PREFERRED_GEMINI_HELIUM } from '../../common/model-lineup.ts'
import type { AgyEvent, PluginConfig } from '../../common/types.ts'

export interface BtwContextSnapshot {
  workspaceRoot: string
  historyText: string
  liveProgress: string
  transcriptPath?: string
}

/**
 * Explicit read-only tool permissions passed via `--settings` for `/atw`.
 *
 * `agy` implements `--mode plan` as `/plan` slash-command expansion, which has
 * no effect when `--disable-slash-commands` is enabled — falling back to
 * `request-review` and auto-denying `read_file` in headless `-p` mode.
 */
export const BTW_READ_ONLY_PERMISSIONS: { allow: readonly string[]; deny: readonly string[] } = {
  allow: [
    'read_file(*)',
    'view_file(*)',
    'view_file_outline(*)',
    'view_code_item(*)',
    'grep_search(*)',
    'find_by_name(*)',
    'list_dir(*)',
    'search_web(*)',
    'read_url_content(*)',
    'list_resources(*)',
    'read_resource(*)',
  ],
  deny: [
    'run_command(*)',
    'write_file(*)',
    'write_to_file(*)',
    'edit_file(*)',
    'replace_file_content(*)',
    'multi_replace_file_content(*)',
    'sed_file(*)',
    'notebook_edit(*)',
    'notebook_execution(*)',
    'delete_knowledge(*)',
    'generate_image(*)',
    'invoke_subagent(*)',
    'run_workflow(*)',
    'schedule(*)',
    'send_command_input(*)',
  ],
}

const DENIED_TOOL_PREFIXES = new Set(
  BTW_READ_ONLY_PERMISSIONS.deny.map((rule) => rule.split('(')[0]!.trim().toLowerCase()),
)

function ruleToolPrefix(rule: string): string {
  return rule.split('(')[0]!.trim().toLowerCase()
}

/**
 * Build `--settings` JSON for `/atw` preserving safe non-permission keys from
 * `baseSettings` (when inline JSON) and enforcing read-only `permissions`.
 */
export function buildBtwAgySettings(baseSettings?: string): string {
  let parsedBase: Record<string, unknown> = {}
  const trimmed = baseSettings?.trim() ?? ''
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedBase = { ...(parsed as Record<string, unknown>) }
      }
    } catch {
      // ignore malformed baseSettings
    }
  }
  const basePerms = parsedBase.permissions && typeof parsedBase.permissions === 'object' && !Array.isArray(parsedBase.permissions)
    ? (parsedBase.permissions as Record<string, unknown>)
    : {}
  const rawAllow = Array.isArray(basePerms.allow) ? basePerms.allow : []
  const rawDeny = Array.isArray(basePerms.deny) ? basePerms.deny : []
  const allowSet = new Set<string>(BTW_READ_ONLY_PERMISSIONS.allow)
  for (const r of rawAllow) {
    if (typeof r === 'string' && r.trim() !== '' && !DENIED_TOOL_PREFIXES.has(ruleToolPrefix(r))) {
      allowSet.add(r.trim())
    }
  }
  const denySet = new Set<string>(BTW_READ_ONLY_PERMISSIONS.deny)
  for (const r of rawDeny) {
    if (typeof r === 'string' && r.trim() !== '') {
      denySet.add(r.trim())
    }
  }
  return JSON.stringify({
    ...parsedBase,
    permissions: {
      ...basePerms,
      allow: [...allowSet],
      deny: [...denySet],
    },
  })
}

export function summarizeToolTarget(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const a = args as Record<string, unknown>
  for (const key of [
    'Path', 'TargetFile', 'File', 'AbsolutePath', 'SearchPath', 'DirectoryPath',
    'CommandLine', 'Pattern', 'Query', 'Url', 'path', 'file', 'command', 'pattern', 'query',
  ]) {
    const v = a[key]
    if (typeof v === 'string' && v.trim() !== '') {
      const flat = v.trim().replace(/\s+/g, ' ')
      return flat.length > 80 ? flat.slice(0, 80) + '…' : flat
    }
  }
  return undefined
}

export function mapToolState(ev: Extract<AgyEvent, { kind: 'step' }>): BtwToolStep['state'] {
  if (ev.tool?.error) return 'error'
  const st = (ev.state ?? '').toUpperCase()
  if (st === 'ERROR' || st === 'CANCELED' || st === 'CANCELLED') return 'error'
  if (st === 'DONE' || ev.tool?.output !== undefined) return 'done'
  return 'running'
}

export function resolveSideModel(
  deps: {
    cfg: () => PluginConfig
    catalog: () => { get(): { source: string; models: ReadonlyArray<{ id: string }> } } | undefined
  },
  explicitOverride?: string,
): string {
  const explicit = (explicitOverride ?? '').trim()
  if (explicit !== '') return explicit
  const btwModel = (deps.cfg().btwModel ?? '').trim()
  if (btwModel !== '') return btwModel
  const cfgModel = deps.cfg().defaultModel.trim()
  if (cfgModel !== '') return cfgModel
  const cat = deps.catalog()?.get()
  if (cat?.source === 'discovered' && cat.models.length > 0) {
    const preferred = pickPreferredGemini(cat.models)
    if (preferred !== undefined) return preferred
    if (cat.models.some((m) => m.id === PREFERRED_GEMINI_FLASH)) return PREFERRED_GEMINI_FLASH
    const gemini = cat.models.find((m) => isGeminiFamilyModel(m.id))
    if (gemini) return gemini.id
    return cat.models[0]!.id
  }
  return PREFERRED_GEMINI_HELIUM
}

export function buildInitialPrompt(question: string, ctx: BtwContextSnapshot): string {
  return [
    'Answer this quick side question (/btw) directly and concisely based on the session context and live progress below.',
    'You are in read-only mode: you may use read_file (and other read-only inspection tools if available) to inspect files, but do NOT modify files, do NOT run shell commands, do NOT continue any active /goal, and do NOT take over the main task.',
    ...(ctx.transcriptPath
      ? [`Main session full transcript (JSONL; you can read earlier entries via read_file if paths, commands, or details are missing from the summary): ${ctx.transcriptPath}`]
      : []),
    ...(ctx.historyText ? ['<session_context>', ctx.historyText, '</session_context>'] : []),
    ...(ctx.liveProgress ? ['<live_run_progress>', ctx.liveProgress, '</live_run_progress>'] : []),
    '<side_question>',
    question,
    '</side_question>',
  ].join('\n\n')
}

export function buildFollowUpPrompt(question: string, ctx: BtwContextSnapshot): string {
  return [
    'Continue answering this side question (/btw) thread concisely in read-only mode. Do NOT modify files, run shell commands, or take over the main task.',
    ...(ctx.transcriptPath
      ? [`Main session full transcript (read_file if needed): ${ctx.transcriptPath}`]
      : []),
    ...(ctx.liveProgress ? ['<live_run_progress>', ctx.liveProgress, '</live_run_progress>'] : []),
    '<side_follow_up>',
    question,
    '</side_follow_up>',
  ].join('\n\n')
}
