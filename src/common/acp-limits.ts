export const DEFAULT_ACP_MAX_PROCESSES = 12
export const MIN_ACP_MAX_PROCESSES = 4
export const MAX_ACP_MAX_PROCESSES = 32

export function acpProcessLimit(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value)
    ? Math.min(MAX_ACP_MAX_PROCESSES, Math.max(MIN_ACP_MAX_PROCESSES, Math.floor(value)))
    : DEFAULT_ACP_MAX_PROCESSES
}
