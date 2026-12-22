<#
  Lints all PowerShell scripts under `scripts/` using PSScriptAnalyzer.
  Fails closed if PSScriptAnalyzer is not installed or reports any Warning/Error diagnostic.
#>
$ErrorActionPreference = 'Stop'

if (-not (Get-Module -ListAvailable -Name PSScriptAnalyzer)) {
    throw 'PSScriptAnalyzer module is not installed. Install with: Install-Module -Name PSScriptAnalyzer -Scope CurrentUser -Force'
}

$diagnostics = @(Invoke-ScriptAnalyzer -Path 'scripts' -Recurse -Severity Warning,Error)
if ($diagnostics.Count -gt 0) {
    $diagnostics | Format-Table -AutoSize | Out-String | Write-Error
    exit 1
}

Write-Output 'PSScriptAnalyzer check passed (0 warnings/errors).'
