// Best-effort PowerShell UIA helper that connects the project folder inside
// Gemini.exe's bottom-bar `Folder` picker (supports Windows native paths and
// `\\wsl.localhost\<distro>\...` UNC paths). Split out of windows-account-probe.ts
// so both files stay cleanly within the module line budget.

export const PS_ENSURE_FOLDER_HELPER = `
function Ensure-GeminiFolderConnected([System.Windows.Automation.AutomationElement]$Root, [string]$ProjectDir) {
  if ([string]::IsNullOrWhiteSpace($ProjectDir)) { return $false }
  $leaf = [System.IO.Path]::GetFileName($ProjectDir.TrimEnd('\\', '/'))
  $all = Get-UiDescendants $Root
  $folderBtn = Match-Control $all @('Button','MenuItem') '^(Folder|Folders|Connected folder|文件夹|已连接文件夹)'
  if ($null -eq $folderBtn) { return $false }
  $curName = ($folderBtn.Current.Name -replace '\\s+',' ').Trim()
  if ($leaf -and $curName.IndexOf($leaf, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
  try {
    $inv = $folderBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $inv.Invoke()
  } catch {
    try {
      $exp = $folderBtn.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
      $exp.Expand()
    } catch { return $false }
  }
  Start-Sleep -Milliseconds 300
  $allMenu = Get-UiDescendants $Root
  $addItem = Match-Control $allMenu @('MenuItem','Button','ListItem') 'Add folder|Connect folder|Select folder|Choose folder|添加文件夹|连接文件夹|选择文件夹|本地文件夹'
  if ($null -ne $addItem) {
    try {
      $addInv = $addItem.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      $addInv.Invoke()
    } catch { return $false }
  }
  $dialog = $null
  for ($i = 0; $i -lt 12 -and $null -eq $dialog; $i++) {
    Start-Sleep -Milliseconds 200
    $desktop = [System.Windows.Automation.AutomationElement]::RootElement
    $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, '#32770')
    $wins = $desktop.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
    foreach ($w in $wins) {
      $wt = [string]$w.Current.Name
      if ($wt -match 'Folder|Select|Open|文件夹|选择|打开') { $dialog = $w; break }
    }
    if ($null -eq $dialog) {
      $sub = $Root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
      if ($null -ne $sub) { $dialog = $sub }
    }
  }
  if ($null -eq $dialog) { return $false }
  $dAll = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  $pathEdit = Match-Control $dAll @('Edit') '^(Folder|Folder name|文件夹|文件夹名称):?$'
  if ($null -eq $pathEdit) {
    foreach ($el in $dAll) {
      if ($el.Current.ControlType.ProgrammaticName -eq 'ControlType.Edit' -and $el.Current.IsEnabled) { $pathEdit = $el }
    }
  }
  if ($null -eq $pathEdit) { return $false }
  try {
    $vp = $pathEdit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    $vp.SetValue($ProjectDir)
  } catch { return $false }
  Start-Sleep -Milliseconds 180
  $okBtn = Match-Control $dAll @('Button') '^(Select Folder|Choose Folder|Open|选择文件夹|打开)$'
  if ($null -ne $okBtn -and $okBtn.Current.IsEnabled) {
    try {
      $okInv = $okBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      $okInv.Invoke()
      Start-Sleep -Milliseconds 350
      return $true
    } catch { return $false }
  }
  return $false
}
`.trim()
