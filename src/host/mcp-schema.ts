/**
 * [INPUT]: DSH tool schemas, AGY capabilities, and preload limits.
 * [OUTPUT]: Full sanitized schemas with bounded eager hints on lazy-capable AGY; a bounded toolbox on legacy AGY.
 * [POS]: Schema preparation for the reverse bridge. See .spec/security-hardening.md.
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import {
  DEFAULT_EAGER_MCP_TOKEN_BUDGET as AGY_MCP_EAGER_TOKEN_BUDGET,
  DEFAULT_MCP_TOKEN_BUDGET as AGY_MCP_SAFE_TOKEN_BUDGET,
  MAX_EAGER_MCP_UTF8_BYTES,
  estimateMcpToolsTokens,
  fitMcpEagerTools,
  fitMcpToolboxOverflow,
  formatMcpToolNames,
  isDefaultEagerMcpTool,
  logMcpDiagnostic,
} from './mcp-toolbox.ts'

export interface McpToolDef {
  name: string
  dshName: string
  description: string
  inputSchema: Record<string, unknown>
  _meta?: Record<string, unknown>
}

const AGY_ALWAYS_LOAD_KEY = 'antigravity/alwaysLoad'

export interface McpToolReport {
  mode: 'modern' | 'legacy'
  total: number
  eager: string[]
  lazy: string[]
  pruned: string[]
  budget: number
}

export const AGY_ALWAYS_LOAD_META: Readonly<Record<string, boolean>> = {
  [AGY_ALWAYS_LOAD_KEY]: true,
}

const RE2_UNSUPPORTED_RE = /\(\?[=!<]|(^|[^\\])(?:\\\\)*\\[1-9]/

/**
 * Translate a JS regex pattern into Go RE2 syntax, or downgrade unsupported
 * features (lookarounds, backreferences) into a description note so `agy`
 * never aborts in "building toolbox".
 */
export function sanitizeRe2Pattern(raw: string): { pattern?: string; note?: string } {
  if (raw === '') return {}
  // Decode UTF-16 surrogate pairs `\uD800-\uDBFF\uDC00-\uDFFF` -> `\x{CODEPOINT}`
  let converted = raw.replace(
    /\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})/g,
    (_m, hiHex: string, loHex: string) => {
      const hi = Number.parseInt(hiHex, 16)
      const lo = Number.parseInt(loHex, 16)
      const cp = 0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00)
      return `\\x{${cp.toString(16).toUpperCase()}}`
    },
  )
  // Convert remaining BMP `\uXXXX` escapes to Go RE2 `\x{XXXX}`
  converted = converted.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => `\\x{${hex.toUpperCase()}}`)
  // Convert ES2015 `\u{XXXX}` to Go RE2 `\x{XXXX}`
  converted = converted.replace(/\\u\{([0-9a-fA-F]+)\}/g, (_m, hex: string) => `\\x{${hex.toUpperCase()}}`)

  if (RE2_UNSUPPORTED_RE.test(converted)) {
    return { note: `Pattern: /${raw}/` }
  }
  return { pattern: converted }
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function resolveRef(
  ref: string,
  rootDefs: Record<string, unknown>,
  seen: ReadonlySet<string>,
): Record<string, unknown> | null {
  if (seen.has(ref)) return null
  const m = ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/)
  if (!m?.[1]) return null
  const key = m[1].replace(/~1/g, '/').replace(/~0/g, '~')
  const target = rootDefs[key]
  return isPlainObj(target) ? target : null
}

function mergeObjects(base: Record<string, unknown>, extra: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base, ...extra }
  if (isPlainObj(base.properties) && isPlainObj(extra.properties)) {
    out.properties = { ...base.properties, ...extra.properties }
  }
  if (Array.isArray(base.required) || Array.isArray(extra.required)) {
    const req = new Set<string>([
      ...(Array.isArray(base.required) ? base.required.filter((x): x is string => typeof x === 'string') : []),
      ...(Array.isArray(extra.required) ? extra.required.filter((x): x is string => typeof x === 'string') : []),
    ])
    if (req.size > 0) out.required = [...req]
  }
  return out
}

function sanitizeNode(
  node: Record<string, unknown>,
  rootDefs: Record<string, unknown>,
  seenRefs: ReadonlySet<string>,
  depth: number,
): Record<string, unknown> {
  if (depth > 16) return { type: 'object' }
  let current: Record<string, unknown> = { ...node }

  if (typeof current.$ref === 'string') {
    const ref = current.$ref
    const resolved = resolveRef(ref, rootDefs, seenRefs)
    delete current.$ref
    if (resolved) {
      const nextSeen = new Set(seenRefs)
      nextSeen.add(ref)
      current = mergeObjects(sanitizeNode(resolved, rootDefs, nextSeen, depth + 1), current)
    }
  }

  if (Array.isArray(current.allOf)) {
    const branches = current.allOf
    delete current.allOf
    for (const b of branches) {
      if (isPlainObj(b)) {
        current = mergeObjects(current, sanitizeNode(b, rootDefs, seenRefs, depth + 1))
      }
    }
  }

  for (const unionKey of ['anyOf', 'oneOf'] as const) {
    if (Array.isArray(current[unionKey])) {
      const branches = (current[unionKey] as unknown[]).filter(isPlainObj)
      delete current[unionKey]
      const nonNull = branches.filter((b) => b.type !== 'null')
      if (nonNull.length === 1) {
        current = mergeObjects(sanitizeNode(nonNull[0]!, rootDefs, seenRefs, depth + 1), current)
      } else if (nonNull.length > 1) {
        let merged: Record<string, unknown> = {}
        const enumVals: unknown[] = []
        let allEnum = true
        for (const b of nonNull) {
          const clean = sanitizeNode(b, rootDefs, seenRefs, depth + 1)
          if (Array.isArray(clean.enum)) enumVals.push(...clean.enum)
          else allEnum = false
          merged = mergeObjects(merged, clean)
        }
        if (allEnum && enumVals.length > 0) merged.enum = [...new Set(enumVals)]
        current = mergeObjects(merged, current)
      }
    }
  }

  // Strip JSON Schema meta-keywords that waste token budget or confuse Go validators
  delete current.$schema
  delete current.$id
  delete current.$comment
  delete current.examples
  delete current.$defs
  delete current.definitions

  // Nullable/union type array: preserve `array` when paired with `items`, `object`
  // when paired with `properties`, otherwise fall back to the first non-null type.
  if (Array.isArray(current.type)) {
    const nonNull = current.type.filter((t): t is string => typeof t === 'string' && t !== 'null')
    if (current.items !== undefined && nonNull.includes('array')) {
      current.type = 'array'
    } else if (current.properties !== undefined && nonNull.includes('object')) {
      current.type = 'object'
    } else {
      current.type = nonNull[0] ?? 'string'
    }
  }

  // `const` -> single-value `enum`
  if ('const' in current) {
    if (current.enum === undefined) current.enum = [current.const]
    delete current.const
  }

  // Gemini rejects empty-string (and null) enum members with
  // `400 INVALID_ARGUMENT ... enum[N]: cannot be empty`, failing the whole
  // GenerateContentRequest even when the tool is never called. Drop them.
  if (Array.isArray(current.enum)) {
    current.enum = current.enum.filter((v) => v !== '' && v !== null)
  }

  // Drop empty `enum: []`
  if (Array.isArray(current.enum) && current.enum.length === 0) {
    delete current.enum
  }

  // Go RE2 pattern sanitization
  if (typeof current.pattern === 'string') {
    const checked = sanitizeRe2Pattern(current.pattern)
    if (checked.pattern !== undefined) {
      current.pattern = checked.pattern
    } else {
      delete current.pattern
      if (checked.note) {
        const prevDesc = typeof current.description === 'string' ? current.description.trim() : ''
        current.description = prevDesc ? `${prevDesc} (${checked.note})` : checked.note
      }
    }
  }

  // Recurse into object properties
  if (isPlainObj(current.properties)) {
    const nextProps: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(current.properties)) {
      nextProps[k] = isPlainObj(v) ? sanitizeNode(v, rootDefs, seenRefs, depth + 1) : v
    }
    current.properties = nextProps
  }

  // Ensure arrays always define a non-empty `items` schema, and coerce
  // schema nodes carrying `items` onto `type: "array"` so Gemini never sees
  // `{"type":"boolean","items":{}}` (issue #192).
  if (current.type === 'array' || current.items !== undefined) {
    if (current.type !== 'array') current.type = 'array'
    if (isPlainObj(current.items)) {
      const sanitizedItems = sanitizeNode(current.items, rootDefs, seenRefs, depth + 1)
      current.items = Object.keys(sanitizedItems).length === 0 ? { type: 'string' } : sanitizedItems
    } else {
      current.items = { type: 'string' }
    }
  }

  if (isPlainObj(current.additionalProperties)) {
    current.additionalProperties = sanitizeNode(current.additionalProperties, rootDefs, seenRefs, depth + 1)
  }

  return current
}

/**
 * Every path in `node` where a node claims `type: "array"` but carries no
 * `items`. Empty means the schema is safe to hand to Google's validator.
 *
 * Exported for the bridge self-check and for tests: Gemini rejects the WHOLE
 * request (`GenerateContentRequest.tools[0].function_declarations[N].parameters
 * .properties[args].items: missing field`) when a single declaration is
 * malformed, so "one bad tool kills the turn" is the failure mode to prevent.
 */
/**
 * JSON Schema keywords whose value is a map of `{ propertyOrDefName -> subschema }`,
 * NOT a schema node itself. Walking these maps as schema nodes corrupts any tool
 * defining a parameter literally named `items` (setting `properties.type = 'array'`).
 */
const SCHEMA_MAP_KEYS = new Set(['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas'])

export function findArraysMissingItems(node: unknown, path = ''): string[] {
  const out: string[] = []
  const walk = (value: unknown, at: string, depth: number, isSchemaMap: boolean): void => {
    if (depth > 40 || value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${at}[${i}]`, depth + 1, false))
      return
    }
    const rec = value as Record<string, unknown>
    if (!isSchemaMap && rec.type === 'array' && rec.items === undefined) out.push(at === '' ? '(root)' : at)
    for (const [k, v] of Object.entries(rec)) {
      walk(v, at === '' ? k : `${at}.${k}`, depth + 1, !isSchemaMap && SCHEMA_MAP_KEYS.has(k))
    }
  }
  walk(node, path, 0, false)
  return out
}

/**
 * Last-line normalization: fill `items` for every array node, wherever it hides
 * (inside `anyOf` branches, `$ref` targets, `additionalProperties`…). Applied
 * AFTER `sanitizeMcpSchema` so no future sanitizer change can let a malformed
 * array escape the bridge.
 */
export function enforceArrayItems<T>(node: T): T {
  const walk = (value: unknown, depth: number, isSchemaMap: boolean): void => {
    if (depth > 40 || value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1, false)
      return
    }
    const rec = value as Record<string, unknown>
    if (!isSchemaMap) {
      if (rec.items !== undefined) {
        if (rec.type !== 'array') rec.type = 'array'
        if (!isPlainObj(rec.items) || Object.keys(rec.items).length === 0) rec.items = { type: 'string' }
      } else if (rec.type === 'array') {
        rec.items = { type: 'string' }
      }
    }
    for (const [k, v] of Object.entries(rec)) {
      walk(v, depth + 1, !isSchemaMap && SCHEMA_MAP_KEYS.has(k))
    }
  }
  walk(node, 0, false)
  return node
}

/** Sanitize a single tool's JSON Schema for agy Go/RE2 compatibility. */
export function sanitizeMcpSchema(raw: Record<string, unknown>): Record<string, unknown> {
  const defs: Record<string, unknown> = {
    ...(isPlainObj(raw.definitions) ? raw.definitions : {}),
    ...(isPlainObj(raw.$defs) ? raw.$defs : {}),
  }
  const clean = sanitizeNode(raw, defs, new Set(), 0)
  if (clean.type === undefined) clean.type = 'object'
  return clean
}

// Token-budget estimation lives in mcp-toolbox.ts (metric-aware) and is
// re-exported below so existing importers keep working.
export {
  DEFAULT_EAGER_MCP_TOKEN_BUDGET as AGY_MCP_EAGER_TOKEN_BUDGET,
  DEFAULT_MCP_TOKEN_BUDGET as AGY_MCP_SAFE_TOKEN_BUDGET,
  estimateMcpToolsTokens,
} from './mcp-toolbox.ts'

const SCHEMA_CHILD_KEYS = new Set([
  'items', 'additionalItems', 'additionalProperties', 'propertyNames', 'contains', 'not',
  'if', 'then', 'else', 'unevaluatedItems', 'unevaluatedProperties',
])
const SCHEMA_LIST_KEYS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items'])

function stripSchemaProse(node: unknown, nestedDescriptions: boolean, depth: number): unknown {
  if (!isPlainObj(node) || depth > 40) return node
  const out: Record<string, unknown> = {}
  const stripChild = (child: unknown) => stripSchemaProse(child, nestedDescriptions, depth + 1)
  for (const [k, v] of Object.entries(node)) {
    if ((k === 'title' && !nestedDescriptions) || (nestedDescriptions && depth > 0 && (k === 'description' || k === 'title'))) continue
    if ((SCHEMA_MAP_KEYS.has(k) || k === 'dependencies') && isPlainObj(v)) {
      out[k] = Object.fromEntries(Object.entries(v).map(([name, schema]) => [name, stripChild(schema)]))
    } else if (SCHEMA_LIST_KEYS.has(k) && Array.isArray(v)) {
      out[k] = v.map(stripChild)
    } else if (SCHEMA_CHILD_KEYS.has(k)) {
      out[k] = stripChild(v)
    } else {
      out[k] = v
    }
  }
  return out
}

function stripTitles(node: unknown): unknown {
  return stripSchemaProse(node, false, 0)
}

function trimDescriptions(node: unknown, maxLen: number): unknown {
  if (!isPlainObj(node)) return node
  const out: Record<string, unknown> = { ...node }
  // Preserve contract-like descriptions on untyped/property-less objects slightly longer
  const isContractLeaf = !isPlainObj(out.properties) && (out.type === 'object' || out.type === undefined)
  const cap = isContractLeaf ? Math.max(maxLen, 120) : maxLen
  if (typeof out.description === 'string' && out.description.length > cap) {
    out.description = out.description.slice(0, Math.max(12, cap - 1)).trimEnd() + '…'
  }
  if (isPlainObj(out.properties)) {
    const nextProps: Record<string, unknown> = {}
    for (const [pk, pv] of Object.entries(out.properties)) {
      nextProps[pk] = trimDescriptions(pv, maxLen)
    }
    out.properties = nextProps
  }
  if (isPlainObj(out.items)) {
    out.items = trimDescriptions(out.items, maxLen)
  }
  return out
}

/**
 * Drop `description`/`title` from every NESTED schema node while keeping the
 * tool's own description and the top-level schema description (issue #215).
 *
 * A 194-tool SDK spends most of its bytes on per-property prose; the model still
 * gets each parameter's name, type, enum and `required`, plus the tool-level
 * description, so this stage recovers far more budget than trimming every
 * description to a stub — and it costs no tool (nothing is ever dropped).
 */
export function stripNestedDescriptions(node: unknown, depth = 0): unknown {
  return stripSchemaProse(node, true, depth)
}

/** Serialized UTF-8 byte length of one tool's name, description and schema as agy caches it. */
export function estimateToolWireBytes(tool: McpToolDef): number {
  return Buffer.byteLength(
    JSON.stringify({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }),
    'utf8',
  )
}

function deferMcpTool(tool: McpToolDef): McpToolDef {
  const { _meta, ...restTool } = tool
  const { [AGY_ALWAYS_LOAD_KEY]: _alwaysLoad, ...restMeta } = _meta ?? {}
  return Object.keys(restMeta).length > 0 ? { ...restTool, _meta: restMeta } : restTool
}

function lightenMcpTools(tools: McpToolDef[], maxTokens: number): McpToolDef[] {
  if (estimateMcpToolsTokens(tools) <= maxTokens) return tools

  // Stage 1: strip `title` fields across schemas
  tools = tools.map((t) => ({ ...t, inputSchema: stripTitles(t.inputSchema) as Record<string, unknown> }))
  if (estimateMcpToolsTokens(tools) <= maxTokens) return tools

  // Stage 1b: drop nested property prose, keep the tool + top-level descriptions
  // (issue #215). Recovers much more than stubbing every description, and the
  // parameters keep their names, types, enums and `required`.
  return tools.map((t) => ({ ...t, inputSchema: stripNestedDescriptions(t.inputSchema) as Record<string, unknown> }))
}

function compressMcpTools(tools: McpToolDef[], maxTokens: number): McpToolDef[] {
  tools = lightenMcpTools(tools, maxTokens)
  // Stage 2: progressive description trimming (never drops any tool!)
  const caps = [320, 180, 100, 60, 32]
  for (const cap of caps) {
    if (estimateMcpToolsTokens(tools) <= maxTokens) return tools
    tools = tools.map((t) => ({
      ...t,
      description: t.description.length > cap ? t.description.slice(0, cap - 1).trimEnd() + '…' : t.description,
      inputSchema: trimDescriptions(t.inputSchema, cap) as Record<string, unknown>,
    }))
  }

  return tools
}

/** Budget eager declarations for modern AGY and the full toolbox for older AGY. */
export function prepareMcpTools(
  rawTools: readonly McpToolDef[],
  maxTokens?: number,
  alwaysLoadMaxBytes = 0,
  log?: (message: string) => void,
  lazyMcpTools = false,
  eagerTools: readonly string[] = [],
  report?: (report: McpToolReport) => void,
): McpToolDef[] {
  const budget = maxTokens ?? (lazyMcpTools ? AGY_MCP_EAGER_TOKEN_BUDGET : AGY_MCP_SAFE_TOKEN_BUDGET)
  const cap = Number.isFinite(alwaysLoadMaxBytes) && alwaysLoadMaxBytes > 0 ? Math.floor(alwaysLoadMaxBytes) : 0
  const pinned = new Set(eagerTools.map(name => name.trim()).filter(Boolean))
  const nameOf = (tool: McpToolDef): string => tool.dshName || tool.name
  const catalog = rawTools.map((rawTool) => {
    const tool = {
      ...rawTool,
      // Gemini rejects the whole request if an array is missing `items`.
      inputSchema: enforceArrayItems(sanitizeMcpSchema(rawTool.inputSchema)),
    }
    if (!lazyMcpTools || pinned.has(nameOf(tool)) || isDefaultEagerMcpTool(tool)) tool._meta = { ...AGY_ALWAYS_LOAD_META, ...rawTool._meta }
    return cap > 0 && tool._meta?.[AGY_ALWAYS_LOAD_KEY] === true && estimateToolWireBytes(tool) > cap ? deferMcpTool(tool) : tool
  })
  const eager = catalog.filter(tool => tool._meta?.[AGY_ALWAYS_LOAD_KEY] === true)
  let prepared: McpToolDef[]
  if (!lazyMcpTools) {
    if (eager.length === 0) {
      prepared = catalog
    } else {
      const fitted = new Map(fitMcpToolboxOverflow(compressMcpTools(eager, budget), budget, log, pinned)
        .map(tool => [tool.name, tool]))
      prepared = catalog.flatMap(tool => {
        if (tool._meta?.[AGY_ALWAYS_LOAD_KEY] !== true) return [tool]
        const kept = fitted.get(tool.name)
        return kept ? [kept] : []
      })
    }
  } else {
    const selected = new Set(fitMcpEagerTools(eager, budget, pinned))
    const missingPins = eager.filter(tool => pinned.has(nameOf(tool)) && !selected.has(tool)).map(nameOf)
    if (missingPins.length > 0) logMcpDiagnostic(log, `[mcp] eager pins did not fit: ${formatMcpToolNames(missingPins)}`)
    prepared = catalog.map(tool => tool._meta?.[AGY_ALWAYS_LOAD_KEY] === true && !selected.has(tool)
      ? deferMcpTool(tool)
      : tool)
  }

  const keptNames = new Set(prepared.map(nameOf))
  const snapshot: McpToolReport = {
    mode: lazyMcpTools ? 'modern' : 'legacy',
    total: catalog.length,
    eager: prepared.filter(tool => tool._meta?.[AGY_ALWAYS_LOAD_KEY] === true).map(nameOf),
    lazy: prepared.filter(tool => tool._meta?.[AGY_ALWAYS_LOAD_KEY] !== true).map(nameOf),
    pruned: catalog.map(nameOf).filter(name => !keptNames.has(name)),
    budget,
  }
  try { report?.(snapshot) } catch (err) { logMcpDiagnostic(log, `[mcp] tool report callback failed: ${String(err)}`) }
  logMcpDiagnostic(log, `[mcp] ${snapshot.mode} tool split: eager ${snapshot.eager.length} [${formatMcpToolNames(snapshot.eager)}]; lazy ${snapshot.lazy.length} [${formatMcpToolNames(snapshot.lazy)}]; pruned ${snapshot.pruned.length} [${formatMcpToolNames(snapshot.pruned)}]`)
  return prepared
}

/** Extract MCP-compatible content blocks (text + image) when a tool returns image blocks. */
export function extractMcpContentBlocks(
  result: unknown,
): Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> | undefined {
  if (result === null || result === undefined) return undefined
  const r = result as { content?: unknown }
  if (!Array.isArray(r.content)) return undefined
  const blocks: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = []
  let hasImage = false
  for (const b of r.content) {
    if (!b || typeof b !== 'object') continue
    const blk = b as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown; mediaType?: unknown }
    if (blk.type === 'text' && typeof blk.text === 'string') {
      blocks.push({ type: 'text', text: blk.text })
    } else if (blk.type === 'image' && typeof blk.data === 'string' && blk.data !== '') {
      const mimeType = typeof blk.mimeType === 'string' && blk.mimeType !== ''
        ? blk.mimeType
        : (typeof blk.mediaType === 'string' && blk.mediaType !== '' ? blk.mediaType : 'image/png')
      blocks.push({ type: 'image', data: blk.data, mimeType })
      hasImage = true
    }
  }
  return hasImage ? blocks : undefined
}
