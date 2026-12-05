// PTC (Programmatic Tool Calling) unfolding & dispatch helpers for the reverse
// MCP bridge. When a DSH preset runs in `mode: ptc`, `PtcExecutor.describe()`
// collapses `options.tools` (= `step.schemas`) to `[run_code]` and rejects any
// top-level `tools.execute()` call whose name !== 'run_code'.
//
// Here we:
//  1. Unfold the real step-admitted schemas via `svc.schemas(step.agent, step.toolSet)`
//     so `/tools` and `/call` admission see the session's actual non-deferred tools;
//  2. Dispatch bridged calls inside PTC steps through `run_code` while keeping the
//     `allows`-filtered `step.toolSet`, preserving host guards, pre-execute hooks,
//     allowlist isolation, and image attachments.
import { extractMcpContentBlocks } from './mcp-schema.ts'

export type PtcStepSchemas = Array<{ name: string; description: string; parameters: Record<string, unknown> }>

export interface PtcStepToolSet {
  view(scope?: unknown): ReadonlyMap<string, unknown>
}

export interface PtcStepLike {
  agent: unknown
  toolSet: PtcStepToolSet
  schemas: PtcStepSchemas
}

export interface PtcToolsServiceView {
  schemas(scope?: unknown, toolSet?: PtcStepToolSet): PtcStepSchemas
}

export function isPtcCollapsedSchemas(schemas: readonly { name: string }[] | undefined): boolean {
  // Only the FOLDED shape counts: `[run_code]` and nothing else. A normal step
  // that happens to include `run_code` alongside its real tools is not PTC.
  return Boolean(schemas && schemas.length === 1 && schemas[0]?.name === 'run_code')
}

export function resolveStepSchemas(
  step: PtcStepLike | undefined,
  svc: PtcToolsServiceView | undefined,
): PtcStepSchemas {
  if (!step) return []
  if (!isPtcCollapsedSchemas(step.schemas) || !svc) return step.schemas
  try {
    const unfolded = svc.schemas(step.agent, step.toolSet)
    if (Array.isArray(unfolded) && unfolded.length > 0) {
      // Never widen past what this step admits: `run_code` is an executor, not
      // a licence to call a tool the step did not declare.
      const admitted = new Set(step.toolSet.view(step.agent).keys())
      const filtered = unfolded.filter(tool => admitted.has(tool.name))
      if (filtered.length > 0) return filtered
    }
  } catch {
    // Host tools service may not accept (agent, toolSet) in older versions or mocks.
  }
  return step.schemas
}

export function buildPtcCallProgram(
  targetName: string,
  targetArgs: unknown,
  runCodeDescription = '',
): { code: string; description: string } {
  const argsJson = JSON.stringify(targetArgs ?? {})
  const isPython = /\bpython\b/i.test(runCodeDescription)
  const code = isPython
    ? `import json\nreturn await getattr(tools, ${JSON.stringify(targetName)})(json.loads(${JSON.stringify(argsJson)}))`
    : `return await tools[${JSON.stringify(targetName)}](${argsJson});`
  return { code, description: 'mcp-bridge: ' + targetName }
}

export function resolveBridgeCallTarget(
  step: PtcStepLike | undefined,
  targetName: string,
  targetArgs: unknown,
): { name: string; args: unknown } {
  if (!step || targetName === 'run_code' || !isPtcCollapsedSchemas(step.schemas)) {
    return { name: targetName, args: targetArgs ?? {} }
  }
  const runCodeDesc = step.schemas.find(t => t.name === 'run_code')?.description ?? ''
  return {
    name: 'run_code',
    args: buildPtcCallProgram(targetName, targetArgs, runCodeDesc),
  }
}

export function extractBridgeContentBlocks(
  settled: unknown,
): Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> | undefined {
  const direct = extractMcpContentBlocks(settled)
  if (direct) return direct
  const extras = (settled as { additionalContexts?: unknown } | null | undefined)?.additionalContexts
  if (!Array.isArray(extras)) return undefined
  for (const ctxMsg of extras) {
    const blocks = extractMcpContentBlocks(ctxMsg)
    if (blocks) return blocks
  }
  return undefined
}
