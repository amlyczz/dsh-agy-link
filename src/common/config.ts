// Config resolution: env (DSH_AGY_*) > runtime overrides file > cordis
// entry config > defaults (spec ADR-13). The overrides file backs /agy
// hot changes and survives restarts; the env is read per call so a changed
// process environment is honored without reload.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  applyBridgeAndWarmupEnv,
  applyCoreAndTimeoutEnv,
  applyFeatureAndRoutingEnv,
  asBool,
  clampWarmupIntervalHours,
  resolveBridgeAndFeatureLayers,
  resolveRuntimeAndTimingLayers,
} from './config-layers.ts'
import { applyMediaConfigOverrides } from './media-config.ts'
import { defaultConfig, type PluginConfig } from './types.ts'

export { clampWarmupIntervalHours }
export { parsePrintTimeoutMinutes } from './timeout-parse.ts'

export interface OverridesFile { [key: string]: unknown }

export function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

export function stateDir(): string {
  return join(dshHome(), 'agy-link')
}

export function overridesPath(): string {
  return join(stateDir(), 'runtime-overrides.json')
}

function readJson(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {}
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'))
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export function readOverrides(file = overridesPath()): OverridesFile {
  return readJson(file)
}

/**
 * macOS file-only auth mode: use isolated pool token files exclusively and
 * skip all macOS `security` Keychain CLI calls so SecurityAgent never prompts
 * for the login keychain password. Honors `DSH_AGY_MAC_FILE_AUTH_ONLY` first,
 * then `runtime-overrides.json`'s `macFileAuthOnly` flag.
 */
export function macFileAuthOnly(
  env: NodeJS.ProcessEnv = process.env,
  overrides?: OverridesFile,
): boolean {
  if (process.platform !== 'darwin') return false
  if (env.DSH_AGY_MAC_FILE_AUTH_ONLY !== undefined) {
    const fromEnv = asBool(env.DSH_AGY_MAC_FILE_AUTH_ONLY)
    if (fromEnv !== undefined) return fromEnv
  }
  if (overrides !== undefined) return asBool(overrides.macFileAuthOnly) === true
  // Avoid leaking a developer's real ~/.dsh/agy-link/runtime-overrides.json
  // into unrelated node:test suites unless the test isolated DSH_HOME.
  if (env.NODE_TEST_CONTEXT !== undefined && !env.DSH_HOME) return false
  return asBool(readOverrides().macFileAuthOnly) === true
}

/** Layered config read; cheap enough to call per request (thunk pattern). */
export function resolveConfig(
  entry: Record<string, unknown> | undefined,
  env: NodeJS.ProcessEnv = process.env,
  overrides: OverridesFile = readOverrides(),
): PluginConfig {
  const base = defaultConfig()
  const e = entry ?? {}
  const layers: Array<Record<string, unknown>> = [overrides, e]
  // Runtime overrides may explicitly clear a string setting to `''` even when
  // the Cordis entry supplied a non-empty value; entry layers still skip `''`
  // because cordis.patch.yml defaults unset env vars to `''`.
  const get = (k: string): unknown => {
    if (Object.prototype.hasOwnProperty.call(overrides, k) && overrides[k] !== undefined && overrides[k] !== null) {
      return overrides[k]
    }
    for (const l of layers) if (l[k] !== undefined && l[k] !== null && l[k] !== '') return l[k]
    return undefined
  }
  const cfg: PluginConfig = {
    ...base,
    ...resolveRuntimeAndTimingLayers(get, base),
    ...resolveBridgeAndFeatureLayers(get, env, overrides, e, base),
  }
  // Env wins last (spec ADR-13).
  applyCoreAndTimeoutEnv(cfg, env)
  applyBridgeAndWarmupEnv(cfg, env)
  applyFeatureAndRoutingEnv(cfg, env)
  applyMediaConfigOverrides(cfg, e, overrides, env)
  return cfg
}
