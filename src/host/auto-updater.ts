// Facade re-export: implementation lives in src/runtime/agy/auto-updater.ts.
export {
  agyAppDataDir,
  agyUpdateCheckAgeMs,
  agyUpdateCheckPaths,
  describeAgyAutoUpdate,
  preemptAgyAutoUpdate,
  UPDATE_CHECK_FAST_PATH_MS,
  type PreemptFailure,
  type PreemptResult,
} from '../runtime/agy/auto-updater.ts'
