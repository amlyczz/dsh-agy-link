// Cordis service lookup that never throws.
//
// `ctx.get(name)` returns undefined for a service this composition does not
// mount, but the `ctx.<name>` fallback used to read the property directly — and
// under Cordis's ReflectService proxy that read THROWS
// (`cannot get property "<name>" without inject`) for any service not declared
// in `inject`. During `apply(ctx)` that took the whole plugin down
// (issue #304).
import type { Context } from '@deepseek-ai/cordis'

export function optionalService<T>(ctx: Context, name: string): T | undefined {
  try {
    const viaGet = ctx.get(name as never) as T | undefined
    if (viaGet !== undefined && viaGet !== null) return viaGet
  } catch {
    // Service not mounted in this composition.
  }
  try {
    return ((ctx as unknown as Record<string, unknown>)[name] ?? undefined) as T | undefined
  } catch {
    return undefined
  }
}
