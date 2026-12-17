// Three-state read of a JSON config file (issue #379).
//
// A config that EXISTS but cannot be read or parsed (temporary lock,
// interrupted write, truncated JSON) is not an empty config: callers that
// merge into or restore such a file must preserve it and warn, and only a
// confirmed-missing file (ENOENT) may be initialised from scratch. Collapsing
// "unreadable" into "missing/empty" is how existing user settings get wiped.
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

export type JsonConfigRead =
  | { status: 'missing' }
  | { status: 'ok'; text: string; doc: Record<string, unknown> }
  /** Exists but unreadable, unparseable, or not a JSON object. Never overwrite. */
  | { status: 'unreadable'; reason: string }

function classify(text: string): JsonConfigRead {
  let parsed: unknown
  try {
    parsed = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text)
  } catch {
    return { status: 'unreadable', reason: 'invalid or truncated JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'unreadable', reason: 'top level is not a JSON object' }
  }
  return { status: 'ok', text, doc: parsed as Record<string, unknown> }
}

function classifyError(err: unknown): JsonConfigRead {
  const code = (err as NodeJS.ErrnoException)?.code
  if (code === 'ENOENT') return { status: 'missing' }
  return { status: 'unreadable', reason: code ?? 'read failed' }
}

export function readJsonConfigFileSync(file: string): JsonConfigRead {
  try {
    return classify(readFileSync(file, 'utf8'))
  } catch (err) {
    return classifyError(err)
  }
}

export async function readJsonConfigFile(file: string): Promise<JsonConfigRead> {
  try {
    return classify(await readFile(file, 'utf8'))
  } catch (err) {
    return classifyError(err)
  }
}

/** True when `value` is present but not a plain object (a shape we must not empty). */
export function isInvalidObjectField(value: unknown): boolean {
  return value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))
}
