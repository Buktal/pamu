<#
  Installs a Windows package under a disposable user profile and exercises
  default installation, a custom path, the shell shortcut, and a reinstall.
  The "stage" token matched in the startup log mirrors core/runtime/src/diagnostics.rs.
#>
param(
    [Parameter(Mandatory)]
    [string]$SetupPath,
    [switch]$RequireMissingWebView2
)

$ErrorActionPreference = 'Stop'
$setup = (Resolve-Path -LiteralPath $SetupPath).Path
$config = Get-Content -LiteralPath 'apps/desktop/src-tauri/tauri.conf.json' -Raw | ConvertFrom-Json
$defaultLocation = Join-Path $env:LOCALAPPDATA $config.productName
$data = Join-Path $env:APPDATA $config.identifier
$database = Join-Path $data 'agent.sqlite3'
$startupLog = Join-Path $env:LOCALAPPDATA "$($config.identifier)/logs/pamu.log"
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$($config.productName)"
$publisher = $config.identifier.Split('.')[-2]
$locationKey = "HKCU:\Software\$publisher\$($config.productName)"
$bridgeSource = 'core/adapters/claude/bridge/dist/claude-bridge.mjs'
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
    (Test-Path -LiteralPath $data) -or (Get-Process -Name 'pamu' -ErrorAction SilentlyContinue)) {
    throw 'Use an account with no existing Pamu installation or user data.'
}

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

# Opens Pamu from its Start menu shortcut and verifies first-run storage and UI readiness.
function Assert-StartMenuLaunch([string]$Location) {
    $shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) "$($config.productName).lnk"
    $application = Join-Path $Location 'pamu.exe'
    $savedPath = $env:Path
    $runningApp = $null
    try {
        $env:Path = "$env:SystemRoot\System32;$env:SystemRoot"
        Start-Process -FilePath $shortcut
        for ($attempt = 0; $attempt -lt 40; $attempt++) {
            $runningApp = Get-Process -Name 'pamu' -ErrorAction SilentlyContinue |
                Where-Object { $_.Path -eq $application } | Select-Object -First 1
            if ($runningApp -and $runningApp.MainWindowHandle -ne 0 -and
                (Test-Path -LiteralPath $database -PathType Leaf) -and
                (Test-Path -LiteralPath $startupLog -PathType Leaf) -and
                (Select-String -LiteralPath $startupLog -SimpleMatch '"stage":"ready"' -Quiet)) {
                Write-Output 'Pamu opened its user database and confirmed UI readiness from the Start menu launch.'
                return
            }
            Start-Sleep -Milliseconds 500
        }
        throw 'Pamu did not open its user database and confirm UI readiness within 20 seconds.'
    } finally {
        $env:Path = $savedPath
        if ($runningApp -and -not $runningApp.HasExited) {
            $runningApp.Kill()
            [void]$runningApp.WaitForExit(12000)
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

    # Verify packaged startup migrates a legacy v1 SQLite database and creates an automatic pre-migration backup.
    $backupsDir = Join-Path $data 'backups'
    if (Test-Path -LiteralPath $backupsDir) {
        Remove-Item -LiteralPath $backupsDir -Recurse -Force
    }
    if (Test-Path -LiteralPath $startupLog) {
        Remove-Item -LiteralPath $startupLog -Force
    }
    & node 'scripts/release/seed-legacy-smoke-db.mjs' $database
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to seed legacy v1 smoke database (exit $LASTEXITCODE)."
    }
    Assert-StartMenuLaunch $customLocation
    $preMigrationBackups = @(Get-ChildItem -LiteralPath $backupsDir -Filter 'pre-migration-v1-to-v*.sqlite3' -File -ErrorAction SilentlyContinue)
    if ($preMigrationBackups.Count -lt 1) {
        throw 'Legacy v1 startup did not create an automatic pre-migration backup.'
    }
    Write-Output "Legacy v1 database migrated cleanly with pre-migration backup ($($preMigrationBackups[0].Name))."

    # Seed a Managed Worktrees sentinel and run `/S /R` uninstall (delete app data) to prove
    # Pamu-owned data is cleaned while protected Managed Worktrees survive.
    $worktreeGuardDir = Join-Path $data 'worktrees\smoke-guard'
    $worktreeGuardFile = Join-Path $worktreeGuardDir 'keep.txt'
    New-Item -ItemType Directory -Path $worktreeGuardDir -Force | Out-Null
    Set-Content -LiteralPath $worktreeGuardFile -Value 'preserve-managed-worktree' -Encoding UTF8
    Invoke-SetupCommand (Join-Path $customLocation 'uninstall.exe') '/S /R'
    Wait-UninstallComplete
    if (Test-Path -LiteralPath $database -PathType Leaf) {
        throw 'Windows uninstaller with /R did not remove Pamu-owned agent.sqlite3.'
    }
    if (-not (Test-Path -LiteralPath $worktreeGuardFile -PathType Leaf)) {
        throw 'Windows uninstaller with /R removed the protected Managed Worktrees directory.'
    }
    Write-Output 'Windows uninstaller (/R) cleaned Pamu-owned data while preserving Managed Worktrees.'
} finally {
    if (Test-Path -LiteralPath $uninstallKey) {
        $location = Get-InstallLocation
        if ($location -in @($defaultLocation, $customLocation)) {
            Invoke-SetupCommand (Join-Path $location 'uninstall.exe') '/S'
            Wait-UninstallComplete
        }
    }
}
