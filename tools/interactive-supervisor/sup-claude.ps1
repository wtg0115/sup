param(
  [Parameter(Position = 0)][string]$Task,
  [string]$Project = (Get-Location).Path,
  [string]$Prompt, [string]$PromptFile, [string]$TaskFile,
  [Nullable[double]]$Threshold = $null, [Nullable[double]]$Warn = $null,
  [Nullable[double]]$ReturnAt = $null,
  [switch]$Manual, [switch]$Demo, [switch]$NoOverlay, [switch]$AllowUnverified, [switch]$AutoReview, [switch]$Help
)
$options = @{}
foreach ($key in $PSBoundParameters.Keys) { $options[$key] = $PSBoundParameters[$key] }
$options.Project = $Project
& (Join-Path $PSScriptRoot 'Start-Command.ps1') -Start claude @options
exit $LASTEXITCODE
