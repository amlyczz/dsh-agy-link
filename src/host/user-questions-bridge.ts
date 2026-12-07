// Interactive user-questions bridge between Antigravity (`agy` CLI) and DSH's
// `ctx.userQuestions` (`user-questions/request` UI waterfall).
//
// Translates both:
//  1. `agy`'s built-in `ask_question` tool in `-p` CLI print mode (`PostToolUse`
//     hook -> `/ask-question` -> `ctx.userQuestions.ask(...)` -> `{ overwriteResult }`),
//  2. `dsh-tools-*` MCP's `ask_user_question` tool -> `ctx.userQuestions.ask(...)`
//     without DSH 0.2.2+ timed-mode premature `{ pending: true }` timeouts.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AskBridgeEndpoint } from './hooks-registry.ts'
import { readJsonBody } from './read-json-body.ts'

export {
  agyHooksConfigPath,
  hookCommandFor,
  hooksEntry,
  hooksEntryKey,
  hooksRegistryTargets,
  isPidAlive,
  pruneDeadHooksEntries,
  pruneHooksRegistryTargets,
  registerAskHooksConfig,
  teardownAskHooksState,
  writeHooksConfig,
  writePrivateConfigFile,
  type AskBridgeEndpoint,
  type AskHooksRegistryState,
} from './hooks-registry.ts'

export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question'
const ASK_MAX_BODY_BYTES = 1024 * 1024

export interface DshQuestionOption {
  label: string
  description?: string
}

export interface DshQuestionItem {
  id: string
  question: string
  detail?: string
  header?: string
  options?: DshQuestionOption[]
  multiSelect?: boolean
}

export interface DshQuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

export interface DshQuestionAnswer {
  answers: DshQuestionAnswerItem[]
}

/** Structural contract of DSH's `ctx.userQuestions` service (`@deepseek-ai/dsh-user-questions`). */
export interface UserQuestionsServiceLike {
  ask(request: {
    questions: DshQuestionItem[]
    agent?: unknown
    signal?: AbortSignal
  }): Promise<DshQuestionAnswer>
}

export interface NormalizedAgyQuestionView {
  question: string
  options: string[]
  is_multi_select: boolean
}

export interface AskQuestionSettledInfo {
  conversationId?: string
  stepIdx?: number
  questions: NormalizedAgyQuestionView[]
  output: string
}

export const ASK_USER_QUESTION_SCHEMA: {
  name: string
  description: string
  parameters: Record<string, unknown>
} = {
  name: ASK_USER_QUESTION_TOOL_NAME,
  description:
    'Ask the user a concise interactive multiple-choice or confirmation question in the DeepSeek Harness UI ' +
    'when you need user preferences, decisions, or missing information before proceeding. ' +
    'Pauses until the user submits or skips in the UI and returns structured answers.',
  parameters: {
    type: 'object',
    required: ['questions'],
    properties: {
      questions: {
        type: 'array',
        description: 'Questions to ask the user before continuing.',
        items: {
          type: 'object',
          required: ['id', 'question'],
          properties: {
            id: { type: 'string', description: 'Unique stable id for this question; echoed in the answer.' },
            question: { type: 'string', description: 'The specific question to ask the user.' },
            header: { type: 'string', description: 'Optional short heading, such as "Confirm" or "Priority".' },
            options: {
              type: 'array',
              description: 'Selectable choices. Put any recommended option first and include "(Recommended)" in its label.',
              items: {
                type: 'object',
                required: ['label'],
                properties: {
                  label: { type: 'string', description: 'Short user-facing option label.' },
                  description: { type: 'string', description: 'Optional explanation of the tradeoff or impact.' },
                },
              },
            },
            multi_select: {
              type: 'boolean',
              description: 'Whether the user may select more than one option. Defaults to false.',
            },
          },
        },
      },
    },
  },
}

/**
 * Strip the `timeout` parameter from a host `ask_user_question` schema when
 * backed by blocking `ctx.userQuestions.ask`: DSH 0.2.2+'s timed mode returns
 * `{ pending: true }` on timeout, which an external MCP caller cannot resume.
 */
export function sanitizeAskUserSchema(
  schema?: { name: string; description: string; parameters: Record<string, unknown> },
): { name: string; description: string; parameters: Record<string, unknown> } {
  if (!schema) return ASK_USER_QUESTION_SCHEMA
  const params = schema.parameters ?? {}
  const props = params.properties
  if (!props || typeof props !== 'object' || Array.isArray(props) || !('timeout' in props)) {
    return schema
  }
  const { timeout: _omit, ...restProps } = props as Record<string, unknown>
  const req = Array.isArray(params.required)
    ? params.required.filter((k) => k !== 'timeout')
    : undefined
  return {
    name: schema.name,
    description: schema.description || ASK_USER_QUESTION_SCHEMA.description,
    parameters: {
      ...params,
      properties: restProps,
      ...(req !== undefined ? { required: req } : {}),
    },
  }
}

/**
 * Project MCP tool schemas with `ask_user_question` sanitized (or synthesized
 * when `ctx.userQuestions` is mounted and `allows('ask_user_question')` permits it).
 */
export function projectMcpAskSchemas<T extends { name: string; description: string; parameters: Record<string, unknown> }>(
  schemas: readonly T[],
  canAskDirect: boolean,
  admitSynthesized: boolean,
): Array<T | typeof ASK_USER_QUESTION_SCHEMA> {
  if (!canAskDirect) return [...schemas]
  let sawAsk = false
  const mapped = schemas.map((s) => {
    if (s.name !== ASK_USER_QUESTION_TOOL_NAME) return s
    sawAsk = true
    return sanitizeAskUserSchema(s)
  })
  if (!sawAsk && admitSynthesized) mapped.push(ASK_USER_QUESTION_SCHEMA)
  return mapped
}

function parseMaybeJsonArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) return parsed
    } catch {
      return []
    }
  }
  return []
}

function normalizeOptions(raw: unknown): DshQuestionOption[] | undefined {
  const arr = parseMaybeJsonArray(raw)
  if (arr.length === 0) return undefined
  const out: DshQuestionOption[] = []
  for (const entry of arr) {
    if (typeof entry === 'string') {
      const label = entry.trim()
      if (label !== '') out.push({ label })
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const rec = entry as { label?: unknown; value?: unknown; text?: unknown; description?: unknown }
      const rawLabel = typeof rec.label === 'string'
        ? rec.label
        : typeof rec.text === 'string'
          ? rec.text
          : typeof rec.value === 'string'
            ? rec.value
            : ''
      const label = rawLabel.trim()
      if (label === '') continue
      const desc = typeof rec.description === 'string' && rec.description.trim() !== ''
        ? rec.description.trim()
        : undefined
      out.push(desc !== undefined ? { label, description: desc } : { label })
    }
  }
  return out.length > 0 ? out : undefined
}

function uniqueId(rawId: unknown, idx: number, used: Set<string>): string {
  const base = typeof rawId === 'string' && rawId.trim() !== '' ? rawId.trim() : `q${idx + 1}`
  let id = base
  for (let suffix = 2; used.has(id); suffix++) id = `${base}_${suffix}`
  used.add(id)
  return id
}

/**
 * Normalize `agy`'s native `ask_question` arguments (`{ questions }` as array
 * or JSON string) into DSH `ctx.userQuestions.ask` items plus a clean card view
 * for transcript mirroring.
 */
export function normalizeAgyQuestions(rawQuestions: unknown): {
  dshQuestions: DshQuestionItem[]
  cardQuestions: NormalizedAgyQuestionView[]
} {
  const list = parseMaybeJsonArray(rawQuestions)
  const usedIds = new Set<string>()
  const dshQuestions: DshQuestionItem[] = []
  const cardQuestions: NormalizedAgyQuestionView[] = []
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const qText = typeof rec.question === 'string'
      ? rec.question.trim()
      : typeof rec.Question === 'string'
        ? rec.Question.trim()
        : typeof rec.prompt === 'string'
          ? rec.prompt.trim()
          : ''
    if (qText === '') continue
    const id = uniqueId(rec.id, dshQuestions.length, usedIds)
    const header = [rec.header, rec.Header, rec.title]
      .find((h): h is string => typeof h === 'string' && h.trim() !== '')
      ?.trim()
    const options = normalizeOptions(rec.options ?? rec.Options)
    const multi = rec.is_multi_select === true || rec.multi_select === true || rec.multiSelect === true
    dshQuestions.push({
      id,
      question: qText,
      ...(header !== undefined ? { header } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(multi ? { multiSelect: true } : {}),
    })
    cardQuestions.push({
      question: qText,
      options: (options ?? []).map((o) => o.label),
      is_multi_select: multi,
    })
  }
  return { dshQuestions, cardQuestions }
}

export function normalizeDshToolQuestions(rawArgs: unknown): DshQuestionItem[] {
  const obj = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? (rawArgs as Record<string, unknown>)
    : {}
  return normalizeAgyQuestions(obj.questions ?? obj.Questions).dshQuestions
}

/**
 * Format DSH's structured `AskUserQuestionAnswer` into `agy`'s native
 * `ask_question` output (`A1: <choice>\nA2: <choice>`).
 */
export function formatAgyAskQuestionAnswer(
  questions: readonly DshQuestionItem[],
  answer: DshQuestionAnswer,
): string {
  const byId = new Map<string, DshQuestionAnswerItem>()
  for (const item of answer.answers ?? []) {
    if (item && typeof item.id === 'string') byId.set(item.id, item)
  }
  const lines: string[] = []
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!
    const ans = byId.get(q.id) ?? answer.answers?.[i]
    const parts: string[] = []
    if (Array.isArray(ans?.selected)) {
      for (const s of ans.selected) {
        if (typeof s === 'string' && s.trim() !== '') parts.push(s.trim())
      }
    }
    if (typeof ans?.custom === 'string' && ans.custom.trim() !== '') {
      const custom = ans.custom.trim()
      if (!parts.includes(custom)) parts.push(custom)
    }
    const sep = parts.some((p) => p.includes(',')) ? '; ' : ', '
    const formatted = parts.length > 0 ? parts.join(sep) : '(skipped by user)'
    lines.push(`A${i + 1}: ${formatted}`)
  }
  return lines.join('\n')
}

/** Execute `ask_user_question` directly against `ctx.userQuestions.ask(...)`. */
export async function executeDshAskUserTool(
  svc: UserQuestionsServiceLike,
  agent: unknown,
  rawArgs: unknown,
  signal: AbortSignal,
): Promise<{ answers: Array<{ id: string; selected: string[]; custom?: string }> }> {
  const questions = normalizeDshToolQuestions(rawArgs)
  if (questions.length === 0) {
    throw new Error('ask_user_question requires at least one question')
  }
  const result = await svc.ask({
    questions,
    ...(agent !== undefined ? { agent } : {}),
    signal,
  })
  return {
    answers: (result.answers ?? []).map((a) => ({
      id: a.id,
      selected: Array.isArray(a.selected) ? [...a.selected] : [],
      ...(typeof a.custom === 'string' ? { custom: a.custom } : {}),
    })),
  }
}

function bearerMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

function bindAbort(req: IncomingMessage, res: ServerResponse): AbortController {
  const controller = new AbortController()
  const abortIfOpen = (): void => {
    if (!res.writableEnded) controller.abort()
  }
  req.once('aborted', abortIfOpen)
  res.once('close', abortIfOpen)
  return controller
}

export async function handleAskQuestionRequest(opts: {
  req: IncomingMessage
  res: ServerResponse
  maxBodyBytes?: number
  askEnabled: boolean
  userQuestions: () => UserQuestionsServiceLike | undefined
  resolveCallerAgent: (sessionHeader: string) => Promise<unknown>
  onInteractiveWait?: (sessionId: string, active: boolean) => void
  onAskQuestionSettled?: (sessionId: string, info: AskQuestionSettledInfo) => void
  log?: (msg: string) => void
}): Promise<void> {
  const { req, res } = opts
  if (!opts.askEnabled) {
    sendJson(res, 403, { ok: false, error: 'ask_question bridge disabled' })
    return
  }
  const body = await readJsonBody(req, { maxBytes: opts.maxBodyBytes ?? ASK_MAX_BODY_BYTES })
  if (body.tooLarge) {
    sendJson(res, 413, { ok: false, error: 'request body too large' })
    return
  }
  if (body.invalid) {
    sendJson(res, 400, { ok: false, error: 'invalid JSON' })
    return
  }
  const parsed = body.value as {
    questions?: unknown
    args?: Record<string, unknown>
    conversationId?: unknown
    rootConversationId?: unknown
    stepIdx?: unknown
  }
  const convId = typeof parsed.conversationId === 'string' ? parsed.conversationId : ''
  const rootConvId = typeof parsed.rootConversationId === 'string' ? parsed.rootConversationId : ''
  const startedAt = Date.now()
  const audit = (outcome: string): void => {
    try { opts.log?.('ask_question hook [' + outcome + '] ' + (Date.now() - startedAt) + 'ms') } catch { /* ignore */ }
  }
  if (convId !== '' && rootConvId !== '' && convId !== rootConvId) {
    audit('skipped: agy subagent caller')
    sendJson(res, 200, { ok: false, error: 'subagent cannot prompt user' })
    return
  }
  const uq = opts.userQuestions()
  if (!uq) {
    audit('unavailable: no userQuestions service')
    sendJson(res, 503, { ok: false, error: 'userQuestions service unavailable' })
    return
  }
  const rawQuestions = parsed.questions ?? parsed.args?.questions ?? parsed.args?.Questions
  const { dshQuestions, cardQuestions } = normalizeAgyQuestions(rawQuestions)
  if (dshQuestions.length === 0) {
    audit('rejected: empty questions')
    sendJson(res, 400, { ok: false, error: 'ask_question requires at least one question' })
    return
  }
  const sessionHeader = String(req.headers['x-dsh-session'] ?? '')
  const controller = bindAbort(req, res)
  try {
    const agent = await opts.resolveCallerAgent(sessionHeader)
    opts.onInteractiveWait?.(sessionHeader, true)
    let answer: DshQuestionAnswer
    try {
      answer = await uq.ask({
        questions: dshQuestions,
        ...(agent !== undefined ? { agent } : {}),
        signal: controller.signal,
      })
    } finally {
      opts.onInteractiveWait?.(sessionHeader, false)
    }
    const overwriteResult = formatAgyAskQuestionAnswer(dshQuestions, answer)
    const stepIdx = typeof parsed.stepIdx === 'number' && Number.isFinite(parsed.stepIdx)
      ? parsed.stepIdx
      : undefined
    opts.onAskQuestionSettled?.(sessionHeader, {
      ...(convId !== '' ? { conversationId: convId } : {}),
      ...(stepIdx !== undefined ? { stepIdx } : {}),
      questions: cardQuestions,
      output: overwriteResult,
    })
    audit('ok caller=' + (agent === undefined ? 'none' : 'agent'))
    sendJson(res, 200, { ok: true, overwriteResult })
  } catch (e) {
    audit('failed: ' + String(e).slice(0, 200))
    sendJson(res, 200, { ok: false, error: String(e) })
  }
}

export function startAskQuestionBridge(opts: {
  bridgeScript: string
  askEnabled?: () => boolean
  userQuestions: () => UserQuestionsServiceLike | undefined
  resolveAgent?: (sessionId: string) => unknown | Promise<unknown>
  onInteractiveWait?: (sessionId: string, active: boolean) => void
  onAskQuestionSettled?: (sessionId: string, info: AskQuestionSettledInfo) => void
  log?: (msg: string) => void
  maxBodyBytes?: number
}): Promise<AskBridgeEndpoint> {
  const token = randomBytes(24).toString('hex')
  const resolveCallerAgent = async (sessionHeader: string): Promise<unknown> => {
    const lookup = async (id: string): Promise<unknown> =>
      id === '' ? undefined : await Promise.resolve(opts.resolveAgent?.(id))
    const direct = await lookup(sessionHeader)
    if (direct !== undefined || sessionHeader === '' || sessionHeader.startsWith('session-')) return direct
    return lookup('session-' + sessionHeader)
  }
  const server: Server = createServer((req, res) => {
    void (async () => {
      const auth = String(req.headers['authorization'] ?? '')
      if (!bearerMatches(auth, 'Bearer ' + token)) {
        sendJson(res, 401, { error: 'unauthorized' })
        return
      }
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      if (req.method === 'POST' && pathname === '/ask-question') {
        await handleAskQuestionRequest({
          req,
          res,
          ...(opts.maxBodyBytes !== undefined ? { maxBodyBytes: opts.maxBodyBytes } : {}),
          askEnabled: opts.askEnabled ? opts.askEnabled() : true,
          userQuestions: opts.userQuestions,
          resolveCallerAgent,
          ...(opts.onInteractiveWait ? { onInteractiveWait: opts.onInteractiveWait } : {}),
          ...(opts.onAskQuestionSettled ? { onAskQuestionSettled: opts.onAskQuestionSettled } : {}),
          ...(opts.log ? { log: opts.log } : {}),
        })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    })().catch(() => {
      try { sendJson(res, 500, { error: 'internal' }) } catch { /* closed */ }
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.unref()
      const addr = server.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      resolve({
        bridgeScript: opts.bridgeScript,
        token,
        url: 'http://127.0.0.1:' + port,
        port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}
