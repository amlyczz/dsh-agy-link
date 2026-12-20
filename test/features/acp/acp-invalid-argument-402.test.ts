// Issue #402: mid-turn INVALID_ARGUMENT (code 400) after real output is a
// transient upstream banner; immediate zero-output 400 must stay non-retryable.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isAgyFailureBanner, isTransientUpstreamBanner } from '../../../src/common/types.ts'
import { isMidTurnTransientUpstreamBanner } from '../../../src/features/acp/settle.ts'

test('issue #402: mid-turn 400 banner is recognized, retried only mid-turn, and not globally transient', () => {
  const invalidArgument = '⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.'
  assert.equal(isAgyFailureBanner(invalidArgument), true)
  assert.equal(isTransientUpstreamBanner(invalidArgument), false, 'zero-output immediate 400 must remain non-retryable')
  assert.equal(isMidTurnTransientUpstreamBanner(invalidArgument), true, 'mid-turn 400 after real output is retried')
  assert.equal(isMidTurnTransientUpstreamBanner('⚠ NOT_FOUND (code 404)'), true)
  assert.equal(isMidTurnTransientUpstreamBanner('⚠ You do not have a valid license of this product.'), false)
})
