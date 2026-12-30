export interface GateResult {
  status: number
  stdout: string
  stderr: string
}

export function runArchitectureCheck(argv?: readonly string[]): GateResult
