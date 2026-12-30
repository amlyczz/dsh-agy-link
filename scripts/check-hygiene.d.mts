export interface GateResult {
  status: number
  stdout: string
  stderr: string
}

export function runHygieneCheck(argv?: readonly string[]): GateResult
