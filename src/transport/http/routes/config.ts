import { isEffortId } from '../../../common/reasoning.ts'
import { maskHttpUrl, maskProxyUrl, validateHttpBaseUrl, validateProxyUrl } from '../../../common/proxy-validate.ts'
import { MIN_WARMUP_INTERVAL_HOURS } from '../../../common/timeouts.ts'
import type { HostServices } from '../../../host/services.ts'
import { runRoute, sendJson, readBody, methodOf, type RawRes, type RouteRegistrar } from '../respond.ts'
import { handleGatewayConfig } from './gateway-route.ts'
import { handleGeminiKeyConfig } from './gemini-key-route.ts'

const PERMISSION_MODES = new Set(['skip', 'auto', 'plan', 'accept-edits'])
const TRANSPORTS = new Set(['cli', 'acp'])
const WARMUP_WINDOWS = new Set(['weekly', '5h', 'both'])
const TRANSLATE_DISPLAYS = new Set(['card', 'replace'])

const BOOLEAN_KEYS = new Set([
  'enabled', 'sandbox', 'askTool', 'imageTool', 'syncAccountCustomizations', 'backgroundWakeup',
  'mcpBridge', 'mcpSchemaDoctor', 'bootProbeEnabled', 'btwEnabled', 'slashCommandsEnabled', 'tslEnabled', 'cloakSystemPrompt',
  'respectExternalSignIn', 'macFileAuthOnly', 'auxNeutralWorkspace', 'builtInMediaPreviewOnly', 'enhanceMediaLinks',
  'autoWarmup', 'autoTranslate', 'translateSkipSameModel', 'translateBindConversation',
  'showHeaderBadge', 'showTranslateAction', 'showOrchestration', 'nativeSubagents', 'poolWideCatalog',
  'reapStrayAcp', 'agyReaper', 'mcpUseHostToolPolicy', 'useG1Credits', 'lowQuotaCooldown',
])

const STRING_KEYS = new Set([
  'agent', 'defaultModel', 'workspaceRoot', 'warmupTimezone',
  'orchestratorPlannerModel', 'orchestratorExecutorModel',
  'translateModel', 'translateTargetLanguage',
  'imageModel', 'imageOutputDir', 'btwModel', 'printTimeout', 'cloudCodeUrl', 'mcpEagerTools',
  'gatewayWireProtocol', 'gatewayModels',
])

const EFFORT_KEYS = new Set([
  'defaultEffort', 'orchestratorPlannerEffort', 'orchestratorExecutorEffort',
  'translateEffort', 'imageEffort', 'btwEffort',
])

const STRING_ARRAY_LABELS: Record<string, string> = {
  hiddenModels: 'model ids',
  selectedModels: 'model ids',
  warmupModels: 'model names',
  addDirs: 'directory paths',
  credentialOrder: 'credential tokens',
}

const INT_BOUNDS: Record<string, [number, number, string]> = {
  mcpAlwaysLoadMaxBytes: [0, 100_000, 'mcpAlwaysLoadMaxBytes must be an integer between 0 and 100000 (0 = disabled)'],
  promptMaxBytes: [16_000, 192_000, 'promptMaxBytes must be a whole number of bytes between 16000 and 192000'],
  scheduleReleaseSeconds: [0, 600, 'scheduleReleaseSeconds must be a whole number of seconds between 0 and 600 (0 = keep the turn open)'],
  translateMaxChars: [256, 200_000, 'translateMaxChars must be an integer between 256 and 200000'],
  translateMinIntervalMs: [0, 300_000, 'translateMinIntervalMs must be an integer between 0 and 300000'],
  imageTimeoutMs: [5_000, 600_000, 'imageTimeoutMs must be an integer between 5000 and 600000'],
  imageMaxBytes: [1024, 100 * 1024 * 1024, 'imageMaxBytes must be an integer between 1024 and 104857600'],
  imageRetries: [0, 5, 'imageRetries must be an integer between 0 and 5'],
  printTimeoutMs: [60_000, 24 * 3_600_000, 'printTimeoutMs must be an integer between 60000 and 86400000'],
  agyIdleKillMs: [0, 24 * 3_600_000, 'agyIdleKillMs must be an integer between 0 and 86400000 (0 disables the idle reap)'],
}

export function validateConfigValue(key: string, value: unknown): string | null {
  if (key in STRING_ARRAY_LABELS) {
    if (!Array.isArray(value) || !value.every((x) => typeof x === 'string')) {
      return `${key} must be an array of ${STRING_ARRAY_LABELS[key]}`
    }
    if ((key === 'addDirs' || key === 'credentialOrder') && value.some((x) => /[\r\n\0]/.test(x))) {
      return `${key} entries must not contain control characters`
    }
    return null
  }
  if (BOOLEAN_KEYS.has(key)) return typeof value === 'boolean' ? null : `${key} must be a boolean`
  if (STRING_KEYS.has(key)) {
    if (typeof value !== 'string') return `${key} must be a string`
    if (/[\r\n\0]/.test(value)) return `${key} must not contain control characters`
    return null
  }
  if (EFFORT_KEYS.has(key)) {
    if (typeof value !== 'string') return `${key} must be a string`
    const trimmed = value.trim().toLowerCase()
    if (trimmed !== '' && !isEffortId(trimmed)) return `${key} must be empty or a valid reasoning effort`
    return null
  }
  if (key in INT_BOUNDS) {
    const [min, max, msg] = INT_BOUNDS[key]!
    return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? null : msg
  }
  if (key === 'permissionMode') {
    return typeof value === 'string' && PERMISSION_MODES.has(value)
      ? null
      : 'permissionMode must be skip, auto, plan, or accept-edits'
  }
  if (key === 'authMode') {
    return value === 'google_pool' || value === 'pool_fallback' || value === 'gemini_api_key' || value === 'llm_gateway' || value === 'gateway_fallback'
      ? null
      : 'authMode must be google_pool, pool_fallback, gemini_api_key, llm_gateway, or gateway_fallback'
  }
  if (key === 'poolFallbackOrder') {
    return value === 'credits_then_key' || value === 'key_then_credits'
      ? null
      : 'poolFallbackOrder must be credits_then_key or key_then_credits'
  }
  if (key === 'poolSelectionPolicy') {
    return value === 'expiry_first' || value === 'manual_order'
      ? null
      : 'poolSelectionPolicy must be expiry_first or manual_order'
  }
  if (key === 'autoCompactOverride') {
    if (typeof value !== 'string') return 'autoCompactOverride must be a string'
    if (/[\r\n\0]/.test(value)) return 'autoCompactOverride must not contain control characters'
    const t = value.trim()
    if (t !== '' && !/^(?:\d+(?:\.\d+)?[KkMm]|\d+(?:\.\d+)?%|\d+)$/.test(t)) {
      return 'autoCompactOverride must be empty, a token count (700000), K/M shorthand (800K), or percentage (80%)'
    }
    return null
  }
  if (key === 'geminiBaseUrl') {
    if (typeof value !== 'string') return 'geminiBaseUrl must be a string'
    return validateHttpBaseUrl(value, 'geminiBaseUrl')
  }
  if (key === 'gatewayUrl') {
    if (typeof value !== 'string') return 'gatewayUrl must be a string'
    return validateHttpBaseUrl(value, 'gatewayUrl')
  }
  if (key === 'gatewayProxyUrl') {
    if (typeof value !== 'string') return 'gatewayProxyUrl must be a string'
    return validateProxyUrl(value)
  }
  if (key === 'mcpBridgeScope') return value === 'all' || value === 'host-only' ? null : 'mcpBridgeScope must be all or host-only'
  if (key === 'mcpConfigScope') return value === 'global' || value === 'workspace' || value === 'both' || value === 'acp' ? null : 'mcpConfigScope must be global, workspace, both, or acp'
  if (key === 'transport') return typeof value === 'string' && TRANSPORTS.has(value) ? null : 'transport must be cli or acp'
  if (key === 'translateDisplay') return typeof value === 'string' && TRANSLATE_DISPLAYS.has(value) ? null : 'translateDisplay must be card or replace'
  if (key === 'warmupWindows') return typeof value === 'string' && WARMUP_WINDOWS.has(value) ? null : 'warmupWindows must be weekly, 5h, or both'
  if (key === 'warmupDailyTime') {
    return typeof value === 'string' && (value === '' || /^\d{1,2}:\d{2}$/.test(value.trim())) ? null : 'warmupDailyTime must be HH:MM or empty'
  }
  if (key === 'warmupIntervalHours') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 168) return 'warmupIntervalHours must be a number between 0 and 168'
    if (value > 0 && value < MIN_WARMUP_INTERVAL_HOURS) return `warmupIntervalHours must be 0 (off) or at least ${MIN_WARMUP_INTERVAL_HOURS}`
    return null
  }
  if (key === 'warmupMaxProbesPerRun') {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 200 ? null : 'warmupMaxProbesPerRun must be a number between 0 and 200 (0 = unlimited)'
  }
  if (key === 'quotaPollIntervalMs') {
    return typeof value === 'number' && Number.isFinite(value) && value >= 60_000 ? null : 'quotaPollIntervalMs must be a number of milliseconds >= 60000'
  }
  if (key === 'agySettings') {
    if (typeof value !== 'string') return 'agySettings must be a string'
    const trimmed = value.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'agySettings JSON must be a plain object'
      } catch {
        return 'agySettings inline JSON is invalid'
      }
    }
    return null
  }
  return null
}

function handleConfig(services: HostServices, req: unknown, res: unknown): void {
  const { setOverride, notifyPicker, onConfigWritten } = services
      runRoute(res, async () => {
        if (methodOf(req) !== 'POST') {
          sendJson(res as RawRes, 405, { error: 'POST only' })
          return
        }
        const body = await readBody(req)
        const key = typeof body.key === 'string' ? body.key : ''
        const allowed = [
          'enabled', 'permissionMode', 'sandbox', 'agent', 'agySettings', 'transport', 'imageTool', 'syncAccountCustomizations', 'backgroundWakeup', 'mcpBridge', 'mcpSchemaDoctor', 'mcpBridgeScope', 'mcpConfigScope', 'mcpUseHostToolPolicy', 'mcpAlwaysLoadMaxBytes', 'mcpEagerTools', 'bootProbeEnabled', 'btwEnabled', 'slashCommandsEnabled', 'tslEnabled',
          'cloakSystemPrompt', 'respectExternalSignIn', 'macFileAuthOnly', 'auxNeutralWorkspace',
          'defaultModel', 'defaultEffort',
          'orchestratorPlannerModel', 'orchestratorPlannerEffort', 'orchestratorExecutorModel', 'orchestratorExecutorEffort',
          'askTool', 'workspaceRoot', 'addDirs', 'hiddenModels',
          'autoWarmup', 'warmupModels', 'warmupWindows', 'warmupDailyTime', 'warmupTimezone', 'warmupIntervalHours', 'warmupMaxProbesPerRun',
          'autoTranslate', 'translateDisplay', 'translateModel', 'translateEffort', 'translateTargetLanguage', 'translateMaxChars', 'translateSkipSameModel', 'translateBindConversation', 'translateMinIntervalMs',
          'imageModel', 'imageEffort', 'imageTimeoutMs', 'imageMaxBytes', 'imageOutputDir', 'imageRetries',
          'btwModel', 'btwEffort',
          'showHeaderBadge', 'showTranslateAction', 'showOrchestration', 'nativeSubagents', 'poolWideCatalog', 'selectedModels',
          'quotaPollIntervalMs', 'promptMaxBytes', 'builtInMediaPreviewOnly', 'enhanceMediaLinks', 'scheduleReleaseSeconds', 'reapStrayAcp',
          'printTimeout', 'printTimeoutMs', 'agyIdleKillMs', 'agyReaper', 'cloudCodeUrl',
          'autoCompactOverride', 'useG1Credits', 'lowQuotaCooldown', 'authMode', 'poolFallbackOrder', 'poolSelectionPolicy', 'credentialOrder', 'geminiBaseUrl',
          'gatewayUrl', 'gatewayWireProtocol', 'gatewayModels', 'gatewayProxyUrl',
        ]
        if (!allowed.includes(key)) {
          sendJson(res as RawRes, 400, { error: 'key not settable' })
          return
        }
        const validationError = validateConfigValue(key, body.value)
        if (validationError !== null) {
          sendJson(res as RawRes, 400, { error: validationError })
          return
        }
        const curCfg = services.getConfig()
        const resolvedGw = (key === 'gatewayUrl' || key === 'gatewayProxyUrl') && services.gateway
          ? services.gateway.resolveConfig(curCfg)
          : undefined
        const preserveMaskedUrl = key === 'gatewayUrl' && typeof body.value === 'string' && resolvedGw?.url
          ? body.value.trim() === (maskHttpUrl(resolvedGw.url) ?? '')
          : key === 'gatewayProxyUrl' && typeof body.value === 'string' && resolvedGw?.proxyUrl
            ? body.value.trim() === (maskProxyUrl(resolvedGw.proxyUrl) ?? '')
            : false
        if (!preserveMaskedUrl) {
          setOverride(key, body.value)
          onConfigWritten(key, body.value)
          if ((key === 'gatewayUrl' || key === 'gatewayWireProtocol' || key === 'gatewayModels') && services.gateway) {
            services.gateway.onEndpointConfigChanged(services.gateway.resolveConfig(services.getConfig()).url)
          }
        }
        // Keys that affect the model/effort catalog or scheduler status shown in DSH
        // must invalidate the host snapshot immediately so changes take effect without restart.
        if (
          key === 'hiddenModels'
          || key === 'selectedModels'
          || key === 'poolWideCatalog'
          || key === 'showOrchestration'
          || key === 'enabled'
        ) {
          notifyPicker()
        }
        const echoedValue =
          key === 'gatewayUrl' && typeof body.value === 'string'
            ? (maskHttpUrl(body.value) ?? body.value)
            : key === 'gatewayProxyUrl' && typeof body.value === 'string'
              ? (maskProxyUrl(body.value) ?? body.value)
              : body.value
        sendJson(res as RawRes, 200, { ok: true, key, value: echoedValue })
      })
}

export function register(reg: RouteRegistrar, services: HostServices): void {
  reg({ kind: 'exact', path: '/plugins/agy-link/config', handler: (req, res) => handleConfig(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/config/gemini-key', handler: (req, res) => handleGeminiKeyConfig(services, req, res) })
  reg({ kind: 'exact', path: '/plugins/agy-link/config/gateway', handler: (req, res) => handleGatewayConfig(services, req, res) })
}
