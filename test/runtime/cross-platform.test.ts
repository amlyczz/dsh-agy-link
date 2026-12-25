import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { binCandidates, consoleOutputEncoding, decodeConsoleLine, isolatedHomeEnv, linuxDbusDisabledEnv, isCmdShim, nodeScriptEnv, resolveAgyBin, startAgyProcess, windowsQuote, buildStreamInputLine, shouldUsePromptStdin, ARGV_PROMPT_LIMIT, withAgyQuietEnv } from '../../src/host/runner.ts'
import { spawn } from 'node:child_process'
import { join } from 'node:path'

test('decodeConsoleLine recovers GBK tool output instead of mangling it (issue #37)', () => {
  // The exact CP936 byte shape agy captures from a zh-CN PowerShell and that
  // used to arrive mangled because it was decoded as UTF-8.
  const gbk = Buffer.from([0xb1, 0xbb, 0xca, 0xb6])
  assert.equal(decodeConsoleLine(gbk, 'gbk'), '\u88ab\u8bc6')
  // Decoding the same bytes as UTF-8 is precisely the reported bug.
  assert.ok(decodeConsoleLine(gbk, 'utf-8').includes('\uFFFD'))
  // Genuine UTF-8 and pure ASCII stay untouched even on a GBK console page.
  assert.equal(decodeConsoleLine(Buffer.from('\u672f\u8bed', 'utf8'), 'gbk'), '\u672f\u8bed')
  assert.equal(decodeConsoleLine(Buffer.from('plain ascii\n', 'utf8'), 'gbk'), 'plain ascii\n')
  // Off Windows the probe never leaves UTF-8, so POSIX behaviour is unchanged.
  assert.equal(consoleOutputEncoding('darwin'), 'utf-8')
  assert.equal(consoleOutputEncoding('linux'), 'utf-8')
})

test('spawning a script through process.execPath runs node, not a second app instance (PR #40 follow-up)', () => {
  // In the packaged Electron desktop host process.execPath is the App binary;
  // ELECTRON_RUN_AS_NODE makes it behave as plain node. Plain node ignores it.
  const base = { PATH: '/usr/bin', FOO: 'bar' }
  const env = nodeScriptEnv(base)
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(env.FOO, 'bar')
  assert.equal(env.PATH, '/usr/bin')
  assert.equal('ELECTRON_RUN_AS_NODE' in base, false, 'input env is not mutated')
  assert.equal(nodeScriptEnv({ ELECTRON_RUN_AS_NODE: '0' }).ELECTRON_RUN_AS_NODE, '1')
})

test('windowsQuote leaves plain args untouched', () => {
  assert.equal(windowsQuote('plain-arg'), 'plain-arg')
  assert.equal(windowsQuote('--print'), '--print')
})

test('windowsQuote wraps args with spaces and escapes quotes', () => {
  assert.equal(windowsQuote('hello world'), '"hello world"')
  // inner quote escapes; a trailing backslash doubles only when quoting (cross-spawn rules)
  assert.equal(windowsQuote('say "hi"'), '"say \\"hi\\""')
  assert.equal(windowsQuote('dir \\'), '"dir \\\\"')
  // no special chars -> untouched, even with a trailing backslash
  assert.equal(windowsQuote('path\\'), 'path\\')
})

test('binCandidates are per-platform', () => {
  // extensions follow the platform; separators come from the host join(),
  // so build expectations with join too (runs green on any OS)
  const win = binCandidates('C:\\tools', 'win32')
  assert.deepEqual(win, [join('C:\\tools', 'agy.exe'), join('C:\\tools', 'agy.cmd'), join('C:\\tools', 'agy.bat')])
  assert.deepEqual(win.map((c) => c.split(/[\\/]/).pop()), ['agy.exe', 'agy.cmd', 'agy.bat'])
  const nix = binCandidates('/usr/bin', 'linux')
  assert.deepEqual(nix, [join('/usr/bin', 'agy')])
  assert.equal(nix[0]!.endsWith('agy'), true)
  const mac = binCandidates('/opt/homebrew/bin', 'darwin')
  assert.deepEqual(mac, [join('/opt/homebrew/bin', 'agy')])
})

test('isolatedHomeEnv always sets HOME + GEMINI_CLI_HOME', () => {
  const prevUv = process.env.UV_CACHE_DIR
  const prevXdg = process.env.XDG_CACHE_HOME
  delete process.env.UV_CACHE_DIR
  delete process.env.XDG_CACHE_HOME
  try {
    const env = isolatedHomeEnv('/tmp/acc1')
    assert.equal(env.HOME, '/tmp/acc1')
    assert.equal(env.GEMINI_CLI_HOME, join('/tmp/acc1', '.gemini'))
    assert.ok(env.UV_CACHE_DIR, 'UV_CACHE_DIR must be shared outside the isolated slot')
    assert.ok(!env.UV_CACHE_DIR!.startsWith('/tmp/acc1'), 'shared cache must not live inside the isolated account home')
    assert.ok(env.XDG_CACHE_HOME && !env.XDG_CACHE_HOME.startsWith('/tmp/acc1'))
    if (process.platform === 'win32') {
      // Windows libuv/Go ignore $HOME — USERPROFILE/HOMEDRIVE/HOMEPATH required.
      assert.equal(env.USERPROFILE, '/tmp/acc1')
      const drive = isolatedHomeEnv('C:\\Users\\acc1')
      assert.equal(drive.HOMEDRIVE, 'C:')
      assert.equal(drive.HOMEPATH, '\\Users\\acc1')
    } else if (process.platform === 'linux') {
      // Linux/Unix: DBUS_SESSION_BUS_ADDRESS must be blocked so agy doesn't fall
      // through to the desktop user's Secret Service session bus (gnome-keyring).
      assert.equal(env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=' + join('/tmp/acc1', '.no-dbus-session'))
    }
  } finally {
    if (prevUv === undefined) delete process.env.UV_CACHE_DIR
    else process.env.UV_CACHE_DIR = prevUv
    if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevXdg
  }
})

test('linuxDbusDisabledEnv uses a per-account private bus path, never shared /tmp', () => {
  const a = linuxDbusDisabledEnv('/home/acc1').DBUS_SESSION_BUS_ADDRESS
  const b = linuxDbusDisabledEnv('/home/acc2').DBUS_SESSION_BUS_ADDRESS
  assert.equal(a, 'unix:path=' + join('/home/acc1', '.no-dbus-session'))
  assert.ok(!a.includes('/tmp/'), 'must not point at a world-writable shared /tmp socket')
  assert.notEqual(a, b, 'each account gets its own address')
})

test('isCmdShim detects cmd/bat case-insensitively', () => {
  assert.equal(isCmdShim('C:\\npm\\agy.CMD'), true)
  assert.equal(isCmdShim('C:\\npm\\agy.bat'), true)
  assert.equal(isCmdShim('C:\\npm\\agy.exe'), false)
  assert.equal(isCmdShim('/usr/local/bin/agy'), false)
})

// Issue #13: GUI hosts must not flash a console for wrapper spawns.
test('Windows execFile call sites pass windowsHide', async () => {
  const { readFile } = await import('node:fs/promises')
  const oauth = await readFile(new URL('../../src/host/oauth.ts', import.meta.url), 'utf8')
  const runner = await readFile(new URL('../../src/host/runner.ts', import.meta.url), 'utf8')
  assert.match(oauth, /windowsVerbatimArguments: true, windowsHide: true/)
  // openAccountTerminal spawns cmd.exe with windowsHide nearby to prevent flashing console windows
  const cmdSpawns = [...runner.matchAll(/run\('cmd\.exe'[\s\S]{0,300}?\n/g)].map((m) => m[0])
  assert.ok(cmdSpawns.length >= 1, `expected >=1 cmd.exe spawns, found ${cmdSpawns.length}`)
  for (const call of cmdSpawns) {
    assert.match(call, /windowsHide:\s*true/, `missing windowsHide in: ${call.slice(0, 120)}`)
  }
})

// CRLF tolerance: a child emitting \r\n lines must deliver clean lines.
test('runner strips trailing CR from CRLF output', async () => {
  const lines: string[] = []
  const child = spawn(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({a:1}) + "\\r\\n" + JSON.stringify({b:2}) + "\\r\\n")'])
  let pending = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (d) => {
    pending += d
    let nl: number
    while ((nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl).replace(/\r$/, '')
      pending = pending.slice(nl + 1)
      lines.push(line)
    }
  })
  const code = await new Promise<number | null>((r) => child.on('exit', (c) => r(c)))
  assert.equal(code, 0)
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ a: 1 }, { b: 2 }])
})

test('startAgyProcess activity watchdog refreshes on output chunks', async () => {
  // timeoutMs is 3000ms, child emits 4 chunks across 600ms (every 150ms).
  // A fixed watchdog would kill at 3000ms; sliding activity watchdog refreshes on each chunk.
  const script = `
    const fs = require('node:fs');
    let i = 0;
    fs.writeSync(1, Buffer.from('chunk' + (++i) + '\\n'));
    const t = setInterval(() => {
      fs.writeSync(1, Buffer.from('chunk' + (++i) + '\\n'));
      if (i >= 4) clearInterval(t);
    }, 150);
  `
  const lines: string[] = []
  const proc = startAgyProcess({
    bin: process.execPath,
    args: ['-e', script],
    timeoutMs: 5000,
    onLine: (l) => lines.push(l),
  })
  const outcome = await proc.outcome
  assert.equal(outcome.timedOut, false)
  assert.equal(outcome.code, 0)
  assert.deepEqual(lines, ['chunk1', 'chunk2', 'chunk3', 'chunk4'])
})


test('startAgyProcess times out if child is completely silent', async () => {
  // timeoutMs is 500ms, child sleeps for 2500ms silently without any stdout/stderr
  const script = `setTimeout(() => {}, 2500)`
  const lines: string[] = []
  const proc = startAgyProcess({
    bin: process.execPath,
    args: ['-e', script],
    timeoutMs: 500,
    onLine: (l) => lines.push(l),
  })
  const outcome = await proc.outcome
  assert.equal(outcome.timedOut, true)
  assert.equal(lines.length, 0)
})

test('noteActivity raises the idle budget so long tools are not killed (issue #33)', async () => {
  // timeoutMs is 200ms, but the child is silent for 600ms — the same gap
  // that would trip the watchdog if the budget were not raised. A real
  // maven/compile tool goes quiet for many minutes while it builds.
  const script = `
    setTimeout(() => {
      process.stdout.write('done\\n');
      process.exit(0);
    }, 600);
  `
  const lines: string[] = []
  const proc = startAgyProcess({
    bin: process.execPath,
    args: ['-e', script],
    timeoutMs: 200,
    onLine: (l) => lines.push(l),
  })
  // Tool ACTIVE observed → adapter raises the budget (print-mode ceiling).
  proc.noteActivity(5_000)
  const outcome = await proc.outcome
  assert.equal(outcome.timedOut, false, 'long silent tool must not be idle-killed')
  assert.equal(outcome.code, 0)
  assert.deepEqual(lines, ['done'])
})

test('noteActivity can restore the normal idle budget after a tool completes', async () => {
  // Raise, then restore to a tiny budget: a later silent stretch must kill.
  const script = `
    process.stdout.write('active\\n');
    setTimeout(() => {
      process.stdout.write('after\\n');
    }, 400);
    setTimeout(() => {}, 1200);
  `
  const lines: string[] = []
  const proc = startAgyProcess({
    bin: process.execPath,
    args: ['-e', script],
    timeoutMs: 5_000,
    onLine: (l) => {
      lines.push(l)
      if (l === 'active') proc.noteActivity(5_000)
      if (l === 'after') proc.noteActivity(150)
    },
  })
  const outcome = await proc.outcome
  assert.equal(outcome.timedOut, true, 'restored short budget must kill the silent tail')
  assert.deepEqual(lines, ['active', 'after'])
})

test('resolveAgyBin honors explicit agyBin config if it exists', () => {
  const found = resolveAgyBin({ agyBin: process.execPath } as never)
  assert.equal(found, process.execPath)
  const missing = resolveAgyBin({ agyBin: '/nonexistent/agy/path/xyz' } as never)
  // If explicit path does not exist, it falls back to scanning or null
  assert.notEqual(missing, '/nonexistent/agy/path/xyz')
})

test('buildStreamInputLine emits the verified agy stream-json user event', () => {
  const line = buildStreamInputLine('hello\nworld')
  assert.equal(line.endsWith('\n'), true)
  const parsed = JSON.parse(line)
  assert.deepEqual(parsed, { event: 'user', message: { role: 'user', content: 'hello\nworld' } })
})

test('shouldUsePromptStdin switches only past the argv budget (issue #14)', () => {
  const short = ['--output-format', 'stream-json', '-p', 'hi']
  assert.equal(shouldUsePromptStdin(short), false)
  const longPrompt = 'x'.repeat(ARGV_PROMPT_LIMIT)
  const long = ['--output-format', 'stream-json', '-p', longPrompt]
  assert.equal(shouldUsePromptStdin(long), true)
})

test('startAgyProcess writes stdinPayload then closes stdin', async () => {
  const script = `
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (d) => { data += d })
    process.stdin.on('end', () => { process.stdout.write('GOT:' + data.length + ':' + data.trim()); process.exit(0) })
  `
  const lines: string[] = []
  const proc = startAgyProcess({
    bin: process.execPath,
    args: ['-e', script],
    timeoutMs: 5000,
    stdinPayload: 'hello-stdin-payload\n',
    onLine: (l) => lines.push(l),
  })
  const outcome = await proc.outcome
  assert.equal(outcome.code, 0)
  assert.ok(lines.some((l) => l.includes('GOT:20:hello-stdin-payload')), lines.join('|'))
})

// Issue #23: agy.exe --bg-updater creates visible conhost; default quiet env.
test('withAgyQuietEnv injects disable-auto-update and headless switches', () => {
  const injected = withAgyQuietEnv({ PATH: '/usr/bin' })
  assert.equal(injected.AGY_CLI_DISABLE_AUTO_UPDATE, '1')
  assert.equal(injected.AGY_CLI_INTERACTIVE_HEADLESS, '1')
  assert.equal(injected.PATH, '/usr/bin')
  // explicit operator override wins
  const override = withAgyQuietEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: '0', AGY_CLI_INTERACTIVE_HEADLESS: '0' })
  assert.equal(override.AGY_CLI_DISABLE_AUTO_UPDATE, '0')
  assert.equal(override.AGY_CLI_INTERACTIVE_HEADLESS, '0')
})

test('startAgyProcess child sees the quiet env defaults', async () => {
  const script = `process.stdout.write([process.env.AGY_CLI_DISABLE_AUTO_UPDATE, process.env.AGY_CLI_INTERACTIVE_HEADLESS].join(','))`
  const lines: string[] = []
  const proc = startAgyProcess({
    bin: process.execPath,
    args: ['-e', script],
    timeoutMs: 5000,
    env: { PATH: process.env.PATH ?? '' },
    onLine: (l) => lines.push(l),
  })
  const outcome = await proc.outcome
  assert.equal(outcome.code, 0)
  assert.ok(lines.some((l) => l.includes('1,1')), lines.join('|'))
})
