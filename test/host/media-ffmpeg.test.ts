// Focused tests for FFmpeg discovery, VideoToolbox detection/fallback,
// line-anchored stream probing, and kill-escalating command timeouts.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import {
  clearFfmpegDiscoveryCaches,
  detectVideoToolboxSupport,
  findFfmpegBinariesAsync,
  findWinGetFfmpegBinary,
  parseFfmpegStreamProbe,
  runCommandAsync,
} from '../../src/host/media-ffmpeg.ts'
import {
  clearMediaTranscodeCachesForTest,
  prepareCompatibleMedia,
  type MediaTranscodeDeps,
} from '../../src/host/media-transcode.ts'

test('media-ffmpeg: parseFfmpegStreamProbe anchors Stream # to line starts and handles audio-less / invalid output', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-probe-parse-'))
  const dummy = join(root, 'clip.mp4')
  writeFileSync(dummy, Buffer.alloc(32, 0))
  try {
    const stderrWithMetadataNoise = [
      'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from \'clip.mp4\':',
      '  Metadata:',
      '    title           : fake Stream #0:0: Video: mpeg4, yuv420p',
      '  Stream #0:0[0x1](und): Video: hevc (Main 10) (hvc1 / 0x31637668), yuv420p10le(tv, bt2020nc), 1920x1080',
      '  Stream #0:1[0x2](und): Audio: aac (LC), 48000 Hz, stereo',
    ].join('\n')
    const parsed = parseFfmpegStreamProbe(stderrWithMetadataNoise, dummy)
    assert.ok(parsed)
    assert.equal(parsed.videoCodec, 'hevc', 'must ignore metadata text containing Stream #')
    assert.equal(parsed.pixFmt, 'yuv420p10le')
    assert.equal(parsed.audioCodec, 'aac')

    const videoOnly = '  Stream #0:0: Video: h264 (High), yuv444p, 320x240\n'
    const parsedVideoOnly = parseFfmpegStreamProbe(videoOnly, dummy)
    assert.ok(parsedVideoOnly)
    assert.equal(parsedVideoOnly.videoCodec, 'h264')
    assert.equal(parsedVideoOnly.pixFmt, 'yuv444p')
    assert.equal(parsedVideoOnly.audioCodec, '')

    assert.equal(parseFfmpegStreamProbe('Only metadata, no stream lines', dummy), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('media-ffmpeg: detectVideoToolboxSupport and findFfmpegBinariesAsync share cached promises and respect cache invalidation', { skip: process.platform === 'win32' }, async () => {
  clearFfmpegDiscoveryCaches()
  const root = mkdtempSync(join(tmpdir(), 'agy-vt-detect-'))
  try {
    const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`
    const warmupBin = (binPath: string): void => {
      // Prime macOS syspolicyd/Endpoint Security first-exec scanning on freshly created scripts
      // so the timed probe inside detectVideoToolboxSupport/findFfmpegBinariesAsync never times out under load.
      spawnSync(binPath, ['--warmup'], { stdio: 'ignore' })
    }
    const countFile = join(root, 'count.txt')
    const withVtBin = join(root, 'fake-ffmpeg-vt.sh')
    const noVtBin = join(root, 'fake-ffmpeg-novt.sh')
    writeFileSync(
      withVtBin,
      [
        '#!/bin/sh',
        'if [ "$1" = "--warmup" ]; then exit 0; fi',
        `echo 1 >> ${shQuote(countFile)}`,
        'printf " V..... h264_videotoolbox VideoToolbox H.264 Encoder\\n"',
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      noVtBin,
      [
        '#!/bin/sh',
        'if [ "$1" = "--warmup" ]; then exit 0; fi',
        'printf " V..... libx264 H.264 software encoder\\n"',
      ].join('\n') + '\n',
      'utf8',
    )
    chmodSync(withVtBin, 0o755)
    chmodSync(noVtBin, 0o755)
    warmupBin(withVtBin)
    warmupBin(noVtBin)

    // Concurrent detectVideoToolboxSupport calls share one cached promise and spawn only once
    const vtP1 = detectVideoToolboxSupport(withVtBin, { platform: 'darwin' })
    const vtP2 = detectVideoToolboxSupport(withVtBin, { platform: 'darwin' })
    assert.strictEqual(vtP1, vtP2, 'concurrent VideoToolbox probes must share one promise')
    const [a, b] = await Promise.all([vtP1, vtP2])
    assert.equal(a, true)
    assert.equal(b, true)
    assert.equal(readFileSync(countFile, 'utf8').trim().split('\n').length, 1)

    assert.equal(await detectVideoToolboxSupport(noVtBin, { platform: 'darwin' }), false)
    assert.equal(await detectVideoToolboxSupport(withVtBin, { platform: 'linux' }), false)

    // Concurrent findFfmpegBinariesAsync calls against slow fake binaries must keep
    // the Node event loop ticking (would fail with 0 ticks if backed by spawnSync),
    // share one promise, and respect mid-flight cache invalidation.
    const fakeBinDir = join(root, 'fake-bin')
    const ffmpegCalls = join(root, 'ffmpeg-calls.txt')
    const ffprobeCalls = join(root, 'ffprobe-calls.txt')
    const origPath = process.env.PATH ?? ''
    const makeSlowBin = (name: string, logPath: string): void => {
      const binPath = join(fakeBinDir, name)
      writeFileSync(
        binPath,
        [
          '#!/bin/sh',
          'if [ "$1" = "--warmup" ]; then exit 0; fi',
          `echo 1 >> ${shQuote(logPath)}`,
          'sleep 0.18 || sleep 1',
          'exit 0',
        ].join('\n') + '\n',
        'utf8',
      )
      chmodSync(binPath, 0o755)
      warmupBin(binPath)
    }
    mkdirSync(fakeBinDir, { recursive: true })
    makeSlowBin('ffmpeg', ffmpegCalls)
    makeSlowBin('ffprobe', ffprobeCalls)

    try {
      process.env.PATH = `${fakeBinDir}${delimiter}${origPath}`
      clearFfmpegDiscoveryCaches()
      let eventLoopTicks = 0
      const ticker = setInterval(() => {
        eventLoopTicks++
      }, 15)
      try {
        const d1 = findFfmpegBinariesAsync()
        const d2 = findFfmpegBinariesAsync()
        assert.strictEqual(d1, d2, 'concurrent binary discovery calls must share one promise')
        const r1 = await d1
        assert.deepEqual(r1, { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' })
        assert.ok(
          eventLoopTicks >= 3,
          `expected event loop to tick during async discovery (got ${eventLoopTicks} ticks; spawnSync would freeze timers)`,
        )
        assert.equal(readFileSync(ffmpegCalls, 'utf8').trim().split('\n').length, 1)
        assert.equal(readFileSync(ffprobeCalls, 'utf8').trim().split('\n').length, 1)

        // Clearing cache mid-flight starts a fresh generation
        clearFfmpegDiscoveryCaches()
        const staleInFlight = findFfmpegBinariesAsync()
        clearFfmpegDiscoveryCaches()
        const freshDiscovery = findFfmpegBinariesAsync()
        assert.notStrictEqual(freshDiscovery, staleInFlight, 'clearing cache mid-flight must start a fresh discovery promise')
        const [rStale, rFresh] = await Promise.all([staleInFlight, freshDiscovery])
        assert.deepEqual(rStale, rFresh)
      } finally {
        clearInterval(ticker)
      }
    } finally {
      process.env.PATH = origPath
    }
  } finally {
    clearFfmpegDiscoveryCaches()
    rmSync(root, { recursive: true, force: true })
  }
})

test('media-ffmpeg: prefers h264_videotoolbox, falls back on empty/failed output with distinct temp paths & strict shared deadline', async () => {
  clearMediaTranscodeCachesForTest()
  const root = mkdtempSync(join(tmpdir(), 'agy-vt-fallback-'))
  const cacheDir = join(root, 'cache')
  const srcVideo = join(root, 'hevc_clip.mov')
  writeFileSync(srcVideo, Buffer.from('RAW_HEVC_BYTES'))
  try {
    const seenCodecs: string[] = []
    const seenTmpPaths: string[] = []
    const seenTimeouts: number[] = []
    const deps: MediaTranscodeDeps = {
      findBinaries: () => ({ ffmpeg: '/fake/ffmpeg', ffprobe: '/fake/ffprobe' }),
      hasVideoToolbox: async () => true,
      runProbe: async () => ({ videoCodec: 'hevc', pixFmt: 'yuv420p', audioCodec: 'aac', faststart: false }),
      runFfmpeg: async (_bin, args, timeoutMs) => {
        const cvIdx = args.indexOf('-c:v')
        const codec = cvIdx >= 0 ? args[cvIdx + 1]! : ''
        const outFile = args[args.length - 1]!
        seenCodecs.push(codec)
        seenTmpPaths.push(outFile)
        seenTimeouts.push(timeoutMs)
        if (codec === 'h264_videotoolbox') {
          // Simulate a 0-byte output file even with ok:true — must still fall back!
          writeFileSync(outFile, Buffer.alloc(0))
          await new Promise((r) => setTimeout(r, 30))
          return { ok: true, stderr: '' }
        }
        writeFileSync(outFile, Buffer.from('SW_FALLBACK_MP4'))
        return { ok: true, stderr: '' }
      },
    }
    const st = statSync(srcVideo)
    const prepared = await prepareCompatibleMedia({
      filePath: srcVideo,
      ext: '.mov',
      contentType: 'video/quicktime',
      size: st.size,
      mtimeMs: st.mtimeMs,
      cacheDir,
      deps,
    })
    assert.deepEqual(seenCodecs, ['h264_videotoolbox', 'libx264'])
    assert.notEqual(seenTmpPaths[0], seenTmpPaths[1], 'fallback attempt must use a distinct temp path')
    assert.ok(seenTimeouts[1]! < seenTimeouts[0]!, 'fallback attempt must deduct elapsed time from the shared deadline budget')
    assert.equal(prepared.transcoded, true)
    assert.equal(prepared.mode, 'transcode')
    const leftoverTmps = readdirSync(cacheDir).filter((n) => n.startsWith('.'))
    assert.deepEqual(leftoverTmps, [], 'all temp files must be cleaned up')

    // Exception-safe cleanup when runner throws mid-job
    const throwVideo = join(root, 'boom.mov')
    writeFileSync(throwVideo, Buffer.from('BOOM'))
    const st2 = statSync(throwVideo)
    const fallbackRes = await prepareCompatibleMedia({
      filePath: throwVideo,
      ext: '.mov',
      contentType: 'video/quicktime',
      size: st2.size,
      mtimeMs: st2.mtimeMs,
      cacheDir,
      deps: {
        ...deps,
        runFfmpeg: async (_bin, args) => {
          writeFileSync(args[args.length - 1]!, Buffer.from('PARTIAL'))
          throw new Error('unexpected runner crash')
        },
      },
    })
    assert.equal(fallbackRes.mode, 'fallback')
    assert.deepEqual(readdirSync(cacheDir).filter((n) => n.startsWith('.')), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('media-ffmpeg: runCommandAsync waits for exit on SIGTERM and escalates to SIGKILL when SIGTERM is ignored', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cmd-timeout-'))
  try {
    // Launch fixtures directly with process.execPath + script path (avoiding shebang overhead)
    // and give a generous 1500ms timeout so cold-start Node children reliably install SIGTERM
    // handlers even under parallel full-suite load.
    // 1) Child handles SIGTERM gracefully after 120ms: promise must wait for close
    const marker = join(root, 'exited.txt')
    const sleeper = join(root, 'slow-exit.mjs')
    writeFileSync(
      sleeper,
      [
        'import { writeFileSync } from "node:fs"',
        'process.on("SIGTERM", () => {',
        `  setTimeout(() => { writeFileSync(${JSON.stringify(marker)}, "closed"); process.exit(0) }, 120)`,
        '})',
        'setInterval(() => {}, 1000)',
      ].join('\n'),
      'utf8',
    )

    const res = await runCommandAsync(process.execPath, [sleeper], 1_500, { maxStderr: 4096 })
    assert.equal(res.timedOut, true)
    assert.equal(res.code, null)
    assert.equal(existsSync(marker), true, 'promise must settle only after the timed-out child actually exits')

    // 2) Child ignores SIGTERM completely: escalates to SIGKILL and settles cleanly
    const stubborn = join(root, 'ignore-sigterm.mjs')
    const termMarker = join(root, 'got-term.txt')
    writeFileSync(
      stubborn,
      [
        'import { writeFileSync } from "node:fs"',
        `process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(termMarker)}, "ignored") })`,
        'setInterval(() => {}, 1000)',
      ].join('\n'),
      'utf8',
    )

    const killedRes = await runCommandAsync(process.execPath, [stubborn], 1_500, {
      maxStderr: 4096,
      killEscalationMs: 150,
      killSettleGuardMs: 500,
    })
    assert.equal(killedRes.timedOut, true)
    assert.equal(killedRes.code, null)
    assert.equal(existsSync(termMarker), true, 'SIGTERM must have been delivered before SIGKILL escalation')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('media-ffmpeg: findWinGetFfmpegBinary falls through to C:\\ffmpeg\\bin fallback when WinGet scan errors', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-winget-fallback-'))
  try {
    // Make Microsoft/WinGet/Packages a regular file so readdirSync throws ENOTDIR
    const wingetDir = join(root, 'local', 'Microsoft', 'WinGet')
    mkdirSync(wingetDir, { recursive: true })
    writeFileSync(join(wingetDir, 'Packages'), 'corrupt-not-a-dir', 'utf8')

    const fallbackDir = join(root, 'fallback-bin')
    mkdirSync(fallbackDir, { recursive: true })
    const fallbackExe = join(fallbackDir, 'ffmpeg.exe')
    writeFileSync(fallbackExe, 'fake-exe', 'utf8')

    const found = findWinGetFfmpegBinary('ffmpeg.exe', {
      platform: 'win32',
      localAppData: join(root, 'local'),
      fallbackDir,
    })
    assert.equal(found, fallbackExe, 'WinGet scan error must fall through to fallbackDir instead of returning null')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
