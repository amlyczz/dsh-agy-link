// Issue #373: compaction card afterTokens must not use a flat chars/3.5
// estimate that ignores CJK text and fixed context overhead.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimatePromptTokens } from '../../src/common/token-estimate.ts'

test('estimatePromptTokens accounts for CJK and mixed prompts', () => {
  assert.equal(estimatePromptTokens(''), 0)
  assert.equal(estimatePromptTokens('a'.repeat(350)), 100)
  assert.equal(estimatePromptTokens('中'.repeat(1_000)), 1_000)
  assert.equal(estimatePromptTokens('a'.repeat(350) + '中'.repeat(100)), 200)
  assert.ok(estimatePromptTokens('中'.repeat(1_000)) > Math.round(1_000 / 3.5) * 3)
})
