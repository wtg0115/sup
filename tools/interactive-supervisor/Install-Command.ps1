# sup·sup-claude·sup-codex 명령을 쓰려고 이 도구의 command 폴더를 사용자 PATH 에 넣는다. 넣기 전에 묻는다.
# 되돌리기: -Uninstall. 사용자 PATH(HKCU) 한 항목만 바꾼다. ~/.claude, ~/.codex 는 건드리지 않는다.
# 바꾼 PATH 는 새로 연 터미널부터 보인다.
# 레지스트리 값을 펼치지 않고 읽고(DoNotExpandEnvironmentNames) 원래 값 종류 그대로 쓴다. [Environment]::Get/Set 은
# %USERPROFILE% 같은 항목을 풀어서 REG_SZ 로 굳힌다(10-20). -KeyPath 는 시험용(HKCU 아래 다른 키).
param([switch]$Uninstall, [switch]$Yes, [switch]$DryRun, [string]$KeyPath = 'Environment')
$ErrorActionPreference = 'Stop'
$folder = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'command')).Path
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($KeyPath)
try {
  $exists = $key.GetValueNames() -contains 'Path'
  $current = if ($exists) { [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { '' }
  # A new user Path is REG_EXPAND_SZ, as Windows creates it.
  $kind = if ($exists) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
  $entries = @(if ($current) { $current -split ';' | Where-Object { $_ -ne '' } })
  $same = { param($entry) [Environment]::ExpandEnvironmentVariables($entry).TrimEnd('\') -ieq $folder.TrimEnd('\') }
  $present = @($entries | Where-Object { & $same $_ }).Count -gt 0
  if ($Uninstall) {
    if (-not $present) { Write-Output ('PATH 에 없다: ' + $folder); exit 0 }
    $next = ($entries | Where-Object { -not (& $same $_) }) -join ';'
    $question = 'PATH 에서 뺄까? ' + $folder
  } else {
    if ($present) { Write-Output ('이미 PATH 에 있다: ' + $folder); exit 0 }
    $next = (@($entries) + $folder) -join ';'
    $question = '사용자 PATH 끝에 넣을까? ' + $folder
  }
  if ($DryRun) { Write-Output ('바꿀 사용자 PATH(' + $kind + '): ' + $next); exit 0 }
  if (-not $Yes) {
    $answer = Read-Host ($question + ' (y/N)')
    if ($answer -notin @('y', 'Y')) { Write-Output '아무것도 안 바꿨다.'; exit 0 }
  }
  $key.SetValue('Path', $next, $kind)
} finally { $key.Close() }
# Tell running programs (Explorer, new terminals) the environment changed, as SetEnvironmentVariable did.
if ($KeyPath -eq 'Environment') {
  Add-Type -Namespace SupInstall -Name Native -MemberDefinition '[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr hWnd, uint msg, System.UIntPtr wParam, string lParam, uint flags, uint timeout, out System.UIntPtr result);'
  $ignored = [UIntPtr]::Zero
  [void][SupInstall.Native]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$ignored)
}
Write-Output ($(if ($Uninstall) { '뺐다. ' } else { '넣었다. 새 PowerShell 에서 sup-claude·sup-codex·sup 을 쓸 수 있다. 되돌리기: ' + $MyInvocation.MyCommand.Path + ' -Uninstall' }))
