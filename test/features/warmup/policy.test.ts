import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeWarmupError } from '../../../src/features/warmup/policy.ts'

const TOS_403_BODY = JSON.stringify({
  error: {
    code: 403,
    message: 'This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.',
    status: 'PERMISSION_DENIED',
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'TOS_VIOLATION', domain: 'cloudcode-pa.googleapis.com', metadata: { uiMessage: 'true', appeal_url: 'https://forms.gle/hGzM9MEUv2azZsrb9' } }],
  },
})

test('issue #112: TOS_VIOLATION (JSON or CLI warning text) is terminal and preserves appeal/validation URLs', () => {
  const info = describeWarmupError(403, TOS_403_BODY)
  assert.equal(info.terminal, true)
  assert.equal(info.appealUrl, 'https://forms.gle/hGzM9MEUv2azZsrb9')
  assert.ok(info.error.includes('TOS_VIOLATION'))
  assert.ok(info.error.includes('https://forms.gle/hGzM9MEUv2azZsrb9'))

  // CLI stream text notice shape (oh-my-pi #19343)
  const cliTos = describeWarmupError(1, '[warning] This service has been disabled in this account for violation of Terms of Service. Appeal at https://forms.gle/abc123XYZ')
  assert.equal(cliTos.terminal, true)
  assert.equal(cliTos.appealUrl, 'https://forms.gle/abc123XYZ')

  // VALIDATION_REQUIRED is non-terminal (never permanently bans), surfaces validation_url
  const valBody = JSON.stringify({ error: { details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: 'https://accounts.google.com/verify' } }] } })
  const valInfo = describeWarmupError(403, valBody)
  assert.equal(valInfo.terminal, false)
  assert.equal(valInfo.validationUrl, 'https://accounts.google.com/verify')
  assert.ok(valInfo.error.includes('https://accounts.google.com/verify'))

  assert.equal(describeWarmupError(403, 'rate limited').terminal, false)
  assert.equal(describeWarmupError(401, 'invalid_grant').terminal, false)
  assert.equal(
    describeWarmupError(403, '[warning] This service has been disabled in this account because the billing account is suspended. Top up prepaid credits to continue.').terminal,
    false,
  )
})
