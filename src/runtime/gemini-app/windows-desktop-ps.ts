// Isolated Win32 desktop (`WinSta0\DshGeminiBg`) + pure-C# UIA engine for
// Gemini.exe on Windows. Running Gemini.exe on a separate desktop isolates
// foreground focus, z-order, and `#32770` file dialogs at the kernel level
// from the user's `WinSta0\Default` desktop — zero CDP, zero hooks, zero patching.
// NOTE: Uses C# 5 syntax only because Windows PowerShell 5.1 compiles via csc v4.

import { CS_WIN_EXTRAS_METHODS } from './windows-desktop-extras.ts'
import { CS_WIN_READER_METHODS } from './windows-desktop-reader.ts'

export const WINDOWS_BG_DESKTOP_NAME = 'DshGeminiBg'

/** Pure C# 5 helper compiled once per short-lived PowerShell invocation. */
export const CS_BG_DESKTOP_SOURCE = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;

public static class DshWinDesktop {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId;
  }
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateDesktop(string name, string dev, IntPtr mode, int flags, uint access, IntPtr sa);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr OpenDesktop(string name, uint flags, bool inherit, uint access);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool CloseDesktop(IntPtr hDesk);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool SetThreadDesktop(IntPtr hDesk);
  [DllImport("user32.dll")]
  public static extern bool EnumDesktopWindows(IntPtr hDesk, EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")]
  public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")]
  public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")]
  public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inh, uint fl, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")]
  public static extern bool CloseHandle(IntPtr h);

  private static string Esc(string s) {
    if (s == null) return "";
    var sb = new StringBuilder(s.Length + 8);
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (c == '\\\\') sb.Append("\\\\\\\\");
      else if (c == '"') sb.Append("\\\\\\"");
      else if (c == '\\r') sb.Append("\\\\r");
      else if (c == '\\n') sb.Append("\\\\n");
      else if (c == '\\t') sb.Append("\\\\t");
      else if (c < 0x20) sb.Append("\\\\u" + ((int)c).ToString("x4"));
      else sb.Append(c);
    }
    return sb.ToString();
  }

  private static bool PidMatches(uint pid, int[] pids) {
    if (pids == null) return false;
    for (int i = 0; i < pids.Length; i++) {
      if ((uint)pids[i] == pid) return true;
    }
    return false;
  }

  private static IntPtr FindWindowIn(IntPtr hDesk, bool useDesk, int[] pids) {
    IntPtr found = IntPtr.Zero;
    EnumProc cb = delegate(IntPtr h, IntPtr l) {
      if (!IsWindowVisible(h)) return true;
      uint pid = 0;
      GetWindowThreadProcessId(h, out pid);
      if (!PidMatches(pid, pids)) return true;
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      if (sb.Length > 0) { found = h; return false; }
      return true;
    };
    if (useDesk) EnumDesktopWindows(hDesk, cb, IntPtr.Zero);
    else EnumWindows(cb, IntPtr.Zero);
    return found;
  }

  public static IntPtr LocateWindow(int[] pids, string bgName, out bool isBg, out IntPtr hDesk) {
    isBg = false;
    hDesk = IntPtr.Zero;
    if (pids == null || pids.Length == 0) return IntPtr.Zero;
    if (!string.IsNullOrEmpty(bgName)) {
      IntPtr bg = OpenDesktop(bgName, 0, false, 0x01FF);
      if (bg != IntPtr.Zero) {
        IntPtr hw = FindWindowIn(bg, true, pids);
        if (hw != IntPtr.Zero) {
          isBg = true;
          hDesk = bg;
          return hw;
        }
        CloseDesktop(bg);
      }
    }
    return FindWindowIn(IntPtr.Zero, false, pids);
  }

  private static AutomationElementCollection GetAll(AutomationElement root) {
    var all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
    if (all.Count < 20) {
      Thread.Sleep(350);
      all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
    }
    return all;
  }

  private static AutomationElement MatchControl(AutomationElementCollection all, string[] types, string pattern) {
    if (all == null) return null;
    var rx = new Regex(pattern, RegexOptions.IgnoreCase);
    foreach (AutomationElement el in all) {
      if (el == null) continue;
      try {
        string ct = el.Current.ControlType.ProgrammaticName.Replace("ControlType.", "");
        bool okType = false;
        for (int i = 0; i < types.Length; i++) {
          if (types[i] == ct) { okType = true; break; }
        }
        if (!okType) continue;
        string nm = Regex.Replace(el.Current.Name ?? "", "\\\\s+", " ").Trim();
        if (rx.IsMatch(nm)) return el;
      } catch {}
    }
    return null;
  }

  private static bool TryInvoke(AutomationElement el) {
    try {
      var inv = (InvokePattern)el.GetCurrentPattern(InvokePattern.Pattern);
      inv.Invoke();
      return true;
    } catch { return false; }
  }

  private static string RunOnDesk(IntPtr hDesk, bool isBg, Func<string> body) {
    if (!isBg) return body();
    string outStr = "";
    Exception err = null;
    var th = new Thread(delegate() {
      try {
        if (!SetThreadDesktop(hDesk)) {
          err = new Exception("SetThreadDesktop failed: " + Marshal.GetLastWin32Error());
          return;
        }
        outStr = body();
      } catch (Exception ex) { err = ex; }
    });
    th.SetApartmentState(ApartmentState.MTA);
    th.Start();
    th.Join();
    if (err != null) throw err;
    return outStr;
  }

  public static int SpawnOnDesktop(string exe, string args, string cwd, string deskName, int waitMs) {
    IntPtr hDesk = CreateDesktop(deskName, null, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    if (hDesk == IntPtr.Zero) throw new Exception("CreateDesktop failed: " + Marshal.GetLastWin32Error());
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    try {
      STARTUPINFO si = new STARTUPINFO();
      si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
      si.lpDesktop = "WinSta0\\\\" + deskName;
      si.dwFlags = 1;
      si.wShowWindow = 4; // SW_SHOWNOACTIVATE: never steal foreground focus on cold start
      string cmd = string.IsNullOrEmpty(args) ? ("\\"" + exe + "\\"") : ("\\"" + exe + "\\" " + args);
      bool ok = CreateProcess(exe, cmd, IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, cwd, ref si, out pi);
      if (!ok) throw new Exception("CreateProcess failed: " + Marshal.GetLastWin32Error());
      int pid = pi.dwProcessId;
      CloseHandle(pi.hProcess);
      CloseHandle(pi.hThread);
      int[] pidArr = new int[] { pid };
      int waited = 0;
      while (waited < waitMs) {
        if (FindWindowIn(hDesk, true, pidArr) != IntPtr.Zero) break;
        Thread.Sleep(250);
        waited += 250;
      }
      return pid;
    } finally {
      CloseDesktop(hDesk);
    }
  }

  public static string ProbeJson(int[] pids, string bgName) {
    bool isBg = false;
    IntPtr hDesk = IntPtr.Zero;
    IntPtr hwnd = LocateWindow(pids, bgName, out isBg, out hDesk);
    if (hwnd == IntPtr.Zero) {
      return "{\\"running\\":" + (pids != null && pids.Length > 0 ? "true" : "false") + ",\\"hasWindow\\":false,\\"hasComposer\\":false,\\"hasTaskMode\\":false}";
    }
    try {
      return RunOnDesk(hDesk, isBg, delegate() {
        try {
          var root = AutomationElement.FromHandle(hwnd);
          var all = GetAll(root);
          var composer = MatchControl(all, new string[] { "Edit" }, "prompt|Gemini|Describe a task|输入提示|描述任务|接下来做什么");
          var taskBtn = MatchControl(all, new string[] { "Button" }, "^(Task|任务)$");
          var modeBtn = MatchControl(all, new string[] { "Button" }, "Open mode picker|mode picker|当前模型|Next model|下一个模型");
          var acctEl = MatchControl(all, new string[] { "Hyperlink", "Button" }, "Google Account:|@[a-zA-Z0-9.-]+\\\\.[a-zA-Z]{2,}");
          string activeModel = "";
          if (modeBtn != null) {
            string mn = Regex.Replace(modeBtn.Current.Name ?? "", "\\\\s+", " ").Trim();
            var m1 = Regex.Match(mn, "currently\\\\s+(.+)$", RegexOptions.IgnoreCase);
            var m2 = Regex.Match(mn, "[:：]\\\\s*(.+)$");
            if (m1.Success) activeModel = m1.Groups[1].Value.Trim();
            else if (m2.Success) activeModel = m2.Groups[1].Value.Trim();
          }
          string email = "";
          if (acctEl != null) {
            string an = Regex.Replace(acctEl.Current.Name ?? "", "\\\\s+", " ").Trim();
            var em = Regex.Match(an, "([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\\\.[a-zA-Z]{2,})");
            if (em.Success) email = em.Groups[1].Value;
          }
          var sb = new StringBuilder();
          sb.Append("{\\"running\\":true,\\"hasWindow\\":true");
          sb.Append(",\\"desktop\\":\\"").Append(isBg ? "background" : "default").Append("\\"");
          sb.Append(",\\"hasComposer\\":").Append(composer != null ? "true" : "false");
          sb.Append(",\\"hasTaskMode\\":").Append(taskBtn != null ? "true" : "false");
          sb.Append(",\\"windowTitle\\":\\"").Append(Esc(root.Current.Name ?? "")).Append("\\"");
          if (activeModel.Length > 0) sb.Append(",\\"activeModel\\":\\"").Append(Esc(activeModel)).Append("\\"");
          if (email.Length > 0) sb.Append(",\\"email\\":\\"").Append(Esc(email)).Append("\\"");
          sb.Append("}");
          return sb.ToString();
        } catch (Exception ex) {
          return "{\\"running\\":true,\\"hasWindow\\":true,\\"hasComposer\\":false,\\"hasTaskMode\\":false,\\"error\\":\\"" + Esc(ex.Message) + "\\"}";
        }
      });
    } finally {
      if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
    }
  }

  private static bool TryConnectFolderBg(IntPtr hDesk, AutomationElement root, string projectDir) {
    if (string.IsNullOrEmpty(projectDir)) return false;
    string trimmed = projectDir.TrimEnd('\\\\', '/');
    int sep = Math.Max(trimmed.LastIndexOf('\\\\'), trimmed.LastIndexOf('/'));
    string leaf = sep >= 0 ? trimmed.Substring(sep + 1) : trimmed;
    var all = GetAll(root);
    var folderBtn = MatchControl(all, new string[] { "Button", "MenuItem" }, "^(Folder|Folders|Connected folder|文件夹|已连接文件夹)");
    if (folderBtn == null) return false;
    string curName = Regex.Replace(folderBtn.Current.Name ?? "", "\\\\s+", " ").Trim();
    if (leaf.Length > 0 && curName.IndexOf(leaf, StringComparison.OrdinalIgnoreCase) >= 0) return true;
    if (!TryInvoke(folderBtn)) {
      try {
        var exp = (ExpandCollapsePattern)folderBtn.GetCurrentPattern(ExpandCollapsePattern.Pattern);
        exp.Expand();
      } catch { return false; }
    }
    Thread.Sleep(300);
    // Search strictly inside popup Menu -> MenuItem (never chat transcript ListItem/Button nodes).
    AutomationElement addItem = null;
    var menuCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Menu);
    var miCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem);
    var folderItemRx = new Regex("Add folder|Connect folder|Select folder|Choose folder|添加文件夹|连接文件夹|选择文件夹|本地文件夹", RegexOptions.IgnoreCase);
    for (int mp = 0; mp < 6 && addItem == null; mp++) {
      var menus = root.FindAll(TreeScope.Descendants, menuCond);
      for (int mi = 0; mi < menus.Count && addItem == null; mi++) {
        var items = menus[mi].FindAll(TreeScope.Descendants, miCond);
        for (int ji = 0; ji < items.Count; ji++) {
          if (folderItemRx.IsMatch(items[ji].Current.Name ?? "")) { addItem = items[ji]; break; }
        }
      }
      if (addItem == null) {
        var allMis = root.FindAll(TreeScope.Descendants, miCond);
        for (int ji = 0; ji < allMis.Count; ji++) {
          if (folderItemRx.IsMatch(allMis[ji].Current.Name ?? "")) { addItem = allMis[ji]; break; }
        }
      }
      if (addItem == null) Thread.Sleep(150);
    }
    if (addItem != null && !TryInvoke(addItem)) return false;
    IntPtr dlgHwnd = IntPtr.Zero;
    for (int i = 0; i < 15 && dlgHwnd == IntPtr.Zero; i++) {
      Thread.Sleep(200);
      EnumDesktopWindows(hDesk, delegate(IntPtr h, IntPtr l) {
        if (!IsWindowVisible(h)) return true;
        var cls = new StringBuilder(64);
        GetClassName(h, cls, 64);
        if (cls.ToString() != "#32770") return true;
        var title = new StringBuilder(256);
        GetWindowText(h, title, 256);
        if (Regex.IsMatch(title.ToString(), "Folder|Select|Open|文件夹|选择|打开", RegexOptions.IgnoreCase)) {
          dlgHwnd = h; return false;
        }
        return true;
      }, IntPtr.Zero);
    }
    if (dlgHwnd == IntPtr.Zero) return false;
    var dlg = AutomationElement.FromHandle(dlgHwnd);
    var dAll = dlg.FindAll(TreeScope.Descendants, Condition.TrueCondition);
    var pathEdit = MatchControl(dAll, new string[] { "Edit" }, "^(Folder|Folder name|文件夹|文件夹名称):?$");
    if (pathEdit == null) {
      foreach (AutomationElement el in dAll) {
        try {
          if (el.Current.ControlType == ControlType.Edit && el.Current.IsEnabled) pathEdit = el;
        } catch {}
      }
    }
    if (pathEdit == null) return false;
    try {
      var vp = (ValuePattern)pathEdit.GetCurrentPattern(ValuePattern.Pattern);
      vp.SetValue(projectDir);
    } catch { return false; }
    Thread.Sleep(180);
    var okBtn = MatchControl(dAll, new string[] { "Button" }, "^(Select Folder|Choose Folder|Open|选择文件夹|打开)$");
    if (okBtn != null && okBtn.Current.IsEnabled && TryInvoke(okBtn)) {
      Thread.Sleep(350);
      return true;
    }
    return false;
  }

  public static string DispatchJson(int[] pids, string bgName, string promptText, string projectDir, bool startNewChat, bool preferTaskMode, bool allowBgFolderDialog) {
    return DispatchJsonEx(pids, bgName, promptText, projectDir, startNewChat, preferTaskMode, allowBgFolderDialog, "", "", "");
  }

  public static string DispatchJsonEx(int[] pids, string bgName, string promptText, string projectDir, bool startNewChat, bool preferTaskMode, bool allowBgFolderDialog, string targetThreadTitle, string firstUserHint, string targetModel) {
    bool isBg = false;
    IntPtr hDesk = IntPtr.Zero;
    IntPtr hwnd = LocateWindow(pids, bgName, out isBg, out hDesk);
    if (hwnd == IntPtr.Zero) return "{\\"ok\\":false,\\"error\\":\\"DRIVER_UNAVAILABLE: Gemini.exe is not running\\"}";
    try {
      return RunOnDesk(hDesk, isBg, delegate() {
        // Never call SetForegroundWindow during automated dispatch (keeps DSH foreground silent).
        var root = AutomationElement.FromHandle(hwnd);
        var all = GetAll(root);
        bool reusedThread = false;
        if (!startNewChat && !string.IsNullOrEmpty(targetThreadTitle)) {
          reusedThread = SelectThreadDisambiguated(root, all, targetThreadTitle, firstUserHint);
          if (!reusedThread) {
            return "{\\"ok\\":false,\\"error\\":\\"THREAD_NOT_FOUND: Gemini.exe thread missing for follow-up\\"}";
          }
          all = GetAll(root);
        }
        if (startNewChat) {
          var newBtn = MatchControl(all, new string[] { "Hyperlink", "Button" }, "^(New chat|New task|发起新对话|新建任务)$");
          if (newBtn != null && TryInvoke(newBtn)) {
            Thread.Sleep(500);
            all = GetAll(root);
          }
        }
        if (preferTaskMode && !reusedThread) {
          AutomationElement taskBtn = null;
          for (int ti = 0; ti < 12 && taskBtn == null; ti++) {
            taskBtn = MatchControl(all, new string[] { "Button", "RadioButton", "TabItem", "ToggleButton" }, "^(Task|任务)$");
            if (taskBtn == null) { Thread.Sleep(250); all = GetAll(root); }
          }
          if (taskBtn != null) {
            bool toggled = false;
            try {
              var tog = (TogglePattern)taskBtn.GetCurrentPattern(TogglePattern.Pattern);
              if (tog.Current.ToggleState != ToggleState.On) { tog.Toggle(); Thread.Sleep(350); all = GetAll(root); }
              toggled = true;
            } catch {}
            if (!toggled && TryInvoke(taskBtn)) { Thread.Sleep(350); all = GetAll(root); }
          }
        }
        if (!string.IsNullOrEmpty(targetModel)) {
          try { if (TrySelectModelPicker(root, all, targetModel)) { all = GetAll(root); } } catch {}
        }
        bool folderConnected = HasConnectedFolderChip(all, projectDir);
        if (isBg && allowBgFolderDialog && !string.IsNullOrEmpty(projectDir)) {
          if (!folderConnected) {
            try { folderConnected = TryConnectFolderBg(hDesk, root, projectDir); all = GetAll(root); } catch {}
          }
        }
        int beforeUserCount = 0;
        int beforeRespCount = 0;
        string beforeRespId = "";
        CountTurns(all, out beforeUserCount, out beforeRespCount, out beforeRespId);
        AutomationElement composer = null;
        for (int a = 0; a < 20 && composer == null; a++) {
          composer = MatchControl(all, new string[] { "Edit" }, "prompt|Gemini|Describe a task|输入提示|描述任务|接下来做什么");
          if (composer == null) { Thread.Sleep(150); all = GetAll(root); }
        }
        if (composer == null) return "{\\"ok\\":false,\\"error\\":\\"UI_SELECTOR_DRIFT: Gemini.exe composer text box not found\\"}";
        try {
          var vp = (ValuePattern)composer.GetCurrentPattern(ValuePattern.Pattern);
          vp.SetValue(promptText);
        } catch (Exception ex) {
          return "{\\"ok\\":false,\\"error\\":\\"EXECUTION_FAILED: failed to write Gemini.exe composer: " + Esc(ex.Message) + "\\"}";
        }
        Thread.Sleep(250);
        bool sent = false;
        for (int a = 0; a < 20 && !sent; a++) {
          all = GetAll(root);
          var sendBtn = MatchControl(all, new string[] { "Button" }, "^(Send message|Send|Submit|发送|提交)$");
          if (sendBtn != null && sendBtn.Current.IsEnabled && TryInvoke(sendBtn)) { sent = true; break; }
          Thread.Sleep(150);
        }
        if (!sent) return "{\\"ok\\":false,\\"error\\":\\"UI_SELECTOR_DRIFT: Gemini.exe send button not found\\"}";
        bool needsAllow = false;
        bool autoAllowed = false;
        string threadTitle = "";
        string actualFirstHint = "";
        Thread.Sleep(600);
        try {
          var after = GetAll(root);
          string approvedLabel = "";
          if (TryApprovePendingAuth(hDesk, isBg, pids, hwnd, root, after, out approvedLabel)) {
            autoAllowed = true;
          }
          threadTitle = ReadActiveThreadTitle(after);
          actualFirstHint = ReadFirstUserHint(after);
        } catch {}
        return "{\\"ok\\":true,\\"desktop\\":\\"" + (isBg ? "background" : "default") + "\\",\\"folderConnected\\":" + (folderConnected ? "true" : "false") + ",\\"autoAllowed\\":" + (autoAllowed ? "true" : "false") + ",\\"needsFolderAllow\\":" + (needsAllow ? "true" : "false") + ",\\"reusedThread\\":" + (reusedThread ? "true" : "false") + ",\\"beforeUserCount\\":" + beforeUserCount + ",\\"beforeRespCount\\":" + beforeRespCount + ",\\"beforeRespId\\":\\"" + Esc(beforeRespId) + "\\",\\"threadTitle\\":\\"" + Esc(threadTitle) + "\\",\\"firstUserHint\\":\\"" + Esc(actualFirstHint) + "\\"}";
      });
    } finally {
      if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
    }
  }

  public static string PollStatusJson(int[] pids, string bgName, string projectDir) {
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
          return "{\\"phase\\":\\"running\\",\\"message\\":\\"已自动允许：" + Esc(approvedLabel) + "\\",\\"autoAllowed\\":true}";
        }
        return "{\\"phase\\":\\"\\"}";
      });
    } finally {
      if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
    }
  }

  public static string CancelJson(int[] pids, string bgName) {
    bool isBg = false;
    IntPtr hDesk = IntPtr.Zero;
    IntPtr hwnd = LocateWindow(pids, bgName, out isBg, out hDesk);
    if (hwnd == IntPtr.Zero) return "{\\"ok\\":false}";
    try {
      return RunOnDesk(hDesk, isBg, delegate() {
        var root = AutomationElement.FromHandle(hwnd);
        var all = GetAll(root);
        var stopBtn = MatchControl(all, new string[] { "Button" }, "^(Stop|Stop response|Stop generating|停止)$");
        bool ok = stopBtn != null && TryInvoke(stopBtn);
        return "{\\"ok\\":" + (ok ? "true" : "false") + "}";
      });
    } finally {
      if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
    }
  }

${CS_WIN_READER_METHODS}

${CS_WIN_EXTRAS_METHODS}

  public static string FocusJson(int[] pids) {
    IntPtr hwnd = FindWindowIn(IntPtr.Zero, false, pids);
    if (hwnd == IntPtr.Zero) return "{\\"ok\\":false}";
    ShowWindowAsync(hwnd, 9);
    SetForegroundWindow(hwnd);
    return "{\\"ok\\":true}";
  }
}
`.trim()
