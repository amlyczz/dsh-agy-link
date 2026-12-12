import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  AGY_ALWAYS_LOAD_META,
  AGY_MCP_EAGER_TOKEN_BUDGET,
  AGY_MCP_SAFE_TOKEN_BUDGET,
  enforceArrayItems,
  estimateMcpToolsTokens,
  estimateToolWireBytes,
  extractMcpContentBlocks,
  findArraysMissingItems,
  prepareMcpTools,
  sanitizeMcpSchema,
  sanitizeRe2Pattern,
  type McpToolDef,
  type McpToolReport,
} from '../../src/host/mcp-schema.ts'

describe('Slice 4: Reverse MCP Bridge 4x hardening', () => {
  it('converts JS \\uXXXX, \\u{...} and UTF-16 surrogate pairs to Go RE2 syntax', () => {
    assert.deepEqual(sanitizeRe2Pattern('^[\\u4e00-\\u9fff]+$'), {
      pattern: '^[\\x{4E00}-\\x{9FFF}]+$',
    })
    // Surrogate pair for U+1F600 (😀): \uD83D\uDE00
    assert.deepEqual(sanitizeRe2Pattern('^\\uD83D\\uDE00$'), {
      pattern: '^\\x{1F600}$',
    })
    assert.deepEqual(sanitizeRe2Pattern('^\\u{1f680}+$'), {
      pattern: '^\\x{1F680}+$',
    })
  })

  it('downgrades lookarounds and backreferences into description notes instead of crashing RE2', () => {
    const lookahead = sanitizeRe2Pattern('^(?!admin)[a-z]+$')
    assert.equal(lookahead.pattern, undefined)
    assert.match(lookahead.note ?? '', /Pattern: \/\^\(\?!admin\)\[a-z\]\+\$\//)

    const backref = sanitizeRe2Pattern('^([a-z]+)-\\1$')
    assert.equal(backref.pattern, undefined)
    assert.match(backref.note ?? '', /Pattern:/)

    const schema = sanitizeMcpSchema({
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          description: 'Unique slug',
          pattern: '^(?!reserved)[a-z0-9-]+$',
        },
      },
    })
    const props = schema.properties as Record<string, Record<string, unknown>>
    const slug = props.slug
    assert.ok(slug)
    assert.equal(slug.pattern, undefined)
    assert.match(String(slug.description), /Unique slug/)
    assert.match(String(slug.description), /Pattern:/)
  })

  it('flattens $ref (with cyclic guard), allOf, nullable anyOf/oneOf, const, empty enum, and ensures array items', () => {
    const clean = sanitizeMcpSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $defs: {
        Tag: { type: 'string', enum: ['a', 'b'] },
        Node: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            child: { $ref: '#/$defs/Node' },
          },
        },
      },
      allOf: [
        { type: 'object', properties: { base: { const: 'v1' } }, required: ['base'] },
        {
          type: 'object',
          properties: {
            tag: { anyOf: [{ $ref: '#/$defs/Tag' }, { type: 'null' }] },
            node: { $ref: '#/$defs/Node' },
            itemsList: { type: 'array' },
            badEnum: { type: 'string', enum: [] },
            nullableType: { type: ['number', 'null'] },
          },
          required: ['tag'],
        },
      ],
      examples: [{ base: 'v1' }],
    })

    assert.equal('$schema' in clean, false)
    assert.equal('$defs' in clean, false)
    assert.equal('examples' in clean, false)
    assert.equal('allOf' in clean, false)
    assert.deepEqual(clean.required, ['base', 'tag'])

    const props = clean.properties as Record<string, Record<string, unknown>>
    const base = props.base
    const badEnum = props.badEnum
    const nullableType = props.nullableType
    const node = props.node
    assert.ok(base && badEnum && nullableType && node)
    assert.deepEqual(base.enum, ['v1'])
    assert.equal('const' in base, false)
    assert.deepEqual(props.tag, { type: 'string', enum: ['a', 'b'] })
    assert.deepEqual(props.itemsList, { type: 'array', items: { type: 'string' } })
    assert.equal('enum' in badEnum, false)
    assert.equal(nullableType.type, 'number')
    const nodeProps = node.properties as Record<string, Record<string, unknown>>
    assert.equal(nodeProps.id?.type, 'string')
  })

  it('legacy AGY trims verbose core schemas to keep them eager within the token budget', () => {
    const hugeDesc = 'Detailed tool documentation explaining every single edge case and parameter. '.repeat(40)
    const raw: McpToolDef[] = Array.from({ length: 40 }, (_, i) => ({
      name: `tool_${i}`,
      dshName: `team_task_${i}`,
      description: hugeDesc,
      inputSchema: {
        type: 'object',
        title: `Tool${i}Input`,
        properties: {
          query: { type: 'string', title: 'QueryTitle', description: hugeDesc },
          limit: { type: 'number', title: 'LimitTitle', description: hugeDesc },
        },
      },
    }))

    assert.ok(estimateMcpToolsTokens(raw) > AGY_MCP_SAFE_TOKEN_BUDGET)
    const prepared = prepareMcpTools(raw, AGY_MCP_SAFE_TOKEN_BUDGET, 0, undefined, false)
    assert.equal(prepared.length, raw.length)
    assert.ok(estimateMcpToolsTokens(prepared) <= AGY_MCP_SAFE_TOKEN_BUDGET)
    for (const t of prepared) {
      assert.deepEqual(t._meta, AGY_ALWAYS_LOAD_META)
      assert.equal('title' in t.inputSchema, false)
    }
  })

  it('legacy AGY issue #215: stage 1b drops nested property prose but keeps names, types, enums, required and the tool/top-level descriptions', () => {
    const prose = 'Per-parameter documentation that goes on for a while and explains every nuance of this field. '.repeat(6)
    // Tool descriptions are modest; the bulk is per-property prose, so stage 1b
    // (not the description-stubbing stage 2) is what must bring it under budget.
    const raw: McpToolDef[] = Array.from({ length: 60 }, (_, i) => ({
      name: `tool_${i}`,
      dshName: `team_task_${i}`,
      description: `Tool ${i}: does a focused thing.`,
      inputSchema: {
        type: 'object',
        description: `Input for tool ${i}.`,
        properties: {
          query: { type: 'string', description: prose, minLength: 1 },
          mode: { type: 'string', enum: ['fast', 'slow'], description: prose },
          options: {
            type: 'object',
            description: prose,
            properties: { depth: { type: 'number', description: prose, default: 1 } },
            required: ['depth'],
          },
        },
        required: ['query'],
      },
    }))
    assert.ok(estimateMcpToolsTokens(raw) > AGY_MCP_SAFE_TOKEN_BUDGET, 'fixture must start over budget')
    const prepared = prepareMcpTools(raw, AGY_MCP_SAFE_TOKEN_BUDGET, 0, undefined, false)
    assert.equal(prepared.length, raw.length, 'no tool is ever dropped')
    assert.ok(estimateMcpToolsTokens(prepared) <= AGY_MCP_SAFE_TOKEN_BUDGET)
    const first = prepared[0]!
    assert.equal(first.description, 'Tool 0: does a focused thing.', 'stage 2 never ran: tool descriptions are intact')
    assert.equal(first.inputSchema.description, 'Input for tool 0.', 'top-level schema description survives')
    assert.equal((first.inputSchema.required as string[] | undefined)?.[0], 'query')
    const props = first.inputSchema.properties as Record<string, Record<string, unknown>>
    assert.deepEqual(Object.keys(props).sort(), ['mode', 'options', 'query'])
    assert.equal(props.query?.type, 'string')
    assert.equal(props.query?.minLength, 1)
    assert.equal('description' in props.query!, false, 'nested prose is gone')
    assert.deepEqual(props.mode?.enum, ['fast', 'slow'])
    assert.deepEqual(props.options?.required, ['depth'])
    assert.equal((props.options?.properties as Record<string, Record<string, unknown>>).depth?.default, 1)
    assert.equal('description' in (props.options?.properties as Record<string, Record<string, unknown>>).depth!, false)
  })

  it('keeps an oversized core schema callable when it cannot be preloaded', () => {
    const tool: McpToolDef = {
      name: 'read',
      dshName: 'read',
      description: 'Read a file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      _meta: { customFlag: 'keep-me' },
    }
    const logger = () => { throw new Error('logger down') }
    assert.deepEqual(prepareMcpTools([tool], 20, 0, logger, true), [tool])
  })

  it('defaults preload by original DSH name and honors explicit metadata and the byte cap', () => {
    const external: McpToolDef = {
      name: 'projected_search', dshName: 'mcp__gefei__search', description: 'Search documents',
      inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Terms to search' } } },
      _meta: { customFlag: 'preserve' },
    }
    const eagerExternal = { ...external, name: 'projected_find', dshName: 'mcp__gefei__find',
      _meta: { ...external._meta, ...AGY_ALWAYS_LOAD_META } }
    const lazyNative = { ...external, name: 'projected_search_local', dshName: 'tool_search',
      _meta: { 'antigravity/alwaysLoad': false } }
    const eagerNative = { ...external, name: 'mcp__projected__local', dshName: 'grep' }
    const prepared = prepareMcpTools([external, eagerExternal, lazyNative, eagerNative], undefined, 0, undefined, true)
    assert.deepEqual(prepared, [external, eagerExternal, lazyNative, {
      ...eagerNative, _meta: { ...AGY_ALWAYS_LOAD_META, ...eagerNative._meta },
    }])
    const [capped] = prepareMcpTools([eagerExternal], AGY_MCP_SAFE_TOKEN_BUDGET, estimateToolWireBytes(eagerExternal) - 1, undefined, true)
    assert.deepEqual(capped, { ...eagerExternal, _meta: external._meta })
  })

  it('caps explicit alwaysLoad tools to the AGY 1.5.26+ eager budget and defers overflow intact', () => {
    const modeEntry: McpToolDef = {
      name: 'run_code', dshName: 'run_code', description: 'Run TS',
      inputSchema: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
    }
    const optedIn = Array.from({ length: 40 }, (_, i): McpToolDef => ({
      name: `ext_eager_${i}`, dshName: `mcp__ext__eager_${i}`,
      description: `Opted-in tool ${i} ` + 'x'.repeat(260),
      inputSchema: { type: 'object', properties: { payload: { type: 'string' } } },
      _meta: { ...AGY_ALWAYS_LOAD_META, tag: i },
    }))
    const prepared = prepareMcpTools([...optedIn, modeEntry], undefined, 0, undefined, true)
    const eager = prepared.filter(t => t._meta?.['antigravity/alwaysLoad'] === true)
    const deferred = prepared.filter(t => t._meta?.['antigravity/alwaysLoad'] !== true)
    assert.equal(prepared.length, 41)
    assert.ok(estimateMcpToolsTokens(eager) <= AGY_MCP_EAGER_TOKEN_BUDGET)
    assert.ok(eager.some(t => t.dshName === 'run_code'), 'mode entry point prioritized inside eager cap')
    assert.ok(deferred.length > 0, 'overflow tools demoted to lazy')
    for (const t of deferred) {
      assert.equal(typeof t._meta?.tag, 'number')
      assert.equal(t.description.includes('Opted-in tool'), true)
    }
  })

  it('keeps explicitly eager Chinese tools under the UTF-8 ceiling and demotes overflow losslessly', () => {
    const raw = Array.from({ length: 4 }, (_, i): McpToolDef => ({
      name: `zh_eager_${i}`, dshName: `mcp__notes__zh_eager_${i}`,
      description: '检索中文资料并返回匹配内容。'.repeat(44),
      inputSchema: { type: 'object', properties: { query: { type: 'string',
        description: '请输入中文检索关键词。'.repeat(15), enum: ['摘要', '全文'],
      } }, required: ['query'] },
      _meta: { ...AGY_ALWAYS_LOAD_META, tag: i },
    }))
    const serialized = JSON.stringify(raw)
    assert.ok(serialized.length < 5_500, 'UTF-16 code units would incorrectly admit all tools')
    assert.ok(Buffer.byteLength(serialized, 'utf8') > 5_580, 'fixture starts above the observed AGY threshold')

    for (const budget of [AGY_MCP_EAGER_TOKEN_BUDGET, AGY_MCP_SAFE_TOKEN_BUDGET]) {
      const prepared = prepareMcpTools(raw, budget, 0, undefined, true)
      const eager = prepared.filter(tool => tool._meta?.['antigravity/alwaysLoad'] === true)
      assert.ok(eager.length > 0 && eager.length < raw.length)
      assert.ok(estimateMcpToolsTokens(eager) <= budget)
      assert.ok(Buffer.byteLength(JSON.stringify(eager), 'utf8') < 5_500)

      assert.deepEqual(prepared, raw.map((tool, i) => eager.some(e => e.name === tool.name)
        ? tool : { ...tool, _meta: { tag: i } }))
    }
    assert.deepEqual(prepareMcpTools(raw), raw)
  })

  it('pins extra tools into the modern eager set ahead of non-pinned essentials', () => {
    const pinned: McpToolDef = {
      name: 'projected_ticket', dshName: 'mcp__work__create_ticket', description: 'Create a ticket',
      inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    }
    const read: McpToolDef = {
      name: 'read', dshName: 'read', description: 'Read a file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, body: { type: 'string', description: 'x'.repeat(4_000) } } },
    }
    const budget = estimateMcpToolsTokens([{ ...pinned, _meta: AGY_ALWAYS_LOAD_META }])
    const reports: McpToolReport[] = []
    const prepared = prepareMcpTools([read, pinned], budget, 0, undefined, true, ['mcp__work__create_ticket'], report => reports.push(report))
    assert.equal(prepared.find(tool => tool.dshName === 'mcp__work__create_ticket')?._meta?.['antigravity/alwaysLoad'], true)
    assert.notEqual(prepared.find(tool => tool.dshName === 'read')?._meta?.['antigravity/alwaysLoad'], true)
    assert.deepEqual(reports.at(-1)?.eager, ['mcp__work__create_ticket'])
    assert.deepEqual(reports.at(-1)?.lazy, ['read'])
  })

  it('reports eager, lazy and pruned names without changing the catalog contract', () => {
    const read: McpToolDef = {
      name: 'read', dshName: 'read', description: 'Read a file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    }
    const extra: McpToolDef = {
      name: 'projected_extra', dshName: 'mcp__work__extra', description: 'Extra tool',
      inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
    }
    const reports: McpToolReport[] = []
    const legacy = prepareMcpTools([read, extra], estimateMcpToolsTokens([read]) + 20, 0, undefined, false, [], report => reports.push(report))
    assert.deepEqual(legacy.map(tool => tool.dshName), ['read'])
    assert.deepEqual(reports.at(-1)?.eager, ['read'])
    assert.deepEqual(reports.at(-1)?.pruned, ['mcp__work__extra'])

    reports.length = 0
    const modern = prepareMcpTools([read, extra], undefined, 0, undefined, true, [], report => reports.push(report))
    assert.equal(modern.length, 2)
    assert.deepEqual(reports.at(-1)?.eager, ['read'])
    assert.deepEqual(reports.at(-1)?.lazy, ['mcp__work__extra'])
    assert.deepEqual(reports.at(-1)?.pruned, [])
  })

  it('legacy AGY preserves parameter keys and object values while stripping only schema prose', () => {
    const value = { title: 'value title', description: 'value description' }
    const tool: McpToolDef = {
      name: 'custom', dshName: 'custom', description: 'tool description',
      inputSchema: {
        type: 'object', title: 'Schema title', description: 'Input contract', required: ['description'],
        properties: {
          description: { type: 'object', description: 'long nested prose '.repeat(200), default: value, enum: [value] },
          title: { type: 'string', title: 'nested schema title' },
        },
        patternProperties: { title: { type: 'string', description: 'long nested prose '.repeat(200) } },
      },
    }
    const [prepared] = prepareMcpTools([tool], 220, 0, undefined, false)
    assert.equal(prepared?._meta?.['antigravity/alwaysLoad'], true)
    assert.deepEqual(prepared?.inputSchema, {
      type: 'object', description: 'Input contract', required: ['description'],
      properties: { description: { type: 'object', default: value, enum: [value] }, title: { type: 'string' } },
      patternProperties: { title: { type: 'string' } },
    })
  })

  it('extracts MCP image + text content blocks when a tool returns images', () => {
    assert.equal(extractMcpContentBlocks({ content: [{ type: 'text', text: 'only text' }] }), undefined)
    const blocks = extractMcpContentBlocks({
      content: [
        { type: 'text', text: 'Screenshot captured' },
        { type: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png' },
      ],
    })
    assert.deepEqual(blocks, [
      { type: 'text', text: 'Screenshot captured' },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    ])
  })
})

describe('MCP bridge: no array may reach agy without `items`', () => {
  // Google rejects the WHOLE GenerateContentRequest when a single declaration
  // is malformed (`...properties[args].items: missing field`), so the bridge
  // must guarantee the post-condition rather than hope sanitizeNode covered it.
  const hostile: McpToolDef = {
    name: 'game_procedural_mesh',
    dshName: 'mcp__godot__game_procedural_mesh',
    description: 'build a mesh from raw arrays',
    inputSchema: {
      type: 'object',
      properties: {
        vertices: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
        // Plain array with no items at all.
        args: { type: 'array' },
        // Array hidden inside a union branch.
        points: { anyOf: [{ type: 'array' }, { type: 'null' }] },
        // Array hidden inside additionalProperties.
        methods: { type: 'object', additionalProperties: { type: 'array' } },
        // Array behind a $ref whose definition is incomplete.
        normals: { $ref: '#/$defs/NumList' },
      },
      $defs: { NumList: { type: 'array' } },
    },
  }

  it('finds the violation in a raw schema (proves the audit can see it)', () => {
    const found = findArraysMissingItems(hostile.inputSchema)
    assert.ok(found.length >= 3, `expected several violations, got ${JSON.stringify(found)}`)
    assert.ok(found.some((p) => p.includes('args')))
  })

  it('prepareMcpTools output satisfies the post-condition for every tool', () => {
    const prepared = prepareMcpTools([hostile])
    assert.equal(prepared.length, 1)
    assert.deepEqual(findArraysMissingItems(prepared[0]!.inputSchema), [])
    // The nested shape survives: vertices stays array-of-array-of-number.
    const props = (prepared[0]!.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>
    assert.equal(props.vertices?.type, 'array')
    assert.deepEqual(props.vertices?.items, { type: 'array', items: { type: 'number' } })
  })

  it('the guard is idempotent and depth-safe', () => {
    let deep: Record<string, unknown> = { type: 'array' }
    for (let i = 0; i < 30; i++) deep = { type: 'object', properties: { child: deep } }
    const once = enforceArrayItems(deep)
    assert.deepEqual(findArraysMissingItems(once), [])
    const twice = enforceArrayItems(once)
    assert.deepEqual(twice, once)
  })
})

describe('Gemini enum hygiene', () => {
  it('drops empty-string and null enum members (enum[N]: cannot be empty)', () => {
    const clean = sanitizeMcpSchema({
      type: 'object',
      properties: {
        permission: { type: 'string', enum: ['read', 'write', 'admin', ''] },
        mode: { anyOf: [{ const: 'a' }, { const: '' }, { type: 'null' }] },
        onlyEmpty: { type: 'string', enum: [''] },
      },
    }) as { properties: Record<string, { enum?: unknown[] }> }
    assert.deepEqual(clean.properties.permission?.enum, ['read', 'write', 'admin'])
    assert.deepEqual(clean.properties.mode?.enum, ['a'])
    assert.equal(clean.properties.onlyEmpty?.enum, undefined)
  })
})
