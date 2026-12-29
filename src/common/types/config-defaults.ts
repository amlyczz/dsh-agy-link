// Default configuration factory for dsh-agy-link (re-exported by ./config.ts).
import { DEFAULT_FALLBACK_MODELS, PREFERRED_CLAUDE, PREFERRED_GEMINI_HELIUM } from '../model-lineup.ts'
import { DEFAULT_MEDIA_CONFIG } from '../media-config.ts'
import { DEFAULT_SOURCE_KIND_CONFIG } from '../source-kinds.ts'
import type { PluginConfig } from './config.ts'

function defaultRuntimeAndTiming(): Pick<PluginConfig,
  | 'enabled' | 'agyBin' | 'extraArgs' | 'permissionMode' | 'sandbox' | 'agent' | 'agySettings'
  | 'transport' | 'imageTool' | 'syncAccountCustomizations' | 'mediaMaxFileBytes'
  | 'defaultModel' | 'defaultEffort' | 'orchestratorPlannerModel' | 'orchestratorPlannerEffort'
  | 'orchestratorExecutorModel' | 'orchestratorExecutorEffort' | 'timeoutMs' | 'longToolIdleMinutes'
  | 'maxTurnMinutes' | 'idleGraceMinutes' | 'printTimeout' | 'printTimeoutMs' | 'agyIdleKillMs'
  | 'agyReaper' | 'dispatchTimeoutMinutes' | 'dispatchRetries' | 'parallelSameAccount'
  | 'reapOrphanMcp' | 'reapStrayAcp' | 'respectExternalSignIn' | 'macFileAuthOnly' | 'maxConcurrent'
> {
  return {
    enabled: true, agyBin: '', extraArgs: [], permissionMode: 'skip', sandbox: false, agent: '', agySettings: '',
    transport: 'acp', imageTool: true, syncAccountCustomizations: true, mediaMaxFileBytes: 20 * 1024 * 1024,
    defaultModel: '', defaultEffort: 'high',
    orchestratorPlannerModel: '', orchestratorPlannerEffort: '',
    orchestratorExecutorModel: '', orchestratorExecutorEffort: '',
    timeoutMs: 600_000, longToolIdleMinutes: 240, maxTurnMinutes: 0, idleGraceMinutes: 10,
    printTimeout: '4h', printTimeoutMs: 14_400_000, agyIdleKillMs: 1_200_000, agyReaper: true,
    dispatchTimeoutMinutes: 15, dispatchRetries: 1, parallelSameAccount: true,
    reapOrphanMcp: true, reapStrayAcp: true, respectExternalSignIn: true, macFileAuthOnly: false, maxConcurrent: 0,
  }
}

function defaultContextAndBridge(): Pick<PluginConfig,
  | 'contextWindowDefault' | 'maxTokensDefault' | 'forwardSystemPrompt' | 'auxNeutralWorkspace'
  | 'cloakSystemPrompt' | 'digestMaxChars' | 'contextTransferMaxChars' | 'contextTransferMaxBytes'
  | 'contextTransferFileAboveBytes' | 'promptMaxBytes' | 'contextTransferFileMaxBytes'
  | 'modelsCacheTtlMs' | 'allowAuxiliary' | 'compactionMaxChars' | 'autoCompactOverride'
  | 'workspaceRoot' | 'addDirs' | 'fallbackModels' | 'hiddenModels' | 'selectedModels'
  | 'askTool' | 'askDefaultEffort' | 'mediaDir' | 'mediaTtlMs' | 'mediaMaxBytes' | 'mediaMaxImages'
  | 'mcpBridge' | 'mcpSchemaDoctor' | 'mcpBridgeScope' | 'mcpNativeWeb' | 'mcpConfigScope'
  | 'mcpConfigPath' | 'mcpToolAllowlist' | 'mcpEagerTools' | 'bootProbeEnabled'
  | 'askQuestionBridge' | 'hooksConfigPath' | 'mcpUseHostToolPolicy' | 'mcpAlwaysLoadMaxBytes'
> {
  return {
    contextWindowDefault: 1_048_576, maxTokensDefault: 65_536,
    forwardSystemPrompt: false, auxNeutralWorkspace: true, cloakSystemPrompt: true,
    digestMaxChars: 8_000, contextTransferMaxChars: 660_000, contextTransferMaxBytes: 150_000,
    contextTransferFileAboveBytes: 150_000, promptMaxBytes: 150_000, contextTransferFileMaxBytes: 2_000_000,
    modelsCacheTtlMs: 6 * 60 * 60_000, allowAuxiliary: true, compactionMaxChars: 800_000,
    autoCompactOverride: '', workspaceRoot: '', addDirs: [],
    fallbackModels: DEFAULT_FALLBACK_MODELS, hiddenModels: [], selectedModels: [],
    askTool: false, askDefaultEffort: '',
    mediaDir: '', mediaTtlMs: 86_400_000, mediaMaxBytes: 10 * 1024 * 1024, mediaMaxImages: 8,
    mcpBridge: false, mcpSchemaDoctor: true, mcpBridgeScope: 'all', mcpNativeWeb: false,
    mcpConfigScope: 'global', mcpConfigPath: '', mcpToolAllowlist: '', mcpEagerTools: '',
    bootProbeEnabled: true, askQuestionBridge: true, hooksConfigPath: '',
    mcpUseHostToolPolicy: false, mcpAlwaysLoadMaxBytes: 0,
  }
}

function defaultPoolAndFeatures(): Pick<PluginConfig,
  | 'rateLimitPerMinute' | 'autoFallbackModel' | 'logRetentionDays' | 'disableTelemetry'
  | 'quotaPollIntervalMs' | 'poolResetWaitMs' | 'quotaViaCli' | 'useG1Credits' | 'lowQuotaCooldown'
  | 'authMode' | 'poolFallbackOrder' | 'poolSelectionPolicy' | 'credentialOrder' | 'geminiBaseUrl'
  | 'proxyUrl' | 'cloudCodeUrl' | 'suppressAgyAutoUpdate'
  | 'autoWarmup' | 'warmupModels' | 'warmupWindows' | 'warmupDailyTime' | 'warmupTimezone'
  | 'warmupIntervalHours' | 'warmupMaxProbesPerRun'
  | 'autoTranslate' | 'translateDisplay' | 'translateModel' | 'translateEffort'
  | 'translateTargetLanguage' | 'translateMaxChars' | 'translateMaxTokens' | 'translateTimeoutMs'
  | 'translateRetries' | 'translateBindConversation' | 'translateSkipSameModel' | 'translateMinIntervalMs'
  | 'showHeaderBadge' | 'showTranslateAction' | 'showOrchestration' | 'nativeSubagents' | 'nativeUpdateSteps'
  | 'showDecisionChips' | 'poolWideCatalog'
  | 'imageModel' | 'imageEffort' | 'imageTimeoutMs' | 'imageMaxBytes' | 'imageOutputDir' | 'imageRetries'
  | 'btwEnabled' | 'btwModel' | 'btwEffort' | 'slashCommandsEnabled' | 'tslEnabled'
  | 'backgroundWakeup' | 'backgroundWakeupTtlMinutes' | 'backgroundWakeupMaxPerSession'
  | 'scheduleReleaseSeconds' | 'builtInMediaPreviewOnly' | 'enhanceMediaLinks'
> {
  return {
    rateLimitPerMinute: 0, autoFallbackModel: false, logRetentionDays: 7, disableTelemetry: true,
    quotaPollIntervalMs: 60 * 60_000, poolResetWaitMs: 15 * 60_000, quotaViaCli: true,
    useG1Credits: false, lowQuotaCooldown: false,
    authMode: 'google_pool', poolFallbackOrder: 'credits_then_key', poolSelectionPolicy: 'expiry_first',
    credentialOrder: [], geminiBaseUrl: '', proxyUrl: '', cloudCodeUrl: '',
    suppressAgyAutoUpdate: process.platform === 'win32',
    autoWarmup: false, warmupModels: [PREFERRED_GEMINI_HELIUM, PREFERRED_CLAUDE],
    warmupWindows: 'weekly', warmupDailyTime: '', warmupTimezone: '', warmupIntervalHours: 0, warmupMaxProbesPerRun: 12,
    autoTranslate: false, translateDisplay: 'card', translateModel: PREFERRED_GEMINI_HELIUM,
    translateEffort: 'low', translateTargetLanguage: '中文（简体）', translateMaxChars: 8_000,
    translateMaxTokens: 4_096, translateTimeoutMs: 120_000, translateRetries: 2,
    translateBindConversation: true, translateSkipSameModel: true, translateMinIntervalMs: 3_000,
    showHeaderBadge: true, showTranslateAction: true, showOrchestration: true,
    nativeSubagents: true, nativeUpdateSteps: true, showDecisionChips: false, poolWideCatalog: false,
    imageModel: '', imageEffort: 'medium', imageTimeoutMs: 240_000, imageMaxBytes: 20 * 1024 * 1024,
    imageOutputDir: '', imageRetries: 1,
    btwEnabled: true, btwModel: '', btwEffort: 'medium', slashCommandsEnabled: true, tslEnabled: true,
    backgroundWakeup: true, backgroundWakeupTtlMinutes: 30, backgroundWakeupMaxPerSession: 12,
    scheduleReleaseSeconds: 10, builtInMediaPreviewOnly: false, enhanceMediaLinks: true,
  }
}

export function defaultConfig(): PluginConfig {
  return {
    ...defaultRuntimeAndTiming(),
    ...DEFAULT_MEDIA_CONFIG,
    ...defaultContextAndBridge(),
    ...DEFAULT_SOURCE_KIND_CONFIG,
    ...defaultPoolAndFeatures(),
  }
}
