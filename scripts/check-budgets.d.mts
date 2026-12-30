export interface GateResult {
  status: number
  stdout: string
  stderr: string
}

export function runBudgetsCheck(argv?: readonly string[]): GateResult
