import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  bindVerificationAccountHint,
  extractHttpsActionUrlFromText,
} from '../../src/common/action-url.ts'

test('extractHttpsActionUrlFromText prefers validation_url/appeal_url/accounts.google.com over support.google.com', () => {
  const payload = JSON.stringify({
    error: {
      code: 403,
      status: 'PERMISSION_DENIED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.Help',
          links: [
            { description: 'Learn more', url: 'https://support.google.com/accounts?p=al_alert' },
            {
              description: 'Verify your account',
              url: 'https://accounts.google.com/v3/signin/continue?plt=tok123&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser',
            },
          ],
        },
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'VALIDATION_REQUIRED',
          metadata: {
            validation_learn_more_url: 'https://support.google.com/accounts?p=al_alert',
            validation_url: 'https://accounts.google.com/v3/signin/continue?plt=tok123&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser',
          },
        },
      ],
    },
  })
  assert.equal(
    extractHttpsActionUrlFromText(payload),
    'https://accounts.google.com/v3/signin/continue?plt=tok123&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser',
  )

  const cliText = 'Learn more: https://support.google.com/accounts?p=al_alert\nVerify: https://accounts.google.com/v3/signin/continue?plt=cli456&authuser'
  assert.equal(
    extractHttpsActionUrlFromText(cliText),
    'https://accounts.google.com/v3/signin/continue?plt=cli456&authuser',
  )
})

test('bindVerificationAccountHint fills empty authuser with account email while keeping non-empty authuser and non-Google URLs unchanged', () => {
  const raw = 'https://accounts.google.com/v3/signin/continue?plt=abc123&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser'
  const bound = bindVerificationAccountHint(raw, 'g986465568@gmail.com')
  const parsed = new URL(bound)
  assert.equal(parsed.origin + parsed.pathname, 'https://accounts.google.com/v3/signin/continue')
  assert.equal(parsed.searchParams.get('plt'), 'abc123')
  assert.equal(parsed.searchParams.get('authuser'), 'g986465568@gmail.com')

  const noParam = 'https://accounts.google.com/v3/signin/continue?plt=abc123'
  assert.equal(new URL(bindVerificationAccountHint(noParam, 'g98@gmail.com')).searchParams.get('authuser'), 'g98@gmail.com')

  const explicit = 'https://accounts.google.com/v3/signin/continue?plt=abc123&authuser=other%40gmail.com'
  assert.equal(bindVerificationAccountHint(explicit, 'g98@gmail.com'), explicit)

  const appeal = 'https://forms.gle/abc123'
  assert.equal(bindVerificationAccountHint(appeal, 'g98@gmail.com'), appeal)
  assert.equal(bindVerificationAccountHint(raw, ''), raw)
})
