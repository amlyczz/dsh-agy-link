import assert from 'node:assert/strict'
import test from 'node:test'
import { filterGeminiAppLineup, findGeminiAppModel, GEMINI_APP_MODEL_LINEUP, isGeminiAppCompatibleModel } from '../../src/common/gemini-app-models.ts'
import {
  buildHandoffInstructionPrompt,
  formatPathForPrompt,
  normalizeWorkspacePathForPlatform,
  workspaceFolderName,
} from '../../src/common/gemini-app-paths.ts'
import { buildHandoffJobSpec } from '../../src/domain/gemini-app/handoff-contract.ts'
import { buildMacOsApprovePendingJxa, buildMacOsDispatchJxa } from '../../src/runtime/gemini-app/macos-account-probe.ts'
import { buildWindowsDispatchPs } from '../../src/runtime/gemini-app/windows-account-probe.ts'

test('GEMINI_APP_MODEL_LINEUP leads with Helium, supports dynamic per-account filtering, and keeps legacy Hydrogen resolvable', () => {
  assert.deepEqual(
    GEMINI_APP_MODEL_LINEUP.map((m) => m.id),
    ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon'],
  )
  assert.deepEqual(
    filterGeminiAppLineup(['gemini-helium', 'gemini-4-neon']).map((m) => m.id),
    ['gemini-helium', 'gemini-4-neon'],
  )
  assert.deepEqual(
    filterGeminiAppLineup(undefined).map((m) => m.id),
    ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon'],
  )
  assert.equal(findGeminiAppModel('gemini-helium')?.name, 'Gemini Helium (Task)')
  assert.equal(findGeminiAppModel('gemini-4-hydrogen')?.name, 'Gemini 4 Hydrogen (Task)')
  assert.equal(isGeminiAppCompatibleModel('gemini-helium', undefined), true)
  assert.equal(isGeminiAppCompatibleModel('gemini-helium', 'chat'), true)
  assert.equal(isGeminiAppCompatibleModel('gemini-helium', ''), true)
  assert.equal(isGeminiAppCompatibleModel('gemini-helium', '   '), true)
  assert.equal(isGeminiAppCompatibleModel('gemini-helium', 'session-title'), false)
})

test('normalizeWorkspacePathForPlatform handles Windows, WSL2, macOS, and Linux cleanly', () => {
  // Windows target
  assert.deepEqual(
    normalizeWorkspacePathForPlatform('D:/proj/dsh-agy-link/', 'win32'),
    { workdir: 'D:\\proj\\dsh-agy-link', rawWorkdir: 'D:/proj/dsh-agy-link/', sourceKind: 'win32' },
  )
  assert.equal(normalizeWorkspacePathForPlatform('file:///D:/My%20Proj/app', 'win32').workdir, 'D:\\My Proj\\app')
  assert.equal(normalizeWorkspacePathForPlatform('/mnt/d/proj/foo/', 'win32').workdir, 'D:\\proj\\foo')
  assert.equal(normalizeWorkspacePathForPlatform('/mnt/c', 'win32').workdir, 'C:\\')
  assert.equal(
    normalizeWorkspacePathForPlatform('\\\\wsl$\\Ubuntu\\home\\zand\\repo\\', 'win32').workdir,
    '\\\\wsl.localhost\\Ubuntu\\home\\zand\\repo',
  )
  const wslMapped = normalizeWorkspacePathForPlatform('/home/zand/repo', 'win32', { wslDistro: 'Debian' })
  assert.equal(wslMapped.workdir, '\\\\wsl.localhost\\Debian\\home\\zand\\repo')
  assert.equal(wslMapped.sourceKind, 'wsl-posix')
  assert.ok(wslMapped.note?.includes('Debian'))

  // macOS target
  assert.equal(
    normalizeWorkspacePathForPlatform('~/proj/demo/', 'darwin', { homeDir: '/Users/alice' }).workdir,
    '/Users/alice/proj/demo',
  )
  assert.equal(
    normalizeWorkspacePathForPlatform('file:///Volumes/Work/my%20repo', 'darwin').workdir,
    '/Volumes/Work/my repo',
  )

  // Linux target
  assert.equal(normalizeWorkspacePathForPlatform('D:\\proj\\foo\\', 'linux').workdir, '/mnt/d/proj/foo')
  assert.equal(
    normalizeWorkspacePathForPlatform('\\\\wsl.localhost\\Ubuntu\\home\\zand\\repo', 'linux').workdir,
    '/home/zand/repo',
  )
  assert.equal(normalizeWorkspacePathForPlatform('/home/zand/repo/', 'linux').workdir, '/home/zand/repo')
})

test('buildHandoffInstructionPrompt avoids Windows backslash-stripping and states Project folder', () => {
  const winSpec = buildHandoffJobSpec('D:\\proj\\dsh-agy-link', 'job-1')
  const winPrompt = buildHandoffInstructionPrompt(winSpec, 'win32')
  assert.ok(winPrompt.includes('Project folder: `D:/proj/dsh-agy-link`.'))
  assert.ok(winPrompt.includes('`D:/proj/dsh-agy-link/.gemini-handoff/prompt-job-1.md`'))
  assert.equal(formatPathForPrompt('\\\\wsl.localhost\\Ubuntu\\home\\zand\\repo'), '\\\\wsl.localhost\\Ubuntu\\home\\zand\\repo')
  assert.equal(workspaceFolderName('D:\\proj\\dsh-agy-link\\'), 'dsh-agy-link')
  assert.equal(workspaceFolderName('/Users/alice/my-app/'), 'my-app')

  const wslSpec = buildHandoffJobSpec('/home/zand/repo', 'job-2')
  const wslPrompt = buildHandoffInstructionPrompt(wslSpec, 'win32', { wslDistro: 'Ubuntu' })
  assert.ok(wslPrompt.includes('\\\\wsl.localhost\\Ubuntu\\home\\zand\\repo'))
  assert.ok(wslPrompt.includes('prompt-job-2.md'))
})

test('Windows uses isolated Win32 desktop engine and macOS gates folder dialogs behind allowFolderDialog', () => {
  const winDispatch = buildWindowsDispatchPs({
    promptText: 'hi',
    projectDir: 'D:\\proj\\dsh-agy-link',
    preferTaskMode: true,
  })
  assert.ok(winDispatch.includes('DshWinDesktop'), 'uses pure-C# isolated Win32 desktop UIA engine')
  assert.ok(winDispatch.includes('if (isBg && allowBgFolderDialog'), 'only runs #32770 folder dialog inside hidden background desktop')
  assert.ok(winDispatch.includes('DshGeminiBg'), 'targets kernel-isolated DshGeminiBg desktop')
  assert.ok(winDispatch.includes('TogglePattern') && winDispatch.includes('InvokePattern'), 'supports both Toggle and Invoke Task buttons')

  const silentMac = buildMacOsDispatchJxa({
    processName: 'Gemini',
    promptText: 'hi',
    projectDir: '/Users/alice/dsh-agy-link',
  })
  assert.ok(silentMac.includes('if (false && targetProject)'), 'macOS skips Cmd+Shift+G folder dialog by default')
  const dialogMac = buildMacOsDispatchJxa({
    processName: 'Gemini',
    promptText: 'hi',
    projectDir: '/Users/alice/dsh-agy-link',
    allowFolderDialog: true,
  })
  assert.ok(dialogMac.includes('if (true && targetProject)'))
  assert.ok(dialogMac.includes('prevFront'), 'restores previously frontmost app on macOS')
})

test('macOS dispatch selects Gemini.app Task mode before submitting the handoff prompt', () => {
  const taskMac = buildMacOsDispatchJxa({
    processName: 'Gemini',
    promptText: 'hi',
    projectDir: '/Users/alice/dsh-agy-link',
  })
  assert.ok(taskMac.includes('ta = ensureTaskMode(right, ta);'), 'switches the fresh chat from Chat to Task mode by default')
  assert.ok(taskMac.includes('chat-input-mode-assign'), 'selects the unlabeled Task toggle by its stable AXIdentifier')
  assert.ok(taskMac.includes('AXSelected'), 'verifies the toggle reports the selected state after AXPress')
  assert.ok(!taskMac.includes('placeholderValue'), 'does not rely on placeholder text (AXPlaceholderValue is absent on the composer)')
  assert.ok(taskMac.includes('Task mode control not found'), 'fails fast instead of silently sending in Chat mode')
  assert.ok(taskMac.includes('stayed in Chat mode'), 'fails fast instead of silently waiting for the idle timeout')
  assert.doesNotThrow(() => new Function(taskMac), 'generated JXA stays syntactically valid')

  const optOutMac = buildMacOsDispatchJxa({
    processName: 'Gemini',
    promptText: 'hi',
    preferTaskMode: false,
  })
  assert.ok(!optOutMac.includes('ensureTaskMode'), 'preferTaskMode: false keeps the previous Chat-mode dispatch')
})

test('macOS pending-permission approval targets the localized tab_stop allow button', () => {
  const approveMac = buildMacOsApprovePendingJxa('Gemini')
  assert.ok(approveMac.includes('tab_stop_'), 'matches the permission card button AXIdentifier prefix')
  assert.ok(approveMac.includes('允许') && approveMac.includes('Allow'), 'covers Chinese and English localized buttons')
  assert.ok(approveMac.includes('AXPress'), 'presses the confirm button')
  assert.ok(approveMac.includes('pressed:'), 'reports whether a button was pressed')
  assert.doesNotThrow(() => new Function(approveMac), 'generated approval JXA stays syntactically valid')
})
