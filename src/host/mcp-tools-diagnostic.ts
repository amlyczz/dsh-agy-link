// Read-only registry diagnostic for an UNBOUND MCP bridge (issue #403).
//
// `/tools` must stay byte-compatible for agy, so the diagnostic is additive and
// appears only in the `no-step-binding` answer. Nothing here executes a tool,
// mints a route or takes a lease: it reads the host registry's visible
// definitions for one scope and projects them exactly like the model-facing
// tool list.

/** Cap for the diagnostic payload; a huge host registry must not bloat /tools. */
export const MCP_TOOLS_DIAGNOSTIC_MAX_BYTES = 256 * 1024

/** Minimal structural view of the DSH tool registry (0.3.x `getAll`/`schemas`, future `definitions`). */
export interface ToolsRegistryLike {
  definitions?(scope?: unknown): ReadonlyArray<RegistryEntryLike>
  getAll?(scope?: unknown): ReadonlyArray<RegistryEntryLike>
  schemas?(scope?: unknown): ReadonlyArray<RegistryEntryLike>
}

interface RegistryEntryLike {
  name: string
  description?: string
  parameters?: unknown
}

export interface ToolsDiagnosticInput {
  svc: ToolsRegistryLike
  /** Resolved session id (or null) — an id string, never a live agent object. */
  session: string | null
  /** Bridge scope name from the live options. */
  scope: string
  /** Live allowlist (raw expression, empty = unrestricted). */
  allowlist: string
  /** Registry scope (the resolved agent); omitted = the global view. */
  registryScope?: unknown
}

function registryEntries(svc: ToolsRegistryLike, scope: unknown): ReadonlyArray<RegistryEntryLike> {
  if (typeof svc.definitions === 'function') return svc.definitions(scope)
  if (typeof svc.getAll === 'function') return svc.getAll(scope)
  if (typeof svc.schemas === 'function') return svc.schemas(scope)
  return []
}

function project(entry: RegistryEntryLike): { name: string; description: string; inputSchema: unknown } {
  return {
    name: entry.name,
    description: entry.description ?? '',
    inputSchema: { type: 'object', ...(entry.parameters !== null && typeof entry.parameters === 'object' ? entry.parameters : {}) },
  }
}

/** Build the diagnostic, shrinking `inputSchema`/entries until it fits the cap. */
export function buildToolsDiagnostic(input: ToolsDiagnosticInput): {
  session: string | null
  registry: { count: number; tools: ReadonlyArray<unknown>; truncated?: true }
  scope: string
  allowlist: string
} {
  let entries: ReadonlyArray<RegistryEntryLike> = []
  try {
    entries = registryEntries(input.svc, input.registryScope)
  } catch (err) {
    void err
  }
  const count = entries.length
  const base = { session: input.session, scope: input.scope, allowlist: input.allowlist }
  const fits = (tools: ReadonlyArray<unknown>, truncated = false): boolean => {
    const body = { ...base, registry: { count, tools, ...(truncated ? { truncated: true as const } : {}) } }
    return Buffer.byteLength(JSON.stringify(body), 'utf8') <= MCP_TOOLS_DIAGNOSTIC_MAX_BYTES
  }

  let tools: ReadonlyArray<unknown> = entries.map(project)
  if (fits(tools)) return { ...base, registry: { count, tools } }

  tools = entries.map((e) => ({ name: e.name, description: e.description ?? '' }))
  if (fits(tools)) return { ...base, registry: { count, tools } }

  const kept: unknown[] = []
  for (const tool of tools) {
    kept.push(tool)
    if (!fits(kept, true)) { kept.pop(); break }
  }
  return { ...base, registry: { count, tools: kept, truncated: true } }
}

/**
 * Assemble the diagnostic for an unbound `/tools` request. Session resolution
 * is read-only; any failure omits the diagnostic instead of failing the request.
 */
export async function buildUnboundToolsDiagnostic(input: {
  svc: ToolsRegistryLike
  scope: () => string
  allowlist: () => string
  sessionHeader: string
  resolveSessionAgent: () => Promise<unknown>
}): Promise<ReturnType<typeof buildToolsDiagnostic> | undefined> {
  try {
    const agent = await input.resolveSessionAgent()
    const agentId = (agent as { id?: unknown } | undefined)?.id
    return buildToolsDiagnostic({
      svc: input.svc,
      session: typeof agentId === 'string' && agentId !== '' ? agentId : (input.sessionHeader !== '' ? input.sessionHeader : null),
      scope: input.scope(),
      allowlist: input.allowlist(),
      registryScope: agent,
    })
  } catch (err) {
    void err
    return undefined
  }
}
