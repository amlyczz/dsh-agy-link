// `/agy conversations [list|clean|compact]` command handler.
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import {
  cleanAgyConversations,
  compactAgyConversations,
  listAgyConversations,
  type ConversationsRunnerDeps,
} from '../../features/conversations/service.ts'
import { err, ok, type CommandContext, type CommandDeps } from './command-context.ts'

const USAGE = [
  '**/agy conversations** — 管理 `agy` 本地保存的历史会话与磁盘占用',
  '- `/agy conversations list [--limit N] [--sort size|age]` — 查看已保存会话与磁盘占用',
  '- `/agy conversations clean [--dry-run|--yes] [--older-than 30d] [--min-size 50MB] [--keep-recent N] [id...]` — 预览或清理旧会话（默认 `--dry-run`）',
  '- `/agy conversations compact [--dry-run] [--undo] [--delete-backups] [id...]` — 压缩空闲会话以回收磁盘空间',
].join('\n')

function makeDeps(deps: CommandDeps): ConversationsRunnerDeps {
  return {
    bin: deps.bin,
    cfg: deps.cfg,
    resolveAccount: (accountId) => {
      const pool = deps.pool?.()
      if (!pool) return undefined
      if (accountId) return pool.getAccount(accountId)
      const activeId = pool.getActiveAccountId?.('google')
      return activeId ? pool.getAccount(activeId) : undefined
    },
  }
}

export async function handleConversations(deps: CommandDeps, ctx: CommandContext): Promise<CommandResult> {
  const tokens = ctx.parts.slice(1)
  const action = (tokens[0] ?? 'list').toLowerCase()
  const rest = tokens.slice(1)

  if (action === 'help' || action === '--help' || action === '-h') return ok(USAGE)

  if (action === 'list') {
    let limit = 20
    let sort: 'size' | 'age' = 'size'
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i]!
      if (tok === '--limit' && i + 1 < rest.length) {
        const n = Number(rest[++i])
        if (Number.isInteger(n) && n >= 0 && n <= 500) limit = n
      } else if (tok === '--sort' && i + 1 < rest.length) {
        const s = rest[++i]!.toLowerCase()
        if (s === 'age' || s === 'size') sort = s
      }
    }
    const res = await listAgyConversations(makeDeps(deps), { limit, sort })
    if (!res.ok) return err(res.error ?? 'Failed to list agy conversations.')
    const header = `**Saved agy Conversations**: ${res.totalCount}${res.totalSize ? ` (${res.totalSize})` : ''}`
    if (res.items.length === 0) return ok(`${header}\n\n_(no saved conversations)_`)
    const rows = res.items.map(
      (it) => `- \`${it.id}\` · **${it.size}** · ${it.modified} · ${it.status}${it.title ? ` — ${it.title}` : ''}`,
    )
    return ok([header, '', ...rows].join('\n'))
  }

  if (action === 'clean') {
    let dryRun = true
    let keepRecent: number | undefined
    let minSize: string | undefined
    let olderThan: string | undefined
    const ids: string[] = []
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i]!
      if (tok === '--yes' || tok === '-y') dryRun = false
      else if (tok === '--dry-run') dryRun = true
      else if (tok === '--keep-recent' && i + 1 < rest.length) keepRecent = Number(rest[++i])
      else if (tok === '--min-size' && i + 1 < rest.length) minSize = rest[++i]
      else if (tok === '--older-than' && i + 1 < rest.length) olderThan = rest[++i]
      else if (!tok.startsWith('-')) ids.push(tok)
    }
    const res = await cleanAgyConversations(makeDeps(deps), {
      dryRun,
      ...(keepRecent !== undefined ? { keepRecent } : {}),
      ...(minSize !== undefined ? { minSize } : {}),
      ...(olderThan !== undefined ? { olderThan } : {}),
      ...(ids.length > 0 ? { ids } : {}),
    })
    if (!res.ok) return err(res.error ?? 'Failed to clean conversations.')
    const label = res.dryRun ? '**Conversations Clean (Dry Run)** — add `--yes` to apply' : '**Conversations Cleaned**'
    return ok(`${label}\n\n\`\`\`\n${(res.stdout || '(no changes)').trim()}\n\`\`\``)
  }

  if (action === 'compact') {
    let dryRun = false
    let undo = false
    let deleteBackups = false
    const ids: string[] = []
    for (const tok of rest) {
      if (tok === '--dry-run') dryRun = true
      else if (tok === '--undo') undo = true
      else if (tok === '--delete-backups') deleteBackups = true
      else if (tok === '--yes' || tok === '-y') dryRun = false
      else if (!tok.startsWith('-')) ids.push(tok)
    }
    const res = await compactAgyConversations(makeDeps(deps), {
      dryRun,
      undo,
      deleteBackups,
      ...(ids.length > 0 ? { ids } : {}),
    })
    if (!res.ok) return err(res.error ?? 'Failed to compact conversations.')
    const label = res.dryRun ? '**Conversations Compact (Dry Run)**' : '**Conversations Compacted**'
    return ok(`${label}\n\n\`\`\`\n${(res.stdout || '(no changes)').trim()}\n\`\`\``)
  }

  return err(`Unknown conversations subcommand \`${action}\`.\n\n${USAGE}`)
}
