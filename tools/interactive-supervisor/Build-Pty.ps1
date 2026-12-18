param([string]$OutputDirectory = (Join-Path $PSScriptRoot 'runtime\bin'), [string]$OutputName = 'SupervisorPty.exe')
$ErrorActionPreference = 'Stop'
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$output = Join-Path $OutputDirectory $OutputName
& (Join-Path $framework 'csc.exe') /nologo /target:exe /platform:x64 ('/out:' + $output) ('/reference:' + (Join-Path $framework 'System.Web.Extensions.dll')) (Join-Path $PSScriptRoot 'PtyConsole.cs')
if ($LASTEXITCODE -ne 0) { throw 'PTY build failed.' }
Write-Output $output
