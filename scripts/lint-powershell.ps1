<#
  Lints all PowerShell scripts under `scripts/` (or `-TargetPath`) using PSScriptAnalyzer,
  including PowerShell 5.1 and 7.0 syntax compatibility checks.
  Fails closed if PSScriptAnalyzer is not installed or reports any Warning/Error diagnostic.
#>
param(
    [string]$TargetPath = 'scripts'
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Module -ListAvailable -Name PSScriptAnalyzer)) {
    throw 'PSScriptAnalyzer module is not installed. Install with: Install-Module -Name PSScriptAnalyzer -Scope CurrentUser -Force'
}

$settings = @{
    IncludeDefaultRules = $true
    Rules               = @{
        PSUseCompatibleSyntax = @{
            Enable         = $true
            TargetVersions = @('5.1', '7.0')
        }
    }
}

$diagnostics = @(Invoke-ScriptAnalyzer -Path $TargetPath -Recurse -Severity Warning,Error -Settings $settings)
if ($diagnostics.Count -gt 0) {
    $diagnostics | Format-Table -AutoSize | Out-String | Write-Error
    exit 1
}

Write-Output 'PSScriptAnalyzer check passed (0 warnings/errors).'
