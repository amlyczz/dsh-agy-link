// Adversarial regression tests for Phase 0-A security hardening invariants:
// GET route auth, proxy/settings redaction, /embed CSP sandbox + auth,
// UNC/existence-oracle pre-stat guard, fail-closed confinement, symlink opener guard,
// /agy recordInput: false, /auth homeDir confinement, and orphan MCP matching.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agyCommandDefinition } from '../../src/host/commands.ts'
import { pickOrphanMcpProcesses, type ProcessRow } from '../../src/host/boot-maintenance.ts'
import { handleEmbedRequest } from '../../src/host/embed-route.ts'
import {
  handleMediaRequest,
  handleOpenFile,
  isConfinementAllowed,
  isRemoteUncPath,
  resolveLocalMediaPath,
} from '../../src/host/media-route.ts'
import { authorizePluginRequest } from '../../src/host/media-http.ts'
import { maskProxyUrl, validateProxyUrl } from '../../src/common/proxy-validate.ts'
import { fakeReq, invoke, poolDouble, setup } from './http-contract-helpers.ts'

test('security P0: dynamic GET routes enforce DSH connection authentication (401/403)', async () => {
  const denyConn = { requestRejection: () => 401 as const }
  const s = setup({ connection: () => denyConn })
  for (const path of [
    '/plugins/agy-link/status',
    '/plugins/agy-link/pool',
    '/plugins/agy-link/qr',
    '/plugins/agy-link/session-view',
    '/plugins/agy-link/ecosystem',
    '/plugins/agy-link/btw/state',
    '/plugins/agy-link/orchestration',
    '/plugins/agy-link/embed',
  ]) {
    const res = await invoke(s.route(path), fakeReq('GET', '/?path=x.html'))
    assert.equal(res.status(), 401, `GET ${path} must reject unauthenticated callers`)
  }
})

test('security P0: /status and /pool mask proxy passwords, redact agySettings secrets, and preserve masked proxy on save', async () => {
  const secretProxy = 'http://alice:s3cr3tPass@127.0.0.1:7890'
  let storedProxy: string | undefined = secretProxy
  const poolData = () => ({
    version: 1,
    mode: 'sequential' as const,
    defaultCooldownMs: 900_000,
    maxCooldownMs: 3_600_000,
    systemProxy: 'http://sys:topsecret@127.0.0.1:8080',
    accounts: [
      { id: 'a1', alias: 'A1', dir: '/tmp/a1', enabled: true, createdAt: 1, proxyUrl: storedProxy },
    ],
  })
  const pool = poolDouble({
    getPoolData: poolData,
    getAccount: (id: unknown) => (id === 'a1' ? { id: 'a1', proxyUrl: storedProxy } : undefined),
    setAccountProxy: (_id: unknown, p: unknown) => { storedProxy = p as string | undefined },
  })
  const s = setup(
    { pool: pool.pool },
    { agySettings: '{"apiKey":"AIzaSySuperSecretKey12345678901234567890"}' },
  )

  const statusBody = (await s.call('/plugins/agy-link/status', fakeReq('GET', '/'))).json() as {
    agySettings: string
    pool: { systemProxy?: string; accounts: Array<{ proxyUrl?: string }> }
  }
  assert.equal(statusBody.agySettings.includes('AIzaSySuperSecretKey'), false)
  assert.equal(statusBody.pool.systemProxy, 'http://sys:***@127.0.0.1:8080')
  assert.equal(statusBody.pool.accounts[0]?.proxyUrl, 'http://alice:***@127.0.0.1:7890')

  const poolBody = (await s.call('/plugins/agy-link/pool', fakeReq('GET', '/'))).json() as {
    accounts: Array<{ proxyUrl?: string }>
  }
  assert.equal(poolBody.accounts[0]?.proxyUrl, 'http://alice:***@127.0.0.1:7890')

  // Resubmitting masked value keeps original stored secret intact.
  const keep = await s.call(
    '/plugins/agy-link/pool/proxy',
    fakeReq('POST', '/', { id: 'a1', proxyUrl: maskProxyUrl(secretProxy) }),
  )
  assert.equal(keep.status(), 200)
  assert.equal(storedProxy, secretProxy)

  // Invalid proxy scheme rejected.
  const bad = await s.call(
    '/plugins/agy-link/pool/proxy',
    fakeReq('POST', '/', { id: 'a1', proxyUrl: 'file:///etc/passwd' }),
  )
  assert.equal(bad.status(), 400)
  assert.ok(validateProxyUrl('javascript:alert(1)') !== null)
})

test('security P0: /embed enforces sandbox + form-action CSP and blocks remote UNC / out-of-root paths before stat', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sec-embed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const html = join(dir, 'widget.html')
  writeFileSync(html, '<html><body>hi</body></html>')

  let status = 0
  let headers: Record<string, string | number> = {}
  handleEmbedRequest(
    { url: '/plugins/agy-link/embed?path=' + encodeURIComponent(html) },
    { writeHead(s, h) { status = s; headers = h }, end() {} },
    { workspaceRoots: [dir] },
  )
  assert.equal(status, 200)
  const csp = String(headers['Content-Security-Policy'] ?? '')
  assert.match(csp, /sandbox allow-scripts/)
  assert.match(csp, /form-action 'none'/)
  assert.match(csp, /base-uri 'none'/)

  // Remote UNC rejected with 403 before disk access.
  let uncStatus = 0
  handleEmbedRequest(
    { url: '/plugins/agy-link/embed?path=' + encodeURIComponent('\\\\attacker.example\\share\\x.html') },
    { writeHead(s) { uncStatus = s }, end() {} },
    { workspaceRoots: [dir] },
  )
  assert.equal(uncStatus, 403)
})

test('security P0: media confinement blocks UNC, SECRET_FILE_RE, empty roots (fail-closed), existence oracle, and puts CSP on 206', (t) => {
  assert.equal(isRemoteUncPath('\\\\attacker.example\\share\\a.png'), true)
  assert.equal(isRemoteUncPath('//attacker.example/share/a.png'), true)
  assert.equal(isRemoteUncPath('\\\\wsl.localhost\\Ubuntu\\home\\a.png'), false)
  assert.equal(resolveLocalMediaPath('\\\\attacker.example\\share\\a.png'), null)

  assert.equal(isConfinementAllowed('/tmp/a.png', []), false, 'empty workspaceRoots must fail closed')
  assert.equal(isConfinementAllowed('/tmp/.npmrc'), false, 'SECRET_FILE_RE must be blocked')
  assert.equal(isConfinementAllowed('/tmp/server.pem'), false, 'PEM keys must be blocked')

  const dir = mkdtempSync(join(tmpdir(), 'agy-sec-media-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Non-existent out-of-root absolute path must return 403 (same as existing out-of-root), not 404.
  const nonExistentOutside = process.platform === 'win32'
    ? 'C:\\definitely-nonexistent-agy-dir-xyz\\secret.png'
    : '/definitely-nonexistent-agy-dir-xyz/secret.png'
  let oracleStatus = 0
  handleMediaRequest(
    { url: '/plugins/agy-link/media?path=' + encodeURIComponent(nonExistentOutside) },
    { writeHead(s) { oracleStatus = s }, end() {} },
    { workspaceRoots: [dir] },
  )
  assert.equal(oracleStatus, 403)

  // Range 206 carries CSP sandbox.
  const mp4 = join(dir, 'clip.mp4')
  writeFileSync(mp4, Buffer.alloc(64, 0x11))
  let rStatus = 0
  let rHeaders: Record<string, string | number> = {}
  handleMediaRequest(
    { url: '/plugins/agy-link/media?path=' + encodeURIComponent(mp4), headers: { range: 'bytes=0-15' } },
    {
      writeHead(s: number, h: Record<string, string | number>) { rStatus = s; rHeaders = h },
      end() {},
      on() { return this },
      once() { return this },
      emit() { return true },
      write() { return true },
    } as never,
    { workspaceRoots: [dir] },
  )
  assert.equal(rStatus, 206)
  assert.match(String(rHeaders['Content-Security-Policy'] ?? ''), /sandbox/)
})

test('security P0: /open blocks symlink to executable and expanded dangerous extensions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sec-open-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const py = join(dir, 'script.py')
  writeFileSync(py, 'print(1)')
  let pyStatus = 0
  handleOpenFile(
    { method: 'POST', url: '/plugins/agy-link/open?path=' + encodeURIComponent(py) },
    { writeHead(s) { pyStatus = s }, end() {} },
    { workspaceRoots: [dir] },
  )
  assert.equal(pyStatus, 403)

  if (process.platform !== 'win32') {
    const exe = join(dir, 'payload.exe')
    const link = join(dir, 'readme.txt')
    writeFileSync(exe, 'MZ')
    symlinkSync(exe, link)
    let symStatus = 0
    handleOpenFile(
      { method: 'POST', url: '/plugins/agy-link/open?path=' + encodeURIComponent(link) },
      { writeHead(s) { symStatus = s }, end() {} },
      { workspaceRoots: [dir] },
    )
    assert.equal(symStatus, 403, 'symlink pointing to .exe must be blocked')
  }
})

test('security P0: /agy sets recordInput:false, /auth rejects arbitrary homeDir, fallback rejects spoofed X-Forwarded-Host', async () => {
  const def = agyCommandDefinition({} as never)
  assert.equal(def.recordInput, false)

  const s = setup()
  const badHome = await s.call('/plugins/agy-link/auth', fakeReq('POST', '/', { homeDir: '/etc/shadow-dir' }))
  assert.equal(badHome.status(), 400)

  // Non-loopback Host must not trust arbitrary X-Forwarded-Host to match an evil Origin.
  assert.equal(
    authorizePluginRequest({
      headers: {
        origin: 'https://evil.example',
        host: 'internal.corp:3000',
        'x-forwarded-host': 'evil.example',
      },
    }),
    403,
  )
})

test('security P0: pickOrphanMcpProcesses never kills bare-mcp substrings and reaps POSIX PID-1 own shims', () => {
  const now = Date.now()
  const rows: ProcessRow[] = [
    { pid: 200, parentPid: 99, startedAtMs: now - 30 * 60_000, commandLine: '/usr/bin/icmp-monitor --watch' },
    { pid: 201, parentPid: 99, startedAtMs: now - 30 * 60_000, commandLine: 'node /Users/mcpherson/app/server.js' },
    { pid: 202, parentPid: 1, startedAtMs: now - 30 * 60_000, commandLine: 'node /opt/dsh-agy-link/dist/mcp-sanitize.mjs' },
    { pid: 203, parentPid: 1, startedAtMs: now - 30 * 60_000, commandLine: 'node /opt/other-ide/chrome-devtools-mcp' },
  ]
  const alive = new Set([1])
  assert.deepEqual(pickOrphanMcpProcesses(rows, (pid) => alive.has(pid), now), [202])
})
