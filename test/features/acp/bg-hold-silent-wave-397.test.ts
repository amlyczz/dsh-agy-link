import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isSilentWaveDone } from '../../../src/features/acp/bg-hold.ts'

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
