// Plugin-owned session records (never model-visible, never part of the agy text
// stream). Extracted from services.ts to keep that file inside the size budget.

export const ACP_REPORT_RECORD_TYPE = 'plugin:agy-link/acp-report'
export const ACP_NOTICE_RECORD_TYPE = 'plugin:agy-link/acp-notice'

const APPEND_PLUGIN_RECORD_SPECS = [
  '@deepseek-ai/dsh-session-store',
  '@deepseek-ai/dsh-session',
] as const

export interface SessionRecordsDeps {
  /** Resolve a DSH session by id; the host may expose it through ctx or ctx.sessions. */
  session(id: string): { append?: (type: string, data: unknown) => { seq?: number } | number } | undefined
  log(msg: string): void
  /** Optional dynamic-import override for unit tests. */
  importModule?: (specifier: string) => Promise<unknown>
}

type AppendPluginRecord = (session: unknown, type: string, data: unknown) => number | { seq?: number }

export interface SessionRecords {
  /**
   * Persist one plugin-owned record. Returns the record seq, or null when the
   * host cannot write records at all — callers must then fall back to a
   * followup wake.
   */
  appendRecordTo(sessionId: string, type: string, data: unknown, what: string): Promise<number | null>
  /** Convenience wrapper for the records the ACP channel writes itself. */
  appendPluginRecordTo(sessionId: string, type: string, data: unknown): Promise<number | null>
  /** Best-effort user-visible ACP notice; never throws into the run path. */
  appendAcpNotice(sessionKey: string, notice: { kind: string; text: string }): void
}

export function createSessionRecords(deps: SessionRecordsDeps): SessionRecords {
  const loader = deps.importModule ?? ((spec: string) => import(spec))
  let appendPluginRecordPromise: Promise<AppendPluginRecord | null> | null = null
  const loadAppendPluginRecord = (): Promise<AppendPluginRecord | null> => {
    if (appendPluginRecordPromise === null) {
      appendPluginRecordPromise = (async () => {
        const errors: string[] = []
        for (const spec of APPEND_PLUGIN_RECORD_SPECS) {
          try {
            const mod = (await loader(spec)) as { appendPluginRecord?: AppendPluginRecord } | null | undefined
            if (typeof mod?.appendPluginRecord === 'function') return mod.appendPluginRecord
            errors.push(spec + ': missing appendPluginRecord')
          } catch (e) {
            errors.push(spec + ': ' + String(e))
          }
        }
        deps.log('plugin session records unavailable (' + errors.join('; ') + ')')
        return null
      })()
    }
    return appendPluginRecordPromise
  }

  const appendRecordTo = async (sessionId: string, type: string, data: unknown, what: string): Promise<number | null> => {
    const session = deps.session(sessionId)
    if (session === undefined) return null
    const append = await loadAppendPluginRecord()
    if (append === null) {
      // Issue #188: never fall back to session.append(type, data) without
      // `ignorable: true`, or DSH refuses to reload the entire session log.
      deps.log('failed to ' + what + ' ' + type + ': appendPluginRecord unavailable')
      return null
    }
    try {
      const res = append(session, type, data)
      if (typeof res === 'number') return res
      if (res !== null && typeof res === 'object' && typeof res.seq === 'number') return res.seq
    } catch (e) {
      deps.log('failed to ' + what + ' ' + type + ' via appendPluginRecord: ' + String(e))
    }
    return null
  }

  const appendPluginRecordTo = (sessionId: string, type: string, data: unknown): Promise<number | null> =>
    appendRecordTo(sessionId, type, data, 'append')

  const appendAcpNotice = (sessionKey: string, notice: { kind: string; text: string }): void => {
    if (sessionKey === '') return
    void appendRecordTo(sessionKey, ACP_NOTICE_RECORD_TYPE, { ...notice, at: Date.now() }, 'append').catch(() => null)
  }

  return { appendRecordTo, appendPluginRecordTo, appendAcpNotice }
}
