// Pure C# 5 UIA conversation reader & thread-selection methods compiled into
// `DshWinDesktop` (same precompiled DLL cache in windows-desktop-ps.ts).
// Extracts native Gemini App thinking summaries, step/tool activities, final
// Markdown responses, active thread titles, and completion state with zero
// CDP, zero hooks, zero clipboard writes, and zero ban risk.

export const CS_WIN_READER_METHODS = `
  private static string EscJsonArray(List<string> items) {
    if (items == null || items.Count == 0) return "[]";
    var sb = new StringBuilder();
    sb.Append("[");
    for (int i = 0; i < items.Count; i++) {
      if (i > 0) sb.Append(",");
      sb.Append("\\"").Append(Esc(items[i])).Append("\\"");
    }
    sb.Append("]");
    return sb.ToString();
  }

  private static bool HasClassToken(AutomationElement el, string token) {
    if (el == null || string.IsNullOrEmpty(token)) return false;
    try {
      string cls = el.Current.ClassName ?? "";
      return cls.IndexOf(token, StringComparison.OrdinalIgnoreCase) >= 0;
    } catch { return false; }
  }

  private static bool IsNoiseClass(string cls) {
    if (string.IsNullOrEmpty(cls)) return false;
    return cls.IndexOf("cdk-visually-hidden", StringComparison.OrdinalIgnoreCase) >= 0
      || cls.IndexOf("hotline-card-live-region", StringComparison.OrdinalIgnoreCase) >= 0
      || cls.IndexOf("gem-banner-container", StringComparison.OrdinalIgnoreCase) >= 0
      || cls.IndexOf("model-response-label-announcer", StringComparison.OrdinalIgnoreCase) >= 0;
  }

  private static string ReadActiveThreadTitle(AutomationElementCollection all) {
    if (all == null) return "";
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        if (el.Current.ControlType != ControlType.Hyperlink) continue;
        string cls = el.Current.ClassName ?? "";
        if (cls.IndexOf("mdc-list-item--activated", StringComparison.OrdinalIgnoreCase) >= 0
            || cls.IndexOf("is-active", StringComparison.OrdinalIgnoreCase) >= 0) {
          string nm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
          if (nm.Length > 0 && nm != "New chat" && nm != "Agent") return nm;
        }
      } catch {}
    }
    return "";
  }

  private static bool SelectThreadByTitle(AutomationElement root, AutomationElementCollection all, string targetTitle) {
    if (string.IsNullOrEmpty(targetTitle)) return false;
    string want = Regex.Replace(targetTitle, "\\\\s+", " ").Trim();
    if (want.Length == 0) return false;
    string current = ReadActiveThreadTitle(all);
    if (string.Equals(current, want, StringComparison.OrdinalIgnoreCase)) return true;
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        if (el.Current.ControlType != ControlType.Hyperlink) continue;
        string cls = el.Current.ClassName ?? "";
        if (cls.IndexOf("gem-nav-list-item", StringComparison.OrdinalIgnoreCase) < 0) continue;
        string nm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
        if (string.Equals(nm, want, StringComparison.OrdinalIgnoreCase)) {
          if (TryInvoke(el)) {
            Thread.Sleep(550);
            return true;
          }
        }
      } catch {}
    }
    return false;
  }

  private static bool HasConnectedFolderChip(AutomationElementCollection all, string projectDir) {
    if (all == null || string.IsNullOrEmpty(projectDir)) return false;
    string trimmed = projectDir.TrimEnd('\\\\', '/');
    int sep = Math.Max(trimmed.LastIndexOf('\\\\'), trimmed.LastIndexOf('/'));
    string leaf = sep >= 0 ? trimmed.Substring(sep + 1) : trimmed;
    if (leaf.Length == 0) return false;
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        if (el.Current.ControlType != ControlType.Button) continue;
        if (!HasClassToken(el, "folder-chip") || !HasClassToken(el, "has-selection")) continue;
        string nm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
        if (nm.IndexOf(leaf, StringComparison.OrdinalIgnoreCase) >= 0) return true;
      } catch {}
    }
    return false;
  }

  private static void CountTurns(AutomationElementCollection all, out int userCount, out int respCount, out string lastRespId) {
    userCount = 0;
    respCount = 0;
    lastRespId = "";
    if (all == null) return;
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        string aid = el.Current.AutomationId ?? "";
        if (aid.StartsWith("user-query-content-", StringComparison.Ordinal)) {
          userCount++;
        } else if (aid.StartsWith("model-response-message-content", StringComparison.Ordinal)) {
          respCount++;
          lastRespId = aid;
        }
      } catch {}
    }
  }

  private static string GetLct(AutomationElement el) {
    try { return (el.Current.LocalizedControlType ?? "").Trim().ToLowerInvariant(); } catch { return ""; }
  }

  private static bool IsHeadingLct(string lct) {
    return lct == "标题" || lct == "heading";
  }

  private static bool IsCodeLct(string lct) {
    return lct == "代码" || lct == "code";
  }

  private static string JoinInlineText(List<string> parts) {
    if (parts == null || parts.Count == 0) return "";
    var sb = new StringBuilder();
    for (int i = 0; i < parts.Count; i++) {
      string p = parts[i];
      if (string.IsNullOrEmpty(p)) continue;
      if (sb.Length > 0) {
        char prev = sb[sb.Length - 1];
        char next = p[0];
        bool prevCjk = prev >= 0x3000;
        bool nextCjk = next >= 0x3000;
        bool noSpaceBefore = next == ',' || next == '.' || next == ':' || next == ';' || next == ')' || next == ']' || next == '。' || next == '，' || next == '；' || next == '：' || next == '）' || next == '、' || next == '!' || next == '?' || next == '！' || next == '？';
        bool noSpaceAfter = prev == '(' || prev == '[' || prev == '（' || prev == '「' || prev == '“';
        if (!noSpaceBefore && !noSpaceAfter && !(prevCjk && nextCjk) && prev != ' ' && next != ' ') {
          sb.Append(" ");
        }
      }
      sb.Append(p);
    }
    return sb.ToString().Trim();
  }

  private static string CollectPlainCodeText(TreeWalker walker, AutomationElement node, int depth) {
    if (node == null || depth > 24) return "";
    var sb = new StringBuilder();
    AutomationElement child = null;
    try { child = walker.GetFirstChild(node); } catch { return ""; }
    if (child == null) {
      try { return node.Current.Name ?? ""; } catch { return ""; }
    }
    while (child != null) {
      try {
        ControlType ct = child.Current.ControlType;
        if (ct == ControlType.Button || ct == ControlType.Image) {
          child = walker.GetNextSibling(child);
          continue;
        }
        string nm = child.Current.Name ?? "";
        AutomationElement grand = null;
        try { grand = walker.GetFirstChild(child); } catch {}
        if (grand != null) sb.Append(CollectPlainCodeText(walker, child, depth + 1));
        else if (nm.Length > 0) sb.Append(nm);
      } catch {}
      try { child = walker.GetNextSibling(child); } catch { break; }
    }
    return sb.ToString();
  }

  private static string FormatInlineCode(string raw) {
    string clean = Regex.Replace(raw ?? "", "\\\\s+", " ").Trim();
    if (clean.Length == 0) return "";
    if (clean.IndexOf((char)96) >= 0) return (char)96 + "" + (char)96 + " " + clean + " " + (char)96 + "" + (char)96;
    return (char)96 + clean + (char)96;
  }

  private static void CollectInlineTokens(TreeWalker walker, AutomationElement node, List<string> inlineBuf, int depth) {
    if (node == null || depth > 28) return;
    AutomationElement child = null;
    try { child = walker.GetFirstChild(node); } catch { return; }
    if (child == null) {
      try {
        string txt = Regex.Replace(node.Current.Name ?? "", "\\\\s+", " ").Trim();
        if (txt.Length > 0) inlineBuf.Add(txt);
      } catch {}
      return;
    }
    while (child != null) {
      try {
        string cls = child.Current.ClassName ?? "";
        if (IsNoiseClass(cls)) { child = walker.GetNextSibling(child); continue; }
        ControlType ct = child.Current.ControlType;
        if (ct == ControlType.Button || ct == ControlType.Image) { child = walker.GetNextSibling(child); continue; }
        string lct = GetLct(child);
        if (IsCodeLct(lct)) {
          string code = FormatInlineCode(CollectPlainCodeText(walker, child, depth + 1));
          if (code.Length > 0) inlineBuf.Add(code);
        } else if (ct == ControlType.Text || ct == ControlType.Hyperlink) {
          AutomationElement grand = null;
          try { grand = walker.GetFirstChild(child); } catch {}
          if (grand != null) {
            CollectInlineTokens(walker, child, inlineBuf, depth + 1);
          } else {
            string txt = Regex.Replace(child.Current.Name ?? "", "\\\\s+", " ").Trim();
            if (txt.Length > 0) inlineBuf.Add(txt);
          }
        } else {
          CollectInlineTokens(walker, child, inlineBuf, depth + 1);
        }
      } catch {}
      try { child = walker.GetNextSibling(child); } catch { break; }
    }
  }

  private static void EnsureBlockBreak(StringBuilder sb) {
    if (sb.Length == 0) return;
    int len = sb.Length;
    if (len >= 2 && sb[len - 1] == '\\n' && sb[len - 2] == '\\n') return;
    if (sb[len - 1] == '\\n') sb.Append("\\n");
    else sb.Append("\\n\\n");
  }

  private static bool ListItemHasEmptyMarker(TreeWalker walker, AutomationElement li) {
    try {
      AutomationElement first = walker.GetFirstChild(li);
      if (first == null || first.Current.ControlType != ControlType.Text) return false;
      string nm = (first.Current.Name ?? "").Trim();
      AutomationElement grand = null;
      try { grand = walker.GetFirstChild(first); } catch {}
      return nm.Length == 0 && grand == null;
    } catch { return false; }
  }

  private static string ExtractMarkdownFromContainer(AutomationElement container) {
    if (container == null) return "";
    var sb = new StringBuilder();
    var walker = TreeWalker.RawViewWalker;
    WalkMarkdownBlocks(walker, container, sb, 0, -1);
    return Regex.Replace(sb.ToString(), "\\\\n{3,}", "\\n\\n").Trim();
  }

  private static void WalkList(TreeWalker walker, AutomationElement listEl, StringBuilder sb, int depth, int listDepth) {
    AutomationElement item = null;
    try { item = walker.GetFirstChild(listEl); } catch { return; }
    int num = 1;
    string indent = new string(' ', Math.Max(0, listDepth) * 3);
    while (item != null) {
      try {
        ControlType ct = item.Current.ControlType;
        if (ct == ControlType.ListItem) {
          bool isOrdered = (listDepth == 0 && ListItemHasEmptyMarker(walker, item));
          string prefix = isOrdered ? (num.ToString() + ". ") : "- ";
          num++;
          var headBuf = new List<string>();
          var nestedLists = new List<AutomationElement>();
          AutomationElement sub = null;
          try { sub = walker.GetFirstChild(item); } catch {}
          while (sub != null) {
            try {
              string scls = sub.Current.ClassName ?? "";
              if (!IsNoiseClass(scls)) {
                ControlType sct = sub.Current.ControlType;
                if (sct == ControlType.List) {
                  nestedLists.Add(sub);
                } else if (sct != ControlType.Button && sct != ControlType.Image) {
                  string slct = GetLct(sub);
                  if (IsCodeLct(slct)) {
                    string c = FormatInlineCode(CollectPlainCodeText(walker, sub, depth + 2));
                    if (c.Length > 0) headBuf.Add(c);
                  } else {
                    CollectInlineTokens(walker, sub, headBuf, depth + 2);
                  }
                }
              }
            } catch {}
            try { sub = walker.GetNextSibling(sub); } catch { break; }
          }
          string headText = JoinInlineText(headBuf);
          if (headText.Length > 0) {
            if (sb.Length > 0 && sb[sb.Length - 1] != '\\n') sb.Append("\\n");
            sb.Append(indent).Append(prefix).Append(headText).Append("\\n");
          }
          for (int k = 0; k < nestedLists.Count; k++) {
            WalkList(walker, nestedLists[k], sb, depth + 2, listDepth + 1);
          }
        }
      } catch {}
      try { item = walker.GetNextSibling(item); } catch { break; }
    }
    if (listDepth == 0) EnsureBlockBreak(sb);
  }

  private static void WalkMarkdownBlocks(TreeWalker walker, AutomationElement node, StringBuilder sb, int depth, int listDepth) {
    if (node == null || depth > 24) return;
    AutomationElement child = null;
    try { child = walker.GetFirstChild(node); } catch { return; }
    var inlineBuf = new List<string>();
    while (child != null) {
      try {
        string cls = child.Current.ClassName ?? "";
        if (IsNoiseClass(cls)) { child = walker.GetNextSibling(child); continue; }
        ControlType ct = child.Current.ControlType;
        if (ct == ControlType.Button || ct == ControlType.Image) { child = walker.GetNextSibling(child); continue; }
        string lct = GetLct(child);
        if (IsHeadingLct(lct)) {
          FlushInlineBlock(inlineBuf, sb, listDepth < 0);
          var hBuf = new List<string>();
          CollectInlineTokens(walker, child, hBuf, depth + 1);
          string hText = JoinInlineText(hBuf);
          if (hText.Length == 0) hText = Regex.Replace(child.Current.Name ?? "", "\\\\s+", " ").Trim();
          if (hText.Length > 0) {
            EnsureBlockBreak(sb);
            sb.Append("### ").Append(hText).Append("\\n\\n");
          }
        } else if (cls.IndexOf("code-block", StringComparison.OrdinalIgnoreCase) >= 0) {
          FlushInlineBlock(inlineBuf, sb, listDepth < 0);
          string code = CollectPlainCodeText(walker, child, depth + 1).TrimEnd();
          if (code.Length > 0) {
            EnsureBlockBreak(sb);
            string fence = new string((char)96, 3);
            sb.Append(fence).Append("\\n").Append(code).Append("\\n").Append(fence).Append("\\n\\n");
          }
        } else if (IsCodeLct(lct)) {
          string raw = CollectPlainCodeText(walker, child, depth + 1);
          if (raw.IndexOf('\\n') >= 0) {
            FlushInlineBlock(inlineBuf, sb, listDepth < 0);
            EnsureBlockBreak(sb);
            string fence = new string((char)96, 3);
            sb.Append(fence).Append("\\n").Append(raw.TrimEnd()).Append("\\n").Append(fence).Append("\\n\\n");
          } else {
            string code = FormatInlineCode(raw);
            if (code.Length > 0) inlineBuf.Add(code);
          }
        } else if (ct == ControlType.List) {
          FlushInlineBlock(inlineBuf, sb, listDepth < 0);
          if (listDepth < 0) EnsureBlockBreak(sb);
          WalkList(walker, child, sb, depth + 1, Math.Max(0, listDepth + 1));
        } else if (ct == ControlType.Text || ct == ControlType.Hyperlink) {
          AutomationElement grand = null;
          try { grand = walker.GetFirstChild(child); } catch {}
          if (grand != null) {
            CollectInlineTokens(walker, child, inlineBuf, depth + 1);
          } else {
            string txt = child.Current.Name ?? "";
            if (txt.Trim().Length > 0) inlineBuf.Add(Regex.Replace(txt, "\\\\s+", " ").Trim());
          }
        } else if (ct == ControlType.Group || ct == ControlType.Document || ct == ControlType.Custom || ct == ControlType.Pane || ct == ControlType.DataGrid) {
          FlushInlineBlock(inlineBuf, sb, listDepth < 0);
          int beforeLen = sb.Length;
          WalkMarkdownBlocks(walker, child, sb, depth + 1, listDepth);
          if (listDepth < 0 && sb.Length > beforeLen) EnsureBlockBreak(sb);
        } else {
          WalkMarkdownBlocks(walker, child, sb, depth + 1, listDepth);
        }
      } catch {}
      try { child = walker.GetNextSibling(child); } catch { break; }
    }
    FlushInlineBlock(inlineBuf, sb, listDepth < 0);
  }

  private static void FlushInlineBlock(List<string> buf, StringBuilder sb, bool doubleBreak) {
    if (buf.Count == 0) return;
    string line = JoinInlineText(buf);
    buf.Clear();
    if (line.Length > 0) {
      sb.Append(line).Append(doubleBreak ? "\\n\\n" : "\\n");
    }
  }

  private static List<string> ReadThinkingSteps(AutomationElement root, int headerIdx, string headerName, bool expandIfCollapsed) {
    var steps = new List<string>();
    if (root == null || headerIdx < 0) return steps;
    var all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
    if (headerIdx >= all.Count) return steps;
    AutomationElement headerEl = all[headerIdx];
    ExpandCollapsePattern ec = null;
    bool didExpand = false;
    try {
      ec = (ExpandCollapsePattern)headerEl.GetCurrentPattern(ExpandCollapsePattern.Pattern);
      if (expandIfCollapsed && ec.Current.ExpandCollapseState == ExpandCollapseState.Collapsed) {
        ec.Expand();
        didExpand = true;
        Thread.Sleep(220);
        all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
      }
    } catch { ec = null; }
    try {
      int start = -1;
      for (int i = 0; i < all.Count; i++) {
        try {
          if (HasClassToken(all[i], "thinking-header")) {
            string nm = Regex.Replace(all[i].Current.Name ?? "", "\\\\s+", " ").Trim();
            if (nm == headerName) start = i;
          }
        } catch {}
      }
      if (start >= 0) {
        for (int i = start + 1; i < all.Count && i < start + 120; i++) {
          AutomationElement el = all[i];
          string cls = "";
          string nm = "";
          ControlType ct = null;
          try {
            cls = el.Current.ClassName ?? "";
            ct = el.Current.ControlType;
            nm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
          } catch { continue; }
          if (cls.IndexOf("model-response-label-announcer", StringComparison.OrdinalIgnoreCase) >= 0
              || cls.IndexOf("markdown-main-panel", StringComparison.OrdinalIgnoreCase) >= 0
              || cls.IndexOf("thinking-header", StringComparison.OrdinalIgnoreCase) >= 0) {
            break;
          }
          if (ct == ControlType.Text && nm.Length > 0 && nm != "Complete" && nm != "完成") {
            if (steps.Count == 0 || steps[steps.Count - 1] != nm) steps.Add(nm);
          }
        }
      }
    } finally {
      if (didExpand && ec != null) {
        try { ec.Collapse(); } catch {}
      }
    }
    return steps;
  }

  public static string ReadTurnJson(int[] pids, string bgName, int prevRespCount, string prevRespId, string projectDir, bool expandThinking) {
    bool isBg = false;
    IntPtr hDesk = IntPtr.Zero;
    IntPtr hwnd = LocateWindow(pids, bgName, out isBg, out hDesk);
    if (hwnd == IntPtr.Zero) return "{\\"phase\\":\\"\\"}";
    try {
      return RunOnDesk(hDesk, isBg, delegate() {
        var root = AutomationElement.FromHandle(hwnd);
        var all = GetAll(root);
        string approvedLabel = "";
        if (TryApprovePendingAuth(hDesk, isBg, pids, hwnd, root, all, out approvedLabel)) {
          return "{\\"phase\\":\\"running\\",\\"hasNewResponse\\":false,\\"isGenerating\\":true,\\"autoAllowed\\":true,\\"message\\":\\"已自动允许：" + Esc(approvedLabel) + "\\"}";
        }
        int userCount = 0;
        int lastUserIdx = -1;
        int respCount = 0;
        string lastRespId = "";
        int lastRespIdx = -1;
        AutomationElement lastRespEl = null;
        int lastThinkIdx = -1;
        AutomationElement lastThinkEl = null;
        int composerIdx = all.Count;
        bool isGenerating = false;
        for (int i = 0; i < all.Count; i++) {
          AutomationElement el = all[i];
          if (el == null) continue;
          try {
            string aid = el.Current.AutomationId ?? "";
            string cls = el.Current.ClassName ?? "";
            ControlType ct = el.Current.ControlType;
            if (aid.StartsWith("user-query-content-", StringComparison.Ordinal)) {
              userCount++;
              lastUserIdx = i;
            } else if (aid.StartsWith("model-response-message-content", StringComparison.Ordinal)) {
              respCount++;
              lastRespId = aid;
              lastRespIdx = i;
              lastRespEl = el;
            } else if (ct == ControlType.Button && cls.IndexOf("thinking-header", StringComparison.OrdinalIgnoreCase) >= 0) {
              lastThinkIdx = i;
              lastThinkEl = el;
            } else if (ct == ControlType.Edit && composerIdx == all.Count) {
              string enm = el.Current.Name ?? "";
              if (Regex.IsMatch(enm, "prompt|Gemini|Describe a task|输入提示|描述任务|接下来做什么", RegexOptions.IgnoreCase)) {
                composerIdx = i;
              }
            } else if (ct == ControlType.Button) {
              string bnm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
              if (Regex.IsMatch(bnm, "^(Stop|Stop response|Stop generating|停止)$", RegexOptions.IgnoreCase)) {
                isGenerating = true;
              }
            }
          } catch {}
        }
        string threadTitle = ReadActiveThreadTitle(all);
        bool afterLatestUser = (lastUserIdx < 0 || lastRespIdx > lastUserIdx);
        bool hasNewResponse = ((prevRespCount >= 0 && respCount > prevRespCount)
          || (lastRespId.Length > 0 && !string.IsNullOrEmpty(prevRespId) && lastRespId != prevRespId)
          || (prevRespCount == 0 && respCount > 0));
        string thinkingSummary = "";
        bool thinkingDone = false;
        var steps = new List<string>();
        bool hasActionBar = false;
        string responseText = "";
        if (hasNewResponse) {
          if (lastThinkEl != null && lastThinkIdx >= 0 && (lastUserIdx < 0 || lastThinkIdx > lastUserIdx) && (lastRespIdx <= lastUserIdx || lastThinkIdx < lastRespIdx)) {
            try {
              thinkingSummary = Regex.Replace(lastThinkEl.Current.Name ?? "", "\\\\s+", " ").Trim();
              thinkingDone = HasClassToken(lastThinkEl, "done");
              if (expandThinking && thinkingSummary.Length > 0) {
                steps = ReadThinkingSteps(root, lastThinkIdx, thinkingSummary, true);
              }
            } catch {}
          }
          if (lastRespEl != null && afterLatestUser) {
            responseText = ExtractMarkdownFromContainer(lastRespEl);
            for (int i = lastRespIdx + 1; i < composerIdx && i < all.Count; i++) {
              try {
                if (all[i].Current.ControlType == ControlType.Button) {
                  string bnm = Regex.Replace(all[i].Current.Name ?? "", "\\\\s+", " ").Trim();
                  if (bnm == "Copy" || bnm == "Good response" || bnm == "Bad response" || bnm == "复制" || bnm == "好的回答") {
                    hasActionBar = true;
                    break;
                  }
                }
              } catch {}
            }
          }
        }
        bool completed = hasNewResponse && afterLatestUser && responseText.Length > 0 && !isGenerating && hasActionBar && (thinkingSummary.Length == 0 || thinkingDone);
        string phase = completed ? "completed" : "running";
        var sb = new StringBuilder();
        sb.Append("{\\"phase\\":\\"").Append(phase).Append("\\"");
        sb.Append(",\\"hasNewResponse\\":").Append(hasNewResponse ? "true" : "false");
        sb.Append(",\\"isGenerating\\":").Append(isGenerating ? "true" : "false");
        sb.Append(",\\"userCount\\":").Append(userCount);
        sb.Append(",\\"respCount\\":").Append(respCount);
        sb.Append(",\\"respId\\":\\"").Append(Esc(lastRespId)).Append("\\"");
        sb.Append(",\\"hasActionBar\\":").Append(hasActionBar ? "true" : "false");
        sb.Append(",\\"thinkingDone\\":").Append(thinkingDone ? "true" : "false");
        sb.Append(",\\"thinkingSummary\\":\\"").Append(Esc(thinkingSummary)).Append("\\"");
        sb.Append(",\\"thinkingSteps\\":").Append(EscJsonArray(steps));
        sb.Append(",\\"responseText\\":\\"").Append(Esc(responseText)).Append("\\"");
        sb.Append(",\\"threadTitle\\":\\"").Append(Esc(threadTitle)).Append("\\"");
        sb.Append("}");
        return sb.ToString();
      });
    } finally {
      if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
    }
  }
`.trim()
