<#
  Installs a Windows package under a disposable user profile and exercises
  default installation, a custom path, the shell shortcut, and a reinstall,
  delegating startup log and SQLite immutability verification to `xtask`.
#>
param(
    [Parameter(Mandatory)]
    [string]$SetupPath,
    [switch]$RequireMissingWebView2,
    [string]$XtaskBin = '',
    [string]$FixturesDir = ''
)

$ErrorActionPreference = 'Stop'
$setup = (Resolve-Path -LiteralPath $SetupPath).Path
$config = Get-Content -LiteralPath 'apps/desktop/src-tauri/tauri.conf.json' -Encoding UTF8 -Raw | ConvertFrom-Json
$defaultLocation = Join-Path $env:LOCALAPPDATA $config.productName
$pamuRoot = Join-Path $env:USERPROFILE '.pamu'
$data = Join-Path $pamuRoot 'data'
$worktreesRoot = Join-Path $pamuRoot 'worktrees'
$webviewCache = Join-Path $env:LOCALAPPDATA 'pamu-webview'
$database = Join-Path $data 'agent.sqlite3'
$startupLog = Join-Path $data 'logs/pamu.log'
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$($config.productName)"
$publisher = $config.identifier.Split('.')[-2]
$locationKey = "HKCU:\Software\$publisher\$($config.productName)"
$bridgeSource = 'apps/desktop/.stage/providers/claude-bridge.mjs'
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('pamu-smoke-' + [guid]::NewGuid().ToString('N'))
$customLocation = Join-Path $testRoot '安装 位置'

# Returns the registered Evergreen Runtime version from either installation scope.
function Get-InstalledWebView2Version {
    $runtimeKey = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    $registrations = @("HKLM:\SOFTWARE\WOW6432Node\$runtimeKey", "HKCU:\SOFTWARE\$runtimeKey")
    foreach ($registration in $registrations) {
        $runtimeVersion = Get-ItemPropertyValue -LiteralPath $registration -Name 'pv' -ErrorAction SilentlyContinue
        if ($runtimeVersion -and $runtimeVersion -ne '0.0.0.0') {
            return $runtimeVersion
        }
    }
}

if ($RequireMissingWebView2) {
    $existingRuntime = Get-InstalledWebView2Version
    if ($existingRuntime) {
        throw "Use an environment without WebView2 Runtime. Found $existingRuntime."
    }
    Write-Output 'WebView2 Runtime is absent before installation.'
}

# Keep the smoke test from replacing a user's installed app or data.
if ((Test-Path -LiteralPath $uninstallKey) -or (Test-Path -LiteralPath $locationKey) -or
    (Test-Path -LiteralPath $defaultLocation) -or
    (Test-Path -LiteralPath $data) -or
    (Test-Path -LiteralPath $worktreesRoot) -or
    (Test-Path -LiteralPath $webviewCache) -or
    (Get-Process -Name 'pamu' -ErrorAction SilentlyContinue)) {
    throw 'Use an account with no existing Pamu installation or user data.'
}
$smokeStarted = $true

# Runs NSIS without adding a graphical prompt to the smoke test.
function Invoke-SetupCommand([string]$Executable, [string]$Arguments) {
    # NSIS starts an uninstall child from the temporary directory.
    $command = Start-Process -FilePath $Executable -ArgumentList $Arguments -Wait -PassThru -WindowStyle Hidden
    if ($command.ExitCode -ne 0) {
        throw "Setup exited with $($command.ExitCode): $Executable"
    }
}

# Waits until NSIS's temporary child uninstaller (`Au_.exe`) finishes removing the uninstall registration and exits.
function Wait-UninstallComplete {
    for ($attempt = 0; $attempt -lt 80; $attempt++) {
        $regRemoved = -not (Test-Path -LiteralPath $uninstallKey)
        $childRunning = @(Get-Process -Name '?u_' -ErrorAction SilentlyContinue).Count -gt 0
        if ($regRemoved -and -not $childRunning) {
            return
        }
        Start-Sleep -Milliseconds 250
    }
    throw "Timed out waiting for Windows uninstaller to remove $uninstallKey and exit."
}

# Reads the registered folder from the current-user uninstall entry.
function Get-InstallLocation {
    return (Get-ItemPropertyValue -LiteralPath $uninstallKey -Name InstallLocation).Trim('"')
}

# Checks the installed resource, registration, and executable metadata.
function Assert-InstalledPackage([string]$Location) {
    if ((Get-InstallLocation) -ne $Location) {
        throw "Setup registered a different install location than expected: $Location"
    }
    $application = Get-Item -LiteralPath (Join-Path $Location 'pamu.exe')
    if ($application.VersionInfo.ProductName -cne $config.productName -or
        $application.VersionInfo.ProductVersion -notlike "$($config.version)*") {
        throw 'Installed version or product name does not match tauri.conf.json.'
    }
    $installedBridge = Join-Path $Location 'providers/claude-bridge.mjs'
    if ((Get-FileHash -LiteralPath $installedBridge).Hash -ne
        (Get-FileHash -LiteralPath $bridgeSource).Hash) {
        throw 'Installed Claude bridge differs from the build output.'
    }
}

$xtaskExecutable = $XtaskBin

# Invokes the prebuilt or workspace `xtask` CLI and throws on non-zero exit.
function Invoke-Xtask([string[]]$Arguments) {
    if ($xtaskExecutable) {
        & $xtaskExecutable @Arguments
    } else {
        & cargo run --locked --quiet --package xtask -- @Arguments
    }
    if ($LASTEXITCODE -ne 0) {
        throw "xtask $($Arguments -join ' ') failed (exit $LASTEXITCODE)."
    }
}

# Verifies a fresh launch reaches readiness or records a numbered storage failure without rewriting the fixture.
function Assert-StartMenuLaunch([string]$Location, [switch]$ExpectStorageFailure, [string]$ExpectedSha256 = '') {
    $shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) "$($config.productName).lnk"
    $application = Join-Path $Location 'pamu.exe'
    $savedPath = $env:Path
    $runningApp = $null
    $originalHash = if ($ExpectStorageFailure) { $ExpectedSha256 } else { '' }
    try {
        if (Test-Path -LiteralPath $startupLog) {
            Remove-Item -LiteralPath $startupLog -Force
        }
        $env:Path = "$env:SystemRoot\System32;$env:SystemRoot"
        Start-Process -FilePath $shortcut
        $env:Path = $savedPath
        if ($ExpectStorageFailure) {
            Invoke-Xtask @('verify-smoke-log', '--expect', 'storage-failure', '--log', $startupLog, '--database', $database, '--expected-sha256', $originalHash, '--timeout-ms', '20000')
            Write-Output 'Pamu recorded a numbered storage failure and preserved the original database.'
        } else {
            Invoke-Xtask @('verify-smoke-log', '--expect', 'ready', '--log', $startupLog, '--database', $database, '--timeout-ms', '20000')
            for ($attempt = 0; $attempt -lt 20; $attempt++) {
                $runningApp = Get-Process -Name 'pamu' -ErrorAction SilentlyContinue |
                    Where-Object { $_.Path -eq $application } | Select-Object -First 1
                if ($runningApp -and $runningApp.MainWindowHandle -ne 0) {
                    Write-Output 'Pamu opened its user database and confirmed UI readiness from the Start menu launch.'
                    return
                }
                Start-Sleep -Milliseconds 250
            }
            throw 'Pamu window handle was not created after logging readiness.'
        }
    } finally {
        $env:Path = $savedPath
        if (-not $runningApp) {
            $runningApp = Get-Process -Name 'pamu' -ErrorAction SilentlyContinue |
                Where-Object { $_.Path -eq $application } | Select-Object -First 1
        }
        if ($runningApp -and -not $runningApp.HasExited) {
            $runningApp.Kill()
            if (-not $runningApp.WaitForExit(12000)) {
                throw 'Pamu did not exit before the next fixture could be installed.'
            }
        }
        if ($ExpectStorageFailure) {
            Invoke-Xtask @('verify-smoke-log', '--expect', 'db-unchanged', '--database', $database, '--expected-sha256', $originalHash)
        }
    }
}

try {
    Invoke-SetupCommand $setup '/S'
    if ($RequireMissingWebView2) {
        $installedRuntime = Get-InstalledWebView2Version
        if (-not $installedRuntime) {
            throw 'Pamu setup completed without registering the WebView2 Runtime.'
        }
        Write-Output "Pamu setup installed WebView2 Runtime $installedRuntime."
    }
    Assert-InstalledPackage $defaultLocation
    Assert-StartMenuLaunch $defaultLocation
    Invoke-SetupCommand (Join-Path $defaultLocation 'uninstall.exe') '/S'
    Wait-UninstallComplete

    Invoke-SetupCommand $setup "/S /D=$customLocation"
    Assert-InstalledPackage $customLocation
    $beforeUpdate = (Get-FileHash -LiteralPath $database).Hash
    Invoke-SetupCommand $setup '/S /UPDATE'
    Assert-InstalledPackage $customLocation
    if ((Get-FileHash -LiteralPath $database).Hash -ne $beforeUpdate) {
        throw 'Reinstall modified the existing user database.'
    }
    Write-Output 'Custom location and user data were preserved by reinstall.'
    Assert-StartMenuLaunch $customLocation

    # Exercise the supported baseline and both original-file protection paths.
    foreach ($fixture in @('current', 'higher-version', 'corrupt')) {
        if ($FixturesDir) {
            foreach ($sidecar in @("$database-wal", "$database-shm")) {
                if (Test-Path -LiteralPath $sidecar) {
                    Remove-Item -LiteralPath $sidecar -Force
                }
            }
            Copy-Item -LiteralPath (Join-Path $FixturesDir "$fixture.sqlite3") -Destination $database -Force
            $fixtureSha = (Get-Content -LiteralPath (Join-Path $FixturesDir "$fixture.sqlite3.sha256") -Raw).Trim()
        } else {
            $shaFile = Join-Path $testRoot "$fixture.sqlite3.sha256"
            Invoke-Xtask @('seed-smoke-db', $database, $fixture, '--sha256-out', $shaFile)
            $fixtureSha = (Get-Content -LiteralPath $shaFile -Raw).Trim()
        }
        Assert-StartMenuLaunch $customLocation -ExpectStorageFailure:($fixture -ne 'current') -ExpectedSha256 $fixtureSha
    }

    # Seed a Managed Worktrees sentinel, a WebView2 cache sentinel, an Antigravity temp bucket, and an NTFS junction
    # inside `providers/` pointing to an external directory so `/DELETEAPPDATA` proves Pamu-owned
    # data and WebView cache are cleaned while protected Managed Worktrees and external junction targets survive.
    $worktreeGuardDir = Join-Path $worktreesRoot 'smoke-guard'
    $worktreeGuardFile = Join-Path $worktreeGuardDir 'keep.txt'
    $webviewCacheFile = Join-Path $webviewCache 'smoke-cache.txt'
    $antigravityTmpDir = Join-Path $data 'antigravity-tmp\smoke-bucket\run-1'
    $externalSkillsDir = Join-Path $testRoot 'external-skills'
    $externalSkillFile = Join-Path $externalSkillsDir 'keep-skill.md'
    $providerProfileDir = Join-Path $data 'providers\antigravity\smoke-profile'
    $providerSkillsJunction = Join-Path $providerProfileDir 'skills'
    New-Item -ItemType Directory -Path $worktreeGuardDir -Force | Out-Null
    New-Item -ItemType Directory -Path $webviewCache -Force | Out-Null
    New-Item -ItemType Directory -Path $antigravityTmpDir -Force | Out-Null
    New-Item -ItemType Directory -Path $externalSkillsDir -Force | Out-Null
    New-Item -ItemType Directory -Path $providerProfileDir -Force | Out-Null
    Set-Content -LiteralPath $worktreeGuardFile -Value 'preserve-managed-worktree' -Encoding UTF8
    Set-Content -LiteralPath $webviewCacheFile -Value 'clean-webview-cache' -Encoding UTF8
    Set-Content -LiteralPath (Join-Path $antigravityTmpDir 'temp.txt') -Value 'clean-me' -Encoding UTF8
    Set-Content -LiteralPath $externalSkillFile -Value 'preserve-external-skills' -Encoding UTF8
    New-Item -ItemType Junction -Path $providerSkillsJunction -Target $externalSkillsDir | Out-Null
    Invoke-SetupCommand (Join-Path $customLocation 'uninstall.exe') '/S /DELETEAPPDATA'
    Wait-UninstallComplete
    if (Test-Path -LiteralPath $database -PathType Leaf) {
        throw 'Windows uninstaller with /DELETEAPPDATA did not remove Pamu-owned agent.sqlite3.'
    }
    if (Test-Path -LiteralPath $webviewCache) {
        throw 'Windows uninstaller with /DELETEAPPDATA did not remove Pamu-owned WebView2 cache directory.'
    }
    if (Test-Path -LiteralPath (Join-Path $data 'antigravity-tmp')) {
        throw 'Windows uninstaller with /DELETEAPPDATA did not remove Pamu-owned antigravity-tmp.'
    }
    if (Test-Path -LiteralPath (Join-Path $data 'providers')) {
        throw 'Windows uninstaller with /DELETEAPPDATA did not remove Pamu-owned providers directory.'
    }
    if (-not (Test-Path -LiteralPath $externalSkillFile -PathType Leaf)) {
        throw 'Windows uninstaller with /DELETEAPPDATA traversed the providers NTFS junction and deleted external files.'
    }
    if (-not (Test-Path -LiteralPath $worktreeGuardFile -PathType Leaf)) {
        throw 'Windows uninstaller with /DELETEAPPDATA removed the protected Managed Worktrees directory.'
    }
    Write-Output 'Windows uninstaller (/DELETEAPPDATA) cleaned Pamu-owned data and WebView cache while preserving Managed Worktrees and external junction targets.'
} finally {
    try {
        if (Test-Path -LiteralPath $uninstallKey) {
            $location = Get-InstallLocation
            $uninstaller = Join-Path $location 'uninstall.exe'
            if ($location -in @($defaultLocation, $customLocation) -and (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
                Invoke-SetupCommand $uninstaller '/S'
                Wait-UninstallComplete
            }
        }
    } catch {
        Write-Warning "Cleanup uninstall failed: $_"
    }
    if ($smokeStarted -and -not (Get-Process -Name 'pamu' -ErrorAction SilentlyContinue)) {
        foreach ($dir in @($testRoot, $data, $worktreesRoot, $webviewCache, $pamuRoot)) {
            if (Test-Path -LiteralPath $dir) {
                Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }
}
