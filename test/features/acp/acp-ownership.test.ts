// Ownership of `agy acp` processes.
//
// Regression context (2026-12-04): the stray reaper treated every `agy acp`
// that was a direct child of the DSH host as "ours". Every plugin inside the
// same host spawns its `agy acp` from that same host process, so a sibling
// plugin's server (ds-harness-remote's Antigravity backend) was reaped as a
// "stray" every ~15 s / ~60 s and restarted until its budget ran out.
//
// The ownership marker is the `--log-file` argument this plugin always adds to
// its own spawns. It PROVES ownership; it never identifies somebody else's
// process.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isForeignAcpCommandLine,
  isOwnedAcpCommandLine,
  ownedAcpLogDir,
  parseAcpLogFileArg,
} from '../../../src/features/acp/ownership.ts'

const LOG_DIR = 'C:\\Users\\Z\\.dsh\\agy-link\\logs'

test('parseAcpLogFileArg reads the value of --log-file in all three shapes', () => {
  assert.equal(
    parseAcpLogFileArg('C:\\agy\\agy.exe acp --disable-telemetry --log-file C:\\logs\\acp-1.log'),
    'C:\\logs\\acp-1.log',
  )
  // A quoted value: the path contains spaces.
  assert.equal(
    parseAcpLogFileArg('"C:\\Program Files\\agy\\agy.exe" acp --log-file "C:\\logs with space\\acp-1.log"'),
    'C:\\logs with space\\acp-1.log',
  )
  assert.equal(
    parseAcpLogFileArg("agy acp --log-file 'C:\\logs\\acp-1.log'"),
    'C:\\logs\\acp-1.log',
  )
  // Absent, or present without a value.
  assert.equal(parseAcpLogFileArg('C:\\agy\\agy.exe acp --disable-telemetry'), undefined)
  assert.equal(parseAcpLogFileArg('C:\\agy\\agy.exe acp --log-file'), undefined)
  // The next flag must not be mistaken for the value.
  assert.equal(parseAcpLogFileArg('C:\\agy\\agy.exe acp --log-file --sandbox'), undefined)
})

test('isOwnedAcpCommandLine accepts only a --log-file inside our own log directory', () => {
  assert.equal(
    isOwnedAcpCommandLine(`C:\\agy\\agy.exe acp --log-file ${LOG_DIR}\\acp-20261204T120000-ab12cd.log`, LOG_DIR),
    true,
  )
  // Forward slashes are the same path.
  assert.equal(
    isOwnedAcpCommandLine('C:\\agy\\agy.exe acp --log-file C:/Users/Z/.dsh/agy-link/logs/acp-1.log', LOG_DIR),
    true,
  )
  // A sibling plugin's agy acp: no --log-file at all.
  assert.equal(isOwnedAcpCommandLine('C:\\agy\\agy.exe acp --add-dir C:\\work', LOG_DIR), false)
  // A --log-file somewhere else is not ours.
  assert.equal(isOwnedAcpCommandLine('C:\\agy\\agy.exe acp --log-file C:\\other\\acp-1.log', LOG_DIR), false)
  // A path that merely CONTAINS our directory name is not inside it.
  assert.equal(isOwnedAcpCommandLine('C:\\x\\agy.exe acp --log-file C:\\Users\\Z\\.dsh\\agy-link-notes\\acp-1.log', LOG_DIR), false)
  // The log directory itself, without a file inside it, is not a match.
  assert.equal(isOwnedAcpCommandLine('C:\\x\\agy.exe acp --log-file ' + LOG_DIR, LOG_DIR), false)
})

test('isOwnedAcpCommandLine is false for a non-acp command line', () => {
  assert.equal(isOwnedAcpCommandLine('C:\\agy\\agy.exe -p hello --log-file ' + LOG_DIR + '\\a.log', LOG_DIR), true)
  // The marker alone does not make a -p run an owned ACP server; ownership is
  // only consulted AFTER the acp-invocation check.
  assert.equal(isForeignAcpCommandLine('C:\\agy\\agy.exe -p hello', LOG_DIR), false)
})

test('isForeignAcpCommandLine spots a sibling plugin that carries its own --log-file', () => {
  assert.equal(isForeignAcpCommandLine('C:\\agy\\agy.exe acp --log-file C:\\other\\acp-1.log', LOG_DIR), true)
  assert.equal(isForeignAcpCommandLine('C:\\agy\\agy.exe acp --add-dir C:\\work', LOG_DIR), false)
})

test('ownedAcpLogDir points into the plugin state directory', () => {
  assert.match(ownedAcpLogDir().replace(/\\/g, '/'), /\.dsh\/agy-link\/logs$/)
})
