import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isAcpWaveDone, isSilentWaveDone } from '../../../src/features/acp/bg-hold.ts'

const base = {
  transcriptDone: false,
  acpDone: false,
  openToolCount: 0,
  sawTextSinceTool: false,
  sawToolInWave: false,
  quietFor: 4_000,
  quietMs: 3_500,
}

test('issue #397: a wave that ran an autonomous tool never settles via the silent text-quiet path', () => {
  assert.equal(isSilentWaveDone(base), true)
  assert.equal(isSilentWaveDone({ ...base, sawToolInWave: true }), false)
  assert.equal(isSilentWaveDone({ ...base, sawToolInWave: true, openToolCount: 1 }), false)
  assert.equal(isSilentWaveDone({ ...base, quietFor: 1_000 }), false)
})

test('issue #463: streamed text without usage_update waits until fallbackMs instead of 3.5s text-quiet', () => {
  const wave = {
    openToolCount: 0,
    sawTextSinceTool: true,
    sawUsageAfterText: false,
    quietFor: 3_600,
    drainMs: 600,
    fallbackMs: 30_000,
  }
  assert.equal(isAcpWaveDone(wave), false, 'must not settle while streaming long tool arguments at 3.6s')
  assert.equal(isAcpWaveDone({ ...wave, sawUsageAfterText: true, quietFor: 600 }), true, 'settles promptly once usage_update arrives')
  assert.equal(isAcpWaveDone({ ...wave, sawUsageAfterText: true, quietFor: 500 }), false, 'waits for drainMs after usage_update')
  assert.equal(isAcpWaveDone({ ...wave, quietFor: 30_000 }), true, 'falls back only after fallbackMs cap')
  assert.equal(isAcpWaveDone({ ...wave, openToolCount: 1, quietFor: 60_000 }), false, 'never settles while a tool is open')
})
