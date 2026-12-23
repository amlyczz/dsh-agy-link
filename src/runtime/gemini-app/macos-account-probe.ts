// macOS local Gemini.app metadata & JXA Accessibility script helpers.
// Reads ONLY non-secret local state (active user slot, bundle version, redacted
// diagnostic hint) and builds JXA scripts for System Events UI inspection/dispatch.

import { existsSync, openSync, readdirSync, readFileSync, readSync, closeSync } from 'node:fs'
import { join } from 'node:path'

export interface MacOsLocalAccountMeta {
  readonly accountSlot?: string
  readonly email?: string
  readonly accountHint?: string
}

export interface MacOsAxProbeResult {
  readonly running: boolean
  readonly accessibilityGranted: boolean
  readonly hasComposer: boolean
  readonly windowTitle?: string
  readonly activeModel?: string
  readonly connectedFolder?: string
  readonly error?: string
}

/**
 * Inspect non-secret local GeminiMacOS state on disk:
 * - `account_config` -> active slot (`user1`, etc.)
 * - `Logs/diagnostic*.log` -> redacted email hint (`q***19`) or literal email if unredacted
 */
export function readLocalGeminiMacOsMeta(home: string): MacOsLocalAccountMeta {
  if (!home) return {}
  let accountSlot: string | undefined
  let email: string | undefined
  let redactedHint: string | undefined

  let readError: string | undefined
  try {
    const logsDir = join(home, 'Library', 'Caches', 'com.google.GeminiMacOS', 'Logs')
    if (existsSync(logsDir)) {
      const logs = readdirSync(logsDir)
        .filter((f) => f.startsWith('diagnostic') && f.endsWith('.log'))
        .sort()
        .reverse()
      const latest = logs[0]
      if (latest) {
        const fd = openSync(join(logsDir, latest), 'r')
        try {
          const buf = Buffer.alloc(16_384)
          const bytesRead = readSync(fd, buf, 0, buf.length, 0)
          const head = buf.subarray(0, bytesRead).toString('utf8')
          const slotMatch = head.match(/active_user=([a-zA-Z0-9_-]+)/)
          if (slotMatch?.[1]) accountSlot = slotMatch[1]
          const emailMatch = head.match(/email:\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/)
          if (emailMatch?.[1]) email = emailMatch[1]
          const redactedMatch = head.match(/email:\s*\[REDACTED:string:([^\]]+)\]/)
          if (redactedMatch?.[1]) redactedHint = redactedMatch[1]
        } finally {
          closeSync(fd)
        }
      }
    }
  } catch (err) {
    readError = err instanceof Error ? err.message : String(err)
  }

  if (!accountSlot) {
    try {
      const cfgPath = join(home, 'Library', 'Application Support', 'com.google.GeminiMacOS', 'account_config')
      if (existsSync(cfgPath)) {
        const raw = readFileSync(cfgPath, 'utf8')
        const m = raw.match(/\x05(user\d+)/) ?? raw.match(/\b(user\d+)\b/)
        if (m?.[1]) accountSlot = m[1]
      }
    } catch (err) {
      readError = readError ?? (err instanceof Error ? err.message : String(err))
    }
  }
  void readError

  const accountHint = email
    ? email
    : (accountSlot && redactedHint ? `${accountSlot} (${redactedHint})` : (accountSlot ?? redactedHint))
  return {
    ...(accountSlot ? { accountSlot } : {}),
    ...(email ? { email } : {}),
    ...(accountHint ? { accountHint } : {}),
  }
}

const AX_HELPERS = `
function rightPane(w) {
  const split = w.groups()[0].splitterGroups()[0];
  const groups = split.groups();
  return groups[groups.length - 1];
}
function smallChildren(node) {
  try {
    const kids = node.uiElements();
    return kids.length <= 16 ? kids : null;
  } catch (e) { return null; }
}
function composerOf(right) {
  const kids = right.uiElements();
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i];
    if (String(k.role()) !== "AXScrollArea") continue;
    const sub = smallChildren(k);
    if (sub === null) continue;
    if (sub.length === 1 && String(sub[0].role()) === "AXTextArea") return sub[0];
    for (let j = 0; j < sub.length; j++) {
      if (String(sub[j].role()) !== "AXScrollArea") continue;
      const sub2 = smallChildren(sub[j]);
      if (sub2 !== null && sub2.length >= 1 && String(sub2[0].role()) === "AXTextArea") return sub2[0];
    }
  }
  return null;
}
function shallowButtons(right) {
  const out = [];
  const kids = right.uiElements();
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i];
    if (String(k.role()) === "AXButton") out.push(k);
    else if (String(k.role()) === "AXScrollArea") {
      const sub = smallChildren(k);
      if (sub === null) continue;
      for (let j = 0; j < sub.length; j++) {
        if (String(sub[j].role()) === "AXButton") out.push(sub[j]);
        else if (String(sub[j].role()) === "AXScrollArea") {
          const sub2 = smallChildren(sub[j]);
          if (sub2 === null) continue;
          for (let m = 0; m < sub2.length; m++) {
            if (String(sub2[m].role()) === "AXButton") out.push(sub2[m]);
          }
        }
      }
    }
  }
  return out;
}
function buttonByHelp(buttons, re) {
  for (let i = 0; i < buttons.length; i++) {
    if (re.test(String(buttons[i].help() || ""))) return buttons[i];
  }
  return null;
}
`
// Gemini.app starts every new chat in Chat mode. Task mode is what reads the
// handoff files, so dispatch must press the composer's Task toggle first
// (Windows does the same in windows-desktop-ps.ts preferTaskMode). The toggle
// has no AX title/help, only AXIdentifier chat-input-mode-assign / -ask (and
// AXSelected for the active side), so select by AXIdentifier rather than label.
const TASK_MODE_JXA_HELPERS = `
function axAttr(el, name) {
  try {
    const v = el.attributes.byName(name).value();
    return v === undefined || v === null ? "" : String(v);
  } catch (e) { return ""; }
}
function axIdent(el) {
  let v = "";
  try { v = String(el.identifier() || ""); } catch (e) {}
  if (!v) v = axAttr(el, "AXIdentifier");
  return v;
}
function isTaskModeControl(el) {
  let role = "";
  try { role = String(el.role() || ""); } catch (e) { return false; }
  return role === "AXButton" && axIdent(el) === "chat-input-mode-assign";
}
function isTaskModeSelected(el) {
  const v = axAttr(el, "AXSelected");
  return v === "1" || v.toLowerCase() === "true";
}
function findTaskModeControl(root) {
  const queue = [root];
  let visited = 0;
  while (queue.length > 0 && visited < 800) {
    const el = queue.shift();
    visited++;
    if (isTaskModeControl(el)) return el;
    let kids = null;
    try { kids = el.uiElements(); } catch (e) { kids = null; }
    if (!kids || kids.length === 0 || kids.length > 80) continue;
    for (let i = 0; i < kids.length; i++) queue.push(kids[i]);
  }
  return null;
}
function ensureTaskMode(right, ta) {
  let ctrl = null;
  for (let i = 0; i < 12 && ctrl === null; i++) {
    ctrl = findTaskModeControl(right);
    if (ctrl === null) delay(0.25);
  }
  if (ctrl === null) throw new Error("UI_SELECTOR_DRIFT: Gemini.app Task mode control not found");
  if (isTaskModeSelected(ctrl)) return ta;
  try {
    ctrl.actions.byName("AXPress").perform();
  } catch (e) {
    throw new Error("UI_SELECTOR_DRIFT: Gemini.app Task mode control could not be pressed");
  }
  for (let i = 0; i < 15; i++) {
    delay(0.25);
    let liveRight = right;
    try { liveRight = rightPane(proc.windows()[0]); } catch (e) {}
    const nowCtrl = findTaskModeControl(liveRight);
    if (nowCtrl !== null && isTaskModeSelected(nowCtrl)) {
      let fresh = null;
      try { fresh = composerOf(liveRight); } catch (e) { fresh = null; }
      return fresh || ta;
    }
  }
  throw new Error("UI_SELECTOR_DRIFT: Gemini.app stayed in Chat mode after selecting Task mode");
}
`
/** Build JXA script that probes live Gemini.app window, composer, model, and folder without walking message history. */
export function buildMacOsProbeJxa(processName: string): string {
  const procLiteral = JSON.stringify(processName)
  return `
const se = Application("System Events");
const proc = se.processes.byName(${procLiteral});
${AX_HELPERS}
if (!proc.exists()) {
  JSON.stringify({ running: false, accessibilityGranted: true, hasComposer: false });
} else {
  try {
    const wins = proc.windows();
    if (wins.length === 0) {
      JSON.stringify({ running: true, accessibilityGranted: true, hasComposer: false });
    } else {
      const w = wins[0];
      const windowTitle = String(w.title() || "");
      const right = rightPane(w);
      const composer = composerOf(right);
      const buttons = shallowButtons(right);
      let activeModel = "";
      let connectedFolder = "";
      for (let i = 0; i < buttons.length; i++) {
        const h = String(buttons[i].help() || "");
        if (/下一个模型|Next model/i.test(h)) {
          try {
            const acts = buttons[i].actions();
            for (let a = 0; a < acts.length; a++) {
              const nm = String(acts[a].name() || "");
              const mm = nm.match(/Name:([^\\\\n]+)/);
              if (mm && mm[1]) activeModel = mm[1].trim();
            }
          } catch (e) {}
        } else if (h && !/添加文件和工具|移除此选择|使用麦克风|发送|停止|文件夹|Folders|Remove|Mic|Send|Stop|有可用更新|关闭/i.test(h)) {
          connectedFolder = h;
        }
      }
      JSON.stringify({
        running: true,
        accessibilityGranted: true,
        hasComposer: composer !== null,
        windowTitle,
        ...(activeModel ? { activeModel } : {}),
        ...(connectedFolder ? { connectedFolder } : {})
      });
    }
  } catch (axErr) {
    JSON.stringify({ running: true, accessibilityGranted: false, hasComposer: false, error: String(axErr) });
  }
}
`.trim()
}

/** Build JXA script that opens a fresh chat, sets composer AXValue, and presses Send in the background. */
export function buildMacOsDispatchJxa(opts: {
  readonly processName: string
  readonly promptText: string
  readonly projectDir?: string
  readonly allowFolderDialog?: boolean
  readonly startNewChat?: boolean
  readonly preferTaskMode?: boolean
}): string {
  const procLiteral = JSON.stringify(opts.processName)
  const promptLiteral = JSON.stringify(opts.promptText)
  const projectLiteral = JSON.stringify(opts.projectDir ?? '')
  const allowDialog = opts.allowFolderDialog === true
  const newChat = opts.startNewChat !== false
  const preferTaskMode = opts.preferTaskMode !== false
  return `
const se = Application("System Events");
const proc = se.processes.byName(${procLiteral});
${AX_HELPERS}
${preferTaskMode ? TASK_MODE_JXA_HELPERS : ''}
function tryConnectFolder(rightPaneEl, projectDir) {
  if (!projectDir) return false;
  let prevFront = "";
  try {
    const front = se.processes.whose({ frontmost: true });
    if (front.length > 0) prevFront = String(front[0].name() || "");
  } catch (e) {}
  try {
    const clean = projectDir.replace(/\\/+$/, "");
    const parts = clean.split("/");
    const leaf = parts[parts.length - 1] || "";
    const btns = shallowButtons(rightPaneEl);
    for (let i = 0; i < btns.length; i++) {
      const h = String(btns[i].help() || "");
      if (leaf && h.indexOf(leaf) >= 0) return true;
    }
    const folderBtn = buttonByHelp(btns, /文件夹|Folder|Folders|Connected folder/i);
    if (folderBtn === null) return false;
    folderBtn.actions.byName("AXPress").perform();
    delay(0.3);
    se.keystroke("g", { using: ["command down", "shift down"] });
    delay(0.25);
    se.keystroke(projectDir);
    delay(0.15);
    se.keyCode(36);
    delay(0.25);
    se.keyCode(36);
    delay(0.3);
    return true;
  } catch (folderErr) {
    return false;
  } finally {
    if (prevFront && prevFront !== ${procLiteral}) {
      try { se.processes.byName(prevFront).frontmost = true; } catch (e) {}
    }
  }
}
if (!proc.exists()) throw new Error("DRIVER_UNAVAILABLE: Gemini.app is not running");
${newChat ? `
try {
  const mbar = proc.menuBars()[0];
  const fileMenu = mbar.menuBarItems()[2].menus()[0];
  const mis = fileMenu.menuItems();
  for (let i = 0; i < mis.length; i++) {
    const nm = String(mis[i].name() || "");
    if (/发起新对话|New chat|New task/i.test(nm) && mis[i].enabled()) {
      mis[i].actions.byName("AXPress").perform();
      delay(0.4);
      break;
    }
  }
} catch (menuErr) {}
` : ''}
const wins = proc.windows();
if (wins.length === 0) throw new Error("EXECUTION_FAILED: Gemini.app has no open window");
const right = rightPane(wins[0]);
const targetProject = ${projectLiteral};
if (${allowDialog ? 'true' : 'false'} && targetProject) tryConnectFolder(right, targetProject);
let ta = null;
for (let attempt = 0; attempt < 20 && ta === null; attempt++) {
  ta = composerOf(right);
  if (ta === null) delay(0.15);
}
if (ta === null) throw new Error("UI_SELECTOR_DRIFT: Gemini.app composer text area not found");
${preferTaskMode ? 'ta = ensureTaskMode(right, ta);' : ''}
ta.value = ${promptLiteral};
delay(0.25);
let sent = false;
for (let attempt = 0; attempt < 20 && !sent; attempt++) {
  const send = buttonByHelp(shallowButtons(right), /发送|Send|Submit/i);
  if (send !== null) {
    send.actions.byName("AXPress").perform();
    sent = true;
    break;
  }
  delay(0.15);
}
if (!sent) throw new Error("UI_SELECTOR_DRIFT: Gemini.app send button not found");
JSON.stringify({ ok: true });
`.trim()
}

/**
 * Build JXA script that presses a pending in-app permission card's confirm button
 * (e.g. "Allow Gemini to view and control … folder" in Task mode). The card's
 * buttons only carry AXIdentifier tab_stop_允许 / tab_stop_Allow (localized), not
 * AX title/help, so match on the identifier and report the pressed label.
 */
export function buildMacOsApprovePendingJxa(processName: string): string {
  const procLiteral = JSON.stringify(processName)
  return `
const se = Application("System Events");
const proc = se.processes.byName(${procLiteral});
${AX_HELPERS}
if (!proc.exists()) {
  JSON.stringify({ pressed: false });
} else {
  let label = "";
  try {
    const wins = proc.windows();
    for (let wi = 0; wi < wins.length && !label; wi++) {
      let right = null;
      try { right = rightPane(wins[wi]); } catch (e) { right = null; }
      if (right === null) continue;
      const queue = [right];
      let visited = 0;
      while (queue.length > 0 && visited < 1500 && !label) {
        const el = queue.shift();
        visited++;
        let role = "";
        try { role = String(el.role() || ""); } catch (e) {}
        if (role === "AXButton") {
          let id = "";
          try { id = String(el.attributes.byName("AXIdentifier").value() || ""); } catch (e) {}
          if (/^tab_stop_(允许|Allow|Approve|Grant|同意|批准)/i.test(id)) {
            try { el.actions.byName("AXPress").perform(); label = id; break; } catch (e) {}
          }
        }
        let kids = null;
        try { kids = el.uiElements(); } catch (e) { kids = null; }
        if (!kids || kids.length === 0 || kids.length > 80) continue;
        for (let k = 0; k < kids.length; k++) queue.push(kids[k]);
      }
    }
  } catch (e) {}
  JSON.stringify({ pressed: label !== "", label: label });
}
`.trim()
}

/** Build JXA script that clicks the Stop button in Gemini.app if a generation is active. */
export function buildMacOsCancelJxa(processName: string): string {
  const procLiteral = JSON.stringify(processName)
  return `
const se = Application("System Events");
const proc = se.processes.byName(${procLiteral});
${AX_HELPERS}
if (!proc.exists() || proc.windows().length === 0) {
  JSON.stringify({ ok: false });
} else {
  const right = rightPane(proc.windows()[0]);
  const stop = buttonByHelp(shallowButtons(right), /停止|Stop/i);
  if (stop !== null) stop.actions.byName("AXPress").perform();
  JSON.stringify({ ok: stop !== null });
}
`.trim()
}
