import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildHandoffJobSpec,
  classifyGeminiAppFault,
  isValidJobId,
  parseHandoffProgressLine,
} from '../../../src/domain/gemini-app/handoff-contract.ts'

describe('gemini-app handoff contract', () => {
  it('validates safe job IDs and rejects traversal inputs', () => {
    assert.equal(isValidJobId('job_2026-12-18_01'), true)
    assert.equal(isValidJobId('abc.123-xyz'), true)
    assert.equal(isValidJobId(''), false)
    assert.equal(isValidJobId('../escape'), false)
    assert.equal(isValidJobId('a/../b'), false)
    assert.equal(isValidJobId('dir/nested'), false)
    assert.equal(isValidJobId('.hidden'), false)
  })

  it('builds POSIX and Windows handoff file paths cleanly', () => {
    const posix = buildHandoffJobSpec('/Users/dev/project/', 'job-1', 1000)
    assert.equal(posix.workdir, '/Users/dev/project')
    assert.equal(posix.handoffDir, '/Users/dev/project/.gemini-handoff')
    assert.equal(posix.promptFile, '/Users/dev/project/.gemini-handoff/prompt-job-1.md')
    assert.equal(posix.progressFile, '/Users/dev/project/.gemini-handoff/progress-job-1.jsonl')
    assert.equal(posix.resultFile, '/Users/dev/project/.gemini-handoff/result-job-1.md')
    assert.equal(posix.createdAt, 1000)

    const win = buildHandoffJobSpec('C:\\Users\\dev\\project\\', 'job-2', 2000)
    assert.equal(win.workdir, 'C:\\Users\\dev\\project')
    assert.equal(win.handoffDir, 'C:\\Users\\dev\\project\\.gemini-handoff')
    assert.equal(win.resultFile, 'C:\\Users\\dev\\project\\.gemini-handoff\\result-job-2.md')
  })

  it('throws on invalid jobId or empty workdir', () => {
    assert.throws(() => buildHandoffJobSpec('', 'job-1'), /workdir/)
    assert.throws(() => buildHandoffJobSpec('/tmp/repo', '../bad'), /invalid handoff jobId/)
  })

  it('parses valid progress.jsonl lines and ignores malformed ones', () => {
    assert.equal(parseHandoffProgressLine(''), null)
    assert.equal(parseHandoffProgressLine('{not json'), null)
    assert.equal(parseHandoffProgressLine('{"phase":"unknown"}'), null)

    const running = parseHandoffProgressLine(
      JSON.stringify({ ts: 123, phase: 'running', deltaText: 'hello' }),
    )
    assert.deepEqual(running, { ts: 123, phase: 'running', deltaText: 'hello' })

    const takeover = parseHandoffProgressLine(
      JSON.stringify({
        ts: 456,
        phase: 'awaiting_takeover',
        takeoverReason: 'Approve network access',
        errorCode: 'TAKEOVER_REQUIRED',
      }),
    )
    assert.deepEqual(takeover, {
      ts: 456,
      phase: 'awaiting_takeover',
      takeoverReason: 'Approve network access',
      errorCode: 'TAKEOVER_REQUIRED',
    })
  })

  it('classifies account, environment, takeover, and transient faults accurately', () => {
    const rate = classifyGeminiAppFault('RATE_LIMITED', '429 slow down', 30_000)
    assert.equal(rate.scope, 'account')
    assert.equal(rate.rotateAccount, true)
    assert.equal(rate.retryable, true)
    assert.equal(rate.retryAfterMs, 30_000)

    const env = classifyGeminiAppFault('Accessibility permission denied on macOS')
    assert.equal(env.code, 'PERMISSION_DENIED')
    assert.equal(env.scope, 'environment')
    assert.equal(env.rotateAccount, false)
    assert.equal(env.retryable, false)

    const drift = classifyGeminiAppFault('UI_SELECTOR_DRIFT', 'button missing')
    assert.equal(drift.scope, 'environment')
    assert.equal(drift.rotateAccount, false)

    const takeover = classifyGeminiAppFault('Please take over the browser to confirm')
    assert.equal(takeover.code, 'TAKEOVER_REQUIRED')
    assert.equal(takeover.scope, 'takeover')
    assert.equal(takeover.rotateAccount, false)

    const auth = classifyGeminiAppFault('Session expired, please sign in again')
    assert.equal(auth.code, 'AUTH_REQUIRED')
    assert.equal(auth.scope, 'account')
    assert.equal(auth.rotateAccount, true)
  })
})
