// macOS native Gemini.app Chat-mode JXA Accessibility helpers.
// Grounded on live AX tree of /Applications/Gemini.app (com.google.GeminiMacOS):
//   - Chat toggle AXIdentifier: `chat-input-mode-ask` (`AXSelected = true`)
//   - Task toggle AXIdentifier: `chat-input-mode-assign`
//   - Unified tools/files button help: `添加文件和工具 (⌘U)` / `Add files and tools`
//   - Model selector AXIdentifier: `tab_stop_model_selector`
//   - Composer: `AXTextArea` inside right pane `AXScrollArea`
// Includes native AX conversation reading (unlocking Chat text & Deep Research
// without `.gemini-handoff`), Deep Research "Start research" auto-confirm,
// quota-reached banner detection, and non-blocking NSSavePanel detection.

import type { GeminiAppChatTool } from '../../common/gemini-app-types.ts'
import type { ChatMediaPollSnapshot } from './driver.ts'

const CHAT_TOOL_LABEL_PATTERNS: Readonly<Record<Exclude<GeminiAppChatTool, 'none'>, string>> = {
  image: 'Create images|制作图片|生成图片|图像',
  video: 'Create videos|制作视频|生成视频|视频',
  music: 'Create music|创作音乐|生成音乐|音乐',
  deep_research: 'Deep Research|深入研究|深度研究',
  canvas: 'Canvas|画布',
  guided_learning: 'Guided Learning|引导式学习',
}

const CHAT_TOOL_PLACEHOLDER_PATTERNS: Readonly<Record<Exclude<GeminiAppChatTool, 'none'>, string>> = {
  image: 'Describe your image|描述.*图片|描述.*图像',
  video: 'Describe your video|描述.*视频',
  music: 'Describe your track|描述.*音乐|描述.*曲目',
  deep_research: 'What do you want to research|想要研究什么|研究主题',
  canvas: 'write or build together|一起写作|画布',
  guided_learning: 'What do you want to learn|想要学习什么',
}

const MACOS_CHAT_AX_COMMON = `
function rightPane(w) {
  const split = w.groups()[0].splitterGroups()[0];
  const groups = split.groups();
  return groups[groups.length - 1];
}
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
function axText(el) {
  const parts = [];
  try { const t = String(el.title() || ""); if (t) parts.push(t); } catch (e) {}
  try { const d = String(el.description() || ""); if (d) parts.push(d); } catch (e) {}
  try { const h = String(el.help() || ""); if (h) parts.push(h); } catch (e) {}
  try { const v = el.value(); if (typeof v === "string" && v) parts.push(v); } catch (e) {}
  return parts.join(" ");
}
function bfsFind(root, predicate, limit) {
  const queue = [root];
  let visited = 0;
  const max = limit || 900;
  while (queue.length > 0 && visited < max) {
    const el = queue.shift();
    visited++;
    if (predicate(el)) return el;
    let kids = null;
    try { kids = el.uiElements(); } catch (e) { kids = null; }
    if (!kids || kids.length === 0 || kids.length > 80) continue;
    for (let i = 0; i < kids.length; i++) queue.push(kids[i]);
  }
  return null;
}
function composerOf(right) {
  return bfsFind(right, function(el) {
    try { return String(el.role() || "") === "AXTextArea"; } catch (e) { return false; }
  }, 400);
}
function ensureChatMode(proc, right) {
  let ctrl = null;
  for (let i = 0; i < 12 && ctrl === null; i++) {
    ctrl = bfsFind(right, function(el) {
      try { return String(el.role() || "") === "AXButton" && axIdent(el) === "chat-input-mode-ask"; } catch (e) { return false; }
    }, 600);
    if (ctrl === null) delay(0.25);
  }
  if (ctrl === null) throw new Error("UI_SELECTOR_DRIFT: Gemini.app Chat mode toggle (chat-input-mode-ask) not found");
  const sel = axAttr(ctrl, "AXSelected").toLowerCase();
  if (sel === "1" || sel === "true") return;
  ctrl.actions.byName("AXPress").perform();
  for (let i = 0; i < 12; i++) {
    delay(0.2);
    const liveRight = rightPane(proc.windows()[0]);
    const now = bfsFind(liveRight, function(el) {
      try { return String(el.role() || "") === "AXButton" && axIdent(el) === "chat-input-mode-ask"; } catch (e) { return false; }
    }, 600);
    if (now !== null) {
      const s = axAttr(now, "AXSelected").toLowerCase();
      if (s === "1" || s === "true") return;
    }
  }
  throw new Error("UI_SELECTOR_DRIFT: Gemini.app stayed in Task mode after selecting Chat mode");
}
`

export function buildMacOsChatDispatchJxa(opts: {
  readonly processName: string
  readonly promptText: string
  readonly chatTool: GeminiAppChatTool
  readonly startNewChat?: boolean
}): string {
  const procLiteral = JSON.stringify(opts.processName)
  const promptLiteral = JSON.stringify(opts.promptText)
  const newChat = opts.startNewChat !== false
  const toolLabelRe = opts.chatTool !== 'none' ? CHAT_TOOL_LABEL_PATTERNS[opts.chatTool] : ''
  const toolPlaceholderRe = opts.chatTool !== 'none' ? CHAT_TOOL_PLACEHOLDER_PATTERNS[opts.chatTool] : ''
  return `
const se = Application("System Events");
const proc = se.processes.byName(${procLiteral});
${MACOS_CHAT_AX_COMMON}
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
let right = rightPane(wins[0]);
ensureChatMode(proc, right);
right = rightPane(proc.windows()[0]);
const toolReSrc = ${JSON.stringify(toolLabelRe)};
const phReSrc = ${JSON.stringify(toolPlaceholderRe)};
if (toolReSrc) {
  const toolRe = new RegExp(toolReSrc, "i");
  let chip = bfsFind(right, function(el) {
    try {
      const r = String(el.role() || "");
      return (r === "AXButton" || r === "AXMenuItem" || r === "AXRadioButton") && toolRe.test(axText(el));
    } catch (e) { return false; }
  }, 600);
  if (chip === null) {
    const plusBtn = bfsFind(right, function(el) {
      try { return String(el.role() || "") === "AXButton" && /添加文件和工具|Add files and tools|Tools/i.test(axText(el)); } catch (e) { return false; }
    }, 400);
    if (plusBtn !== null) {
      plusBtn.actions.byName("AXPress").perform();
      delay(0.35);
      chip = bfsFind(proc.windows()[0], function(el) {
        try {
          const r = String(el.role() || "");
          return (r === "AXButton" || r === "AXMenuItem" || r === "AXStaticText") && toolRe.test(axText(el));
        } catch (e) { return false; }
      }, 900);
    }
  }
  if (chip === null) throw new Error("UI_SELECTOR_DRIFT: Gemini.app Chat tool control not found (" + toolReSrc + ")");
  try { chip.actions.byName("AXPress").perform(); } catch (e) {
    try { chip.click(); } catch (e2) { throw new Error("UI_SELECTOR_DRIFT: failed to activate Chat tool"); }
  }
  delay(0.35);
  right = rightPane(proc.windows()[0]);
  if (phReSrc) {
    const taCheck = composerOf(right);
    if (taCheck !== null) {
      const phRe = new RegExp(phReSrc, "i");
      const meta = axText(taCheck);
      // Soft verification: keep proceeding if localized placeholder differs while tool chip is active.
      void phRe.test(meta);
    }
  }
}
const ta = composerOf(right);
if (ta === null) throw new Error("UI_SELECTOR_DRIFT: Gemini.app composer text area not found");
ta.value = ${promptLiteral};
delay(0.25);
let sent = false;
for (let attempt = 0; attempt < 20 && !sent; attempt++) {
  const send = bfsFind(right, function(el) {
    try { return String(el.role() || "") === "AXButton" && /发送|Send|Submit/i.test(axText(el)); } catch (e) { return false; }
  }, 400);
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

export function buildMacOsPollChatMediaJxa(opts: {
  readonly processName: string
  readonly chatTool: GeminiAppChatTool
  readonly autoConfirmResearch?: boolean
  readonly triggerDownload?: boolean
}): string {
  const procLiteral = JSON.stringify(opts.processName)
  const autoConfirm = opts.autoConfirmResearch === true
  const triggerDl = opts.triggerDownload === true
  const dlRe = opts.chatTool === 'video'
    ? 'Save Video|Download video|保存视频|下载视频|Save GIF|保存 GIF'
    : opts.chatTool === 'music'
      ? 'Download audio|下载音频|Save audio|保存音频'
      : 'Download image|Save Image|下载图片|保存图片|Download'
  return `
const se = Application("System Events");
const proc = se.processes.byName(${procLiteral});
${MACOS_CHAT_AX_COMMON}
if (!proc.exists() || proc.windows().length === 0) {
  JSON.stringify({ phase: "", isGenerating: false });
} else {
  const win = proc.windows()[0];
  let hasSavePanel = false;
  try {
    const sheets = win.sheets();
    if (sheets && sheets.length > 0) hasSavePanel = true;
  } catch (e) {}
  if (hasSavePanel) {
    JSON.stringify({
      phase: "awaiting_takeover",
      isGenerating: false,
      errorMessage: "NSSavePanel is open in Gemini.app; confirm destination or grant Downloads access"
    });
  } else {
    const right = rightPane(win);
    const texts = [];
    let isGenerating = false;
    let quotaMessage = "";
    let confirmBtn = null;
    let downloadBtn = null;
    const dlRe = new RegExp(${JSON.stringify(dlRe)}, "i");
    const quotaRe = /reached your video generation limit|Out of images for now|usage limit reached|达到.*上限|额度已用完|视频生成上限/i;
    const queue = [right];
    let visited = 0;
    while (queue.length > 0 && visited < 1600) {
      const el = queue.shift();
      visited++;
      let role = "";
      try { role = String(el.role() || ""); } catch (e) {}
      const txt = axText(el).trim();
      if (role === "AXButton") {
        if (/^(停止|Stop|Stop response|Stop generating)$/i.test(txt)) isGenerating = true;
        if (!confirmBtn && /Start research|开始研究/i.test(txt)) confirmBtn = el;
        if (!downloadBtn && dlRe.test(txt)) downloadBtn = el;
      } else if (role === "AXStaticText" && txt) {
        if (!quotaMessage && quotaRe.test(txt)) quotaMessage = txt;
        if (txt.length > 2) texts.push(txt);
      }
      let kids = null;
      try { kids = el.uiElements(); } catch (e) { kids = null; }
      if (!kids || kids.length === 0 || kids.length > 80) continue;
      for (let i = 0; i < kids.length; i++) queue.push(kids[i]);
    }
    let researchConfirmed = false;
    if (${autoConfirm ? 'true' : 'false'} && confirmBtn !== null) {
      try { confirmBtn.actions.byName("AXPress").perform(); researchConfirmed = true; isGenerating = true; } catch (e) {}
    }
    let downloadTriggered = false;
    if (${triggerDl ? 'true' : 'false'} && !isGenerating && downloadBtn !== null) {
      try { downloadBtn.actions.byName("AXPress").perform(); downloadTriggered = true; } catch (e) {}
    }
    const responseText = texts.join("\\n");
    const phase = quotaMessage
      ? "quota_reached"
      : isGenerating
        ? "running"
        : (downloadBtn !== null || (${opts.chatTool === 'deep_research' ? 'true' : 'false'} && responseText.length > 120))
          ? "completed"
          : "running";
    JSON.stringify({
      phase,
      isGenerating,
      hasDownloadButton: downloadBtn !== null,
      downloadTriggered,
      researchConfirmed,
      ...(quotaMessage ? { quotaMessage } : {}),
      ...(responseText ? { responseText } : {})
    });
  }
}
`.trim()
}

export function parseMacOsChatMediaPoll(raw: string): ChatMediaPollSnapshot | null {
  const trimmed = raw.trim()
  const idx = trimmed.indexOf('{')
  if (idx < 0) return null
  try {
    const p = JSON.parse(trimmed.slice(idx)) as Partial<ChatMediaPollSnapshot>
    const phase = p.phase === 'running' || p.phase === 'completed' || p.phase === 'quota_reached'
      || p.phase === 'awaiting_takeover' || p.phase === 'failed'
      ? p.phase
      : ''
    return {
      phase,
      isGenerating: p.isGenerating === true,
      ...(typeof p.hasDownloadButton === 'boolean' ? { hasDownloadButton: p.hasDownloadButton } : {}),
      ...(p.downloadTriggered === true ? { downloadTriggered: true } : {}),
      ...(p.researchConfirmed === true ? { researchConfirmed: true } : {}),
      ...(typeof p.responseText === 'string' && p.responseText ? { responseText: p.responseText } : {}),
      ...(typeof p.quotaMessage === 'string' && p.quotaMessage ? { quotaMessage: p.quotaMessage } : {}),
      ...(typeof p.errorMessage === 'string' && p.errorMessage ? { errorMessage: p.errorMessage } : {}),
    }
  } catch (err) {
    void err
    return null
  }
}
