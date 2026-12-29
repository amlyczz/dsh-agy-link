// /agy credits and /agy reset-card handlers.
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { ManagedAccount } from '../../common/pool-types.ts'
import { resolvePoolAccountId } from './pool.ts'
import { err, ok, type CommandContext, type CommandDeps } from './command-context.ts'

function resolveTargetAccount(
  deps: CommandDeps,
  selector: string,
): { account: ManagedAccount } | { error: string } {
  const pool = deps.pool?.()
  if (!pool) return { error: 'Account pool not available' }
  if (selector.trim() === '') {
    const activeId = pool.peekActiveAccountId?.('google') ?? pool.getActiveAccountId('google')
    const acc = (activeId ? pool.getAccount(activeId) : undefined) ?? pool.getAccounts()[0]
    return acc ? { account: acc } : { error: 'No accounts in pool' }
  }
  const resolved = resolvePoolAccountId(pool, selector)
  if ('error' in resolved) return resolved
  const acc = pool.getAccount(resolved.id)
  return acc ? { account: acc } : { error: `Account ${resolved.id} not found` }
}

async function handleCredits(deps: CommandDeps, parts: readonly string[]): Promise<CommandResult> {
  const cfg = deps.cfg()
  const pool = deps.pool?.()
  const tail = parts.slice(1)
  if (tail.length === 0) {
    const lines = [`**AI Credits (useG1Credits)**: global = **${cfg.useG1Credits ? 'on' : 'off'}**`]
    for (const acc of pool?.getAccounts() ?? []) {
      const ov = acc.useG1Credits === undefined ? 'default' : (acc.useG1Credits ? 'on' : 'off')
      const bal = acc.aiCreditsBalance !== undefined ? ` · balance: ${acc.aiCreditsBalance}` : ''
      lines.push(`- **${acc.alias}** (\`${acc.id}\`): override=${ov}${bal}`)
    }
    return ok(lines.join('\n'))
  }
  const firstLower = tail[0]!.toLowerCase()
  if (tail.length === 1 && (firstLower === 'on' || firstLower === 'off')) {
    const enabled = firstLower === 'on'
    deps.setOverride('useG1Credits', enabled)
    deps.onConfigWritten?.('useG1Credits', enabled)
    deps.notifyPicker?.()
    deps.routingBus?.()?.notify()
    return ok(`Global AI Credits overage (\`useG1Credits\`) set to **${firstLower}**.`)
  }
  const lastLower = tail.at(-1)!.toLowerCase()
  const isAction = ['on', 'off', 'default', 'auto', 'reset', 'balance', 'refresh', 'check'].includes(lastLower)
  const selector = isAction ? tail.slice(0, -1).join(' ').trim() : tail.join(' ').trim()
  const target = resolveTargetAccount(deps, selector)
  if ('error' in target) return err(target.error)
  const acc = target.account

  if (!isAction) {
    const ov = acc.useG1Credits === undefined ? `inherit global (${cfg.useG1Credits ? 'on' : 'off'})` : (acc.useG1Credits ? 'on' : 'off')
    const bal = acc.aiCreditsBalance !== undefined ? String(acc.aiCreditsBalance) : 'unknown (run `balance`)'
    return ok(`Account **${acc.alias}** (\`${acc.id}\`): \`useG1Credits\` = **${ov}**, cached balance = **${bal}**.`)
  }
  if (lastLower === 'balance' || lastLower === 'refresh' || lastLower === 'check') {
    const quota = deps.quota?.()
    if (!quota?.refreshAccountCredits) return err('Credits check not available')
    const balance = await quota.refreshAccountCredits(acc)
    if (balance === null) return err(`Failed to query AI Credits for ${acc.alias} (ensure CLI slot/SSH isolation is ready).`)
    deps.routingBus?.()?.notify()
    return ok(`AI Credits remaining for **${acc.alias}** (\`${acc.id}\`): **${balance}**`)
  }
  if (!pool) return err('Account pool not available')
  const next = (lastLower === 'default' || lastLower === 'auto' || lastLower === 'reset') ? undefined : (lastLower === 'on')
  pool.setAccountUseG1Credits(acc.id, next)
  deps.evictAcpAccount?.(acc.id)
  deps.notifyPicker?.()
  deps.routingBus?.()?.notify()
  return ok(`AI Credits overage for **${acc.alias}** (\`${acc.id}\`) set to **${next === undefined ? 'inherit global' : (next ? 'on' : 'off')}**.`)
}

async function handleResetCard(deps: CommandDeps, parts: readonly string[]): Promise<CommandResult> {
  const tail = parts.slice(1)
  const claimIdx = tail.findIndex((p) => p.toLowerCase() === 'claim')
  if (claimIdx >= 0) {
    const resetId = (tail[claimIdx + 1] ?? '').trim()
    if (resetId === '') return err('usage: /agy reset-card [id|alias] claim <resetId>')
    const selector = tail.slice(0, claimIdx).join(' ').trim()
    const target = resolveTargetAccount(deps, selector)
    if ('error' in target) return err(target.error)
    const quota = deps.quota?.()
    if (!quota?.claimBankedReset) return err('Banked reset claim is not available')
    const res = await quota.claimBankedReset(target.account, resetId)
    if (!res.ok) return err(`Failed to claim reset card \`${resetId}\`: ${res.error ?? 'unknown error'}`)
    deps.notifyPicker?.()
    deps.routingBus?.()?.notify()
    return ok(`Claimed banked quota reset \`${resetId}\` for **${target.account.alias}** (\`${target.account.id}\`) and refreshed quota.`)
  }

  const target = resolveTargetAccount(deps, tail.join(' ').trim())
  if ('error' in target) return err(target.error)
  const resets = target.account.bankedResets ?? []
  if (resets.length === 0) {
    return ok(`No banked quota reset cards reported for **${target.account.alias}** (\`${target.account.id}\`).`)
  }
  const lines = [`**Banked Quota Resets for ${target.account.alias}** (\`${target.account.id}\`)`]
  for (const r of resets) {
    const count = r.remainingCount !== undefined ? ` · remaining: ${r.remainingCount}` : ''
    const status = r.claimable === true ? 'claimable' : (r.ineligibleReason || 'unavailable')
    lines.push(`- \`${r.resetId}\` (${r.displayLabel || r.resetId}): **${status}**${count}`)
  }
  return ok(lines.join('\n'))
}

export async function handlePoolExtras(deps: CommandDeps, ctx: CommandContext): Promise<CommandResult> {
  if (ctx.sub === 'credits') return handleCredits(deps, ctx.parts)
  if (ctx.sub === 'reset-card') return handleResetCard(deps, ctx.parts)
  return err(`Unknown pool command \`${ctx.sub}\`.`)
}
