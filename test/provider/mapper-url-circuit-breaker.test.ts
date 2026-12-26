import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventMapper } from '../../src/provider/mapper/event-mapper.ts'
import {
  GROUNDING_URL_MARKER,
  GROUNDING_URL_MAX_LENGTH,
  STREAMED_URL_MAX_LENGTH,
  StreamUrlCircuitBreaker,
  sanitizeStreamedUrls,
  suffixDelta,
  URL_TRUNCATED_NOTICE,
} from '../../src/provider/mapper/text.ts'

const GROUNDING_PREFIX = `https://${GROUNDING_URL_MARKER}`
const PERIOD = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWX' // 60 chars

function urlWithLength(prefix: string, length: number, filler = 'a'): string {
  assert.ok(length >= prefix.length, 'length must cover prefix')
  return prefix + filler.repeat(length - prefix.length)
}

function repeatUrl(prefix: string, totalLength: number, period: string): string {
  const bodyLength = totalLength - prefix.length
  assert.ok(bodyLength >= 0)
  return prefix + period.repeat(Math.ceil(bodyLength / period.length)).slice(0, bodyLength)
}

function feedInChunks(text: string, chunkSize: number): string {
  const breaker = new StreamUrlCircuitBreaker()
  let out = ''
  for (let i = 0; i < text.length; i += chunkSize) out += breaker.feed(text.slice(i, i + chunkSize))
  out += breaker.flush()
  return out
}

function textDeltas(chunks: readonly { type: string; text?: string }[]): string {
  return chunks
    .filter((c) => c.type === 'text-delta')
    .map((c) => c.text ?? '')
    .join('')
}

function resultEvent(absIndex: number) {
  return {
    kind: 'result' as const,
    conversationId: 'c1',
    ok: true,
    response: '',
    usage: {},
    raw: {},
  }
}

test('breaker truncates a same-line NewsBreak grounding runaway after a normal IGN link (fragments)', () => {
  const runaway = repeatUrl(GROUNDING_PREFIX, 350_000, PERIOD)
  const raw = `[IGN](https://ign.example/article) [NewsBreak](${runaway}) trailing ok\nnext line`
  const expected =
    `[IGN](https://ign.example/article) [NewsBreak](${runaway.slice(0, GROUNDING_URL_MAX_LENGTH)})` +
    `${URL_TRUNCATED_NOTICE} trailing ok\nnext line`

  const out = feedInChunks(raw, 160)
  assert.equal(out, expected)
  assert.ok(out.length < 2000)
  assert.ok(out.includes('[IGN](https://ign.example/article)'))
  assert.equal(out.includes('))'), false)
  assert.equal(out.split(URL_TRUNCATED_NOTICE).length - 1, 1)
})

test('sanitizeStreamedUrls snapshot grows idempotently from 500 to 1200 to 350000 chars', () => {
  const runaway = repeatUrl(GROUNDING_PREFIX, 350_000, PERIOD)
  const tail = ' trailing ok\nnext line'
  const full = `[IGN](https://ign.example/article) [NewsBreak](${runaway})${tail}`
  const lengths = [500, 1200, 350_000, full.length]
  let prev = ''
  let accumulated = ''
  const deltas: string[] = []
  for (const length of lengths) {
    const processed = sanitizeStreamedUrls(full.slice(0, length))
    const delta = suffixDelta(prev, processed)
    deltas.push(delta)
    accumulated += delta
    prev = processed
  }
  const expected =
    `[IGN](https://ign.example/article) [NewsBreak](${runaway.slice(0, GROUNDING_URL_MAX_LENGTH)})` +
    `${URL_TRUNCATED_NOTICE}${tail}`
  assert.equal(accumulated, expected)
  assert.equal(sanitizeStreamedUrls(full), expected)
  assert.equal(deltas[2], '', '350000-char snapshot adds nothing after the 1200-char snapshot was truncated')
  assert.equal(deltas[3], tail, 'only text after the closing delimiter is emitted once the link is closed')
})

test('breaker truncates two consecutive runaway grounding links independently (seq 105)', () => {
  const first = repeatUrl(GROUNDING_PREFIX, 359_941, PERIOD.slice(0, 47))
  const second = repeatUrl(GROUNDING_PREFIX, 347_299, PERIOD.slice(0, 15))
  const raw = `[First](${first}) [Second](${second}) end`
  const expected =
    `[First](${first.slice(0, GROUNDING_URL_MAX_LENGTH)})${URL_TRUNCATED_NOTICE} ` +
    `[Second](${second.slice(0, GROUNDING_URL_MAX_LENGTH)})${URL_TRUNCATED_NOTICE} end`
  const out = feedInChunks(raw, 257)
  assert.equal(out, expected)
  assert.equal(out.includes('))'), false)
})

test('breaker caps ordinary http(s) URLs at 4096 in markdown and bare forms', () => {
  const httpsUrl = urlWithLength('https://example.com/', STREAMED_URL_MAX_LENGTH + 500)
  const expectedLink = `[x](${httpsUrl.slice(0, STREAMED_URL_MAX_LENGTH)})${URL_TRUNCATED_NOTICE} after`
  assert.equal(feedInChunks(`[x](${httpsUrl}) after`, 333), expectedLink)

  const expectedBare = `see ${httpsUrl.slice(0, STREAMED_URL_MAX_LENGTH)}${URL_TRUNCATED_NOTICE} after`
  assert.equal(feedInChunks(`see ${httpsUrl} after`, 333), expectedBare)

  const httpUrl = urlWithLength('http://example.com/', STREAMED_URL_MAX_LENGTH + 1, 'b')
  assert.equal(feedInChunks(`[h](${httpUrl})`, 100), `[h](${httpUrl.slice(0, STREAMED_URL_MAX_LENGTH)})${URL_TRUNCATED_NOTICE}`)
})

test('breaker caps exactly beyond the limit and leaves URLs at/below the limit untouched', () => {
  const groundingAtLimit = urlWithLength(GROUNDING_PREFIX, GROUNDING_URL_MAX_LENGTH)
  const groundingAtLimitRaw = `[ok](${groundingAtLimit}) end`
  assert.equal(sanitizeStreamedUrls(groundingAtLimitRaw), groundingAtLimitRaw)
  assert.equal(feedInChunks(groundingAtLimitRaw, 1), groundingAtLimitRaw)

  const groundingOver = groundingAtLimit + 'z'
  assert.equal(
    feedInChunks(`[no](${groundingOver}) end`, 1),
    `[no](${groundingAtLimit})${URL_TRUNCATED_NOTICE} end`,
  )

  const httpsAtLimit = urlWithLength('https://example.org/', STREAMED_URL_MAX_LENGTH)
  const httpsAtLimitRaw = `[ok](${httpsAtLimit}) end`
  assert.equal(sanitizeStreamedUrls(httpsAtLimitRaw), httpsAtLimitRaw)
  const httpsOver = httpsAtLimit + 'z'
  assert.equal(
    sanitizeStreamedUrls(`[no](${httpsOver}) end`),
    `[no](${httpsAtLimit})${URL_TRUNCATED_NOTICE} end`,
  )

  const plain = 'See https://example.com/a and [x](http://example.com/b) end'
  assert.equal(sanitizeStreamedUrls(plain), plain)
})

test('breaker survives single-character chunks and classifies split grounding URLs', () => {
  const grounding = urlWithLength(GROUNDING_PREFIX, 1500)
  const raw = `[g](${grounding}) tail`
  assert.equal(
    feedInChunks(raw, 1),
    `[g](${grounding.slice(0, GROUNDING_URL_MAX_LENGTH)})${URL_TRUNCATED_NOTICE} tail`,
  )

  const normal = urlWithLength(GROUNDING_PREFIX, 800)
  const normalRaw = `[ok](${normal}) tail`
  assert.equal(feedInChunks(normalRaw, 1), normalRaw)

  const upperPrefix = 'HTTPS://VERTEXAISEARCH.CLOUD.GOOGLE.COM/GROUNDING-API-REDIRECT/'
  const upper = urlWithLength(upperPrefix, 1100, 'q')
  assert.equal(
    feedInChunks(`[u](${upper}) tail`, 1),
    `[u](${upper.slice(0, GROUNDING_URL_MAX_LENGTH)})${URL_TRUNCATED_NOTICE} tail`,
  )

  const normalHttps = urlWithLength('https://example.com/', 1200)
  const normalHttpsRaw = `[ok](${normalHttps}) tail`
  assert.equal(feedInChunks(normalHttpsRaw, 7), normalHttpsRaw)
})

test('breaker handles angle-bracketed destinations and bare URL punctuation', () => {
  const grounding = urlWithLength(GROUNDING_PREFIX, 1500)
  const raw = `[a](<${grounding}>) and [ok](<https://example.com/x>) end`
  const expected =
    `[a](<${grounding.slice(0, GROUNDING_URL_MAX_LENGTH)}>)${URL_TRUNCATED_NOTICE} ` +
    'and [ok](<https://example.com/x>) end'
  assert.equal(feedInChunks(raw, 7), expected)

  const httpsUrl = urlWithLength('https://example.com/', STREAMED_URL_MAX_LENGTH + 20)
  assert.equal(
    feedInChunks(`(see ${httpsUrl}) next`, 211),
    `(see ${httpsUrl.slice(0, STREAMED_URL_MAX_LENGTH)}${URL_TRUNCATED_NOTICE}) next`,
  )
  assert.equal(
    feedInChunks(`[no](${grounding})) next`, 7),
    `[no](${grounding.slice(0, GROUNDING_URL_MAX_LENGTH)})${URL_TRUNCATED_NOTICE}) next`,
  )
})

test('breaker leaves URLs inside backtick and tilde code fences untouched', () => {
  const longHttps = urlWithLength('https://example.com/', 5000)
  const longGrounding = urlWithLength(GROUNDING_PREFIX, 5000)
  const block =
    '```\n' +
    `${longHttps}\n` +
    `${longGrounding}\n` +
    '```\n' +
    `[post](${longGrounding}) end\n`
  const expectedBlock =
    '```\n' +
    `${longHttps}\n` +
    `${longGrounding}\n` +
    '```\n' +
    `[post](${longGrounding.slice(0, GROUNDING_URL_MAX_LENGTH)})${URL_TRUNCATED_NOTICE} end\n`
  assert.equal(feedInChunks(block, 2), expectedBlock)

  const tildeBlock = `~~~js\n${longHttps}\n${longGrounding}\n~~~\nafter tilde\n`
  assert.equal(feedInChunks(tildeBlock, 5), tildeBlock)

  // A 3-backtick line does not close a 4-backtick fence.
  const nested = '````\n' + `${longHttps}\n` + '```\n' + `${longGrounding}\n` + '````\nafter\n'
  assert.equal(feedInChunks(nested, 3), nested)
})

test('breaker never truncates data:image URIs', () => {
  const dataUri = 'data:image/png;base64,' + 'A'.repeat(5000)
  const raw = `![img](${dataUri}) and ${dataUri} end`
  assert.equal(feedInChunks(raw, 97), raw)
  assert.equal(sanitizeStreamedUrls(raw), raw)
})

test('breaker reset/flush clears dropping state and held scheme prefixes', () => {
  const breaker = new StreamUrlCircuitBreaker()
  const runaway = urlWithLength(GROUNDING_PREFIX, 1500)
  const first = breaker.feed(`[A](${runaway}`)
  assert.ok(first.endsWith(URL_TRUNCATED_NOTICE))
  assert.equal(breaker.feed('still-dropping-more'), '')
  breaker.reset()
  assert.equal(breaker.feed('ok https://example.com/short'), 'ok https://example.com/short')
  assert.equal(breaker.flush(), '')

  const schemeBreaker = new StreamUrlCircuitBreaker()
  assert.equal(schemeBreaker.feed('x htt'), 'x ')
  assert.equal(schemeBreaker.flush(), 'htt')
  assert.equal(schemeBreaker.flush(), '')
  assert.equal(schemeBreaker.feed('plain'), 'plain')
})

test('EventMapper fragment stream truncates a runaway grounding URL and continues after delimiter', () => {
  const runaway = repeatUrl(GROUNDING_PREFIX, 350_000, PERIOD)
  const raw = `[IGN](https://ign.example/article) [NewsBreak](${runaway}) trailing ok\nnext line`
  const expected =
    `[IGN](https://ign.example/article) [NewsBreak](${runaway.slice(0, GROUNDING_URL_MAX_LENGTH)})` +
    `${URL_TRUNCATED_NOTICE} trailing ok\nnext line`
  const mapper = new EventMapper({ runId: 'r-url-frag', cutOnTool: true })
  const chunks: { type: string; text?: string }[] = []
  let absIndex = 0
  for (let i = 0; i < raw.length; i += 160) {
    chunks.push(
      ...mapper.map(
        { kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: raw.slice(i, i + 160) },
        absIndex++,
      ) as unknown as { type: string; text?: string }[],
    )
  }
  chunks.push(...(mapper.map(resultEvent(absIndex++), absIndex) as unknown as { type: string; text?: string }[]))
  const out = textDeltas(chunks)
  assert.equal(out, expected)
  assert.equal(out.includes('))'), false)
})

test('EventMapper cumulative snapshots stay idempotent as a runaway grounding URL grows to 350000 chars', () => {
  const runaway = repeatUrl(GROUNDING_PREFIX, 350_000, PERIOD)
  const tail = ' trailing ok\nnext line'
  const raw = `[IGN](https://ign.example/article) [NewsBreak](${runaway})${tail}`
  const expected =
    `[IGN](https://ign.example/article) [NewsBreak](${runaway.slice(0, GROUNDING_URL_MAX_LENGTH)})` +
    `${URL_TRUNCATED_NOTICE}${tail}`
  const mapper = new EventMapper({ runId: 'r-url-snap', cutOnTool: true })
  const deltas: string[] = []
  let absIndex = 0
  for (const length of [500, 1200, 350_000, raw.length]) {
    const chunks = [...mapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', text: raw.slice(0, length) }, absIndex++)]
    deltas.push(textDeltas(chunks as unknown as { type: string; text?: string }[]))
  }
  const resultChunks = [...mapper.map(resultEvent(absIndex++), absIndex)]
  assert.deepEqual(deltas[2], '')
  assert.equal(deltas[3], tail)
  assert.equal(deltas.join('') + textDeltas(resultChunks as unknown as { type: string; text?: string }[]), expected)
  assert.equal(deltas.join('').split(URL_TRUNCATED_NOTICE).length - 1, 1)
})

test('EventMapper truncation state does not leak across steps', () => {
  const runaway = urlWithLength(GROUNDING_PREFIX, 1500)
  const mapper = new EventMapper({ runId: 'r-url-steps', cutOnTool: true })
  const c1 = [...mapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: `[A](${runaway}` }, 0)]
  const c2 = [
    ...mapper.map(
      { kind: 'step', stepKey: 's2', stepKind: 'text', fragment: true, text: 'hello [B](https://example.com/ok)' },
      1,
    ),
  ]
  const c3 = [
    ...mapper.map(
      { kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: ' and [C](https://example.com/c)' },
      2,
    ),
  ]
  const result = [...mapper.map(resultEvent(3), 3)]
  const all = [...c1, ...c2, ...c3, ...result]
  const out = textDeltas(all as unknown as { type: string; text?: string }[])
  const expected =
    `[A](${runaway.slice(0, GROUNDING_URL_MAX_LENGTH)})${URL_TRUNCATED_NOTICE}` +
    'hello [B](https://example.com/ok) and [C](https://example.com/c)'
  assert.equal(out, expected)
})

test('EventMapper keeps streaming reasoning and later text after a truncated runaway link', () => {
  const runaway = urlWithLength(GROUNDING_PREFIX, 5000)
  const mapper = new EventMapper({ runId: 'r-url-resume', cutOnTool: true })
  const c1 = [...mapper.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: `[A](${runaway}` }, 0)]
  const c2 = [
    ...mapper.map(
      { kind: 'step', stepKey: 's2', stepKind: 'thinking', fragment: true, text: 'reasoning after truncation' },
      1,
    ),
  ]
  const c3 = [
    ...mapper.map(
      { kind: 'step', stepKey: 's3', stepKind: 'text', fragment: true, text: 'resumed [C](https://example.com/ok)' },
      2,
    ),
  ]
  const result = [...mapper.map(resultEvent(3), 3)]
  const all = [...c1, ...c2, ...c3, ...result] as unknown as { type: string; text?: string }[]
  assert.equal(
    textDeltas(all),
    `[A](${runaway.slice(0, GROUNDING_URL_MAX_LENGTH)})${URL_TRUNCATED_NOTICE}` +
      'resumed [C](https://example.com/ok)',
  )
  const reasoning = all
    .filter((c) => c.type === 'reasoning-delta')
    .map((c) => c.text ?? '')
    .join('')
  assert.equal(reasoning, 'reasoning after truncation')
})

test('balanced parentheses inside runaway URLs do not leak past the cap', () => {
  const withParenBeforeCap = `[A](https://example.org/a(b)/${'x'.repeat(350_000)}) end`
  const outA = sanitizeStreamedUrls(withParenBeforeCap)
  assert.ok(outA.length <= STREAMED_URL_MAX_LENGTH + 32, `unexpected length ${outA.length}`)
  assert.ok(outA.endsWith(`)${URL_TRUNCATED_NOTICE} end`), `unexpected tail: ${outA.slice(-32)}`)

  const withParenAfterCap = `[A](https://example.org/${'x'.repeat(4200)}(a)${'y'.repeat(350_000)}) end`
  const outB = sanitizeStreamedUrls(withParenAfterCap)
  assert.ok(outB.length <= STREAMED_URL_MAX_LENGTH + 32, `unexpected length ${outB.length}`)
  assert.ok(outB.endsWith(`)${URL_TRUNCATED_NOTICE} end`), `unexpected tail: ${outB.slice(-32)}`)
})

test('EventMapper flushes cross-step fragment tails and avoids duplicate notices on fragment->snapshot', () => {
  const cross = new EventMapper({ runId: 'r-cross', cutOnTool: true })
  const crossChunks = [
    ...cross.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: 'English' }, 0),
    ...cross.map({ kind: 'step', stepKey: 's2', stepKind: 'text', fragment: false, text: ' word' }, 1),
    ...cross.map(resultEvent(2), 2),
  ] as unknown as { type: string; text?: string }[]
  assert.equal(textDeltas(crossChunks), 'English word')

  const line = `[NewsBreak](${urlWithLength(GROUNDING_PREFIX, 2400)}) after.`
  const same = new EventMapper({ runId: 'r-same', cutOnTool: true })
  const sameChunks: { type: string; text?: string }[] = []
  const half = line.slice(0, 1500)
  for (let i = 0; i < half.length; i += 200) {
    sameChunks.push(
      ...(same.map(
        { kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: half.slice(i, i + 200) },
        0,
      ) as unknown as { type: string; text?: string }[]),
    )
  }
  sameChunks.push(
    ...(same.map(
      { kind: 'step', stepKey: 's1', stepKind: 'text', fragment: false, text: line },
      1,
    ) as unknown as { type: string; text?: string }[]),
  )
  sameChunks.push(...(same.map(resultEvent(2), 2) as unknown as { type: string; text?: string }[]))
  const out = textDeltas(sameChunks)
  assert.equal(out, sanitizeStreamedUrls(line))
  assert.equal((out.match(/链接过长已截断/g) ?? []).length, 1)
})

test('escaped parens, inline backtick code spans, interleaved steps, and result fallback stay bounded', () => {
  // Backslash-escaped `\)` inside ordinary Markdown URL destination
  const escaped = `[A](https://example.org/a\\)b/${'x'.repeat(350_000)}) end`
  const outEsc = sanitizeStreamedUrls(escaped)
  assert.ok(outEsc.length <= STREAMED_URL_MAX_LENGTH + 32, `escaped len=${outEsc.length}`)
  assert.ok(outEsc.endsWith(`)${URL_TRUNCATED_NOTICE} end`), `escaped tail=${outEsc.slice(-32)}`)

  // Inline ```txt``` span at line start must not act as an unclosed fenced code block
  const inlineCode = `\`\`\`txt\`\`\`\n[A](${urlWithLength(GROUNDING_PREFIX, 350_000)}) end`
  const outCode = sanitizeStreamedUrls(inlineCode)
  assert.ok(outCode.length <= GROUNDING_URL_MAX_LENGTH + 64, `inlineCode len=${outCode.length}`)
  assert.ok(outCode.endsWith(`)${URL_TRUNCATED_NOTICE} end`))

  // Interleaved steps: s1 runaway -> s2 text -> s1 continues dropping the same URL
  const interleaved = new EventMapper({ runId: 'r-interleave', cutOnTool: true })
  const part1 = `[A](${urlWithLength(GROUNDING_PREFIX, 2000)}`
  const part2 = 'x'.repeat(350_000) + ') done'
  const iChunks = [
    ...interleaved.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: part1 }, 0),
    ...interleaved.map({ kind: 'step', stepKey: 's2', stepKind: 'text', fragment: true, text: ' [note]' }, 1),
    ...interleaved.map({ kind: 'step', stepKey: 's1', stepKind: 'text', fragment: true, text: part2 }, 2),
    ...interleaved.map(resultEvent(3), 3),
  ] as unknown as { type: string; text?: string }[]
  const iOut = textDeltas(iChunks)
  assert.ok(iOut.length <= GROUNDING_URL_MAX_LENGTH + 80, `interleaved len=${iOut.length}`)
  assert.ok(iOut.endsWith(' done'), `interleaved tail=${iOut.slice(-40)}`)

  // Result-only fallback (no text steps) also runs through the URL breaker
  const resOnly = new EventMapper({ runId: 'r-result-only', cutOnTool: true })
  const rOut = textDeltas(
    [
      ...resOnly.map(
        { ...resultEvent(0), response: `[A](${urlWithLength(GROUNDING_PREFIX, 350_000)}) end` },
        0,
      ),
    ] as unknown as {
      type: string
      text?: string
    }[],
  )
  assert.ok(rOut.length <= GROUNDING_URL_MAX_LENGTH + 40, `result-only len=${rOut.length}`)
  assert.ok(rOut.endsWith(`)${URL_TRUNCATED_NOTICE} end`))
})
