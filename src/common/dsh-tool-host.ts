// DSH 0.3/0.4 Execution Host compatibility (issue #436).
//
// In DSH 0.3/0.4 with Execution Host enabled (SSH / WSL), ToolDefinitions that
// omit `host` default to local-host-only and fail with `HOST_UNSUPPORTED` in
// `ToolExecutionPipeline.resolveCallHost()` before `tools/pre-execute` runs.
//
// `dsh-agy-link` tools either replay recorded agy tool cards in host memory
// (`agy_tool`) or invoke host-side Antigravity / Gemini cloud capabilities
// (`agy_ask`, `agy_image`, `agy_media`, `agy_research`) without targeting the
// remote execution host, so they belong to `host: 'independent'`.
import {
  defineTool,
  type DefineToolOptions,
  type ParameterSchemaSpec,
  type ToolDefinition,
  type ValueSchemaSpec,
} from '@deepseek-ai/dsh-tools'

export type HostIndependentToolDefinition = ToolDefinition & { readonly host?: 'independent' }

/**
 * Define a DSH tool tagged `host: 'independent'` while remaining type- and
 * runtime-compatible with both `@deepseek-ai/dsh-tools` 0.1.2-rc.1 and 0.3/0.4+.
 */
export function defineHostIndependentTool<
  const S extends ParameterSchemaSpec,
  const O extends ValueSchemaSpec,
>(options: DefineToolOptions<S, O>): HostIndependentToolDefinition {
  const withHost = { ...options, host: 'independent' as const }
  const define = defineTool as unknown as (opts: Record<string, unknown>) => HostIndependentToolDefinition
  const tool = define(withHost as unknown as Record<string, unknown>)
  if (!('host' in tool) && !Object.isFrozen(tool)) {
    (tool as { host?: 'independent' }).host = 'independent'
  }
  return tool
}
