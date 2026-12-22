<#
  Builds, optionally signs (PFX, thumbprint, or Azure Trusted Signing), verifies Authenticode,
  and stages Windows NSIS release artifacts using prebuilt frontend and bridge assets.
#>
param(
    [Parameter(Mandatory)]
    [string]$Target
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath 'apps/desktop/dist/index.html' -PathType Leaf)) {
    throw 'Missing prebuilt frontend asset: apps/desktop/dist/index.html'
}
if (-not (Test-Path -LiteralPath 'apps/desktop/.stage/providers/claude-bridge.mjs' -PathType Leaf)) {
    throw 'Missing prebuilt Claude bridge asset: apps/desktop/.stage/providers/claude-bridge.mjs'
}

# Imports a PFX certificate into the ephemeral current-user store using the CI-masked password env var.
function Import-ReleaseSigningCertificate {
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute(
        'PSAvoidUsingConvertToSecureStringWithPlainText',
        '',
        Justification = 'Imports a CI-masked PFX signing password from environment into an ephemeral runner certificate store.'
    )]
    param(
        [Parameter(Mandatory)]
        [string]$PfxFilePath
    )

    $securePassword = ConvertTo-SecureString -String $env:WINDOWS_CERTIFICATE_PASSWORD -AsPlainText -Force
    return Import-PfxCertificate -FilePath $PfxFilePath -CertStoreLocation 'Cert:\CurrentUser\My' -Password $securePassword
}

$signEnabled = (([string]$env:PAMU_ENABLE_WINDOWS_SIGN).Trim()) -eq '1'
$pfxPath = $null
$importedThumbprint = $null
$signConfigPath = $null
$signingCliPath = $null

try {
    $tauriArgs = @('build', '--config', 'src-tauri/tauri.prebuilt.conf.json', '--target', $Target)

    if ($signEnabled) {
        $windowsConfig = @{
            digestAlgorithm = 'sha256'
            timestampUrl    = 'http://timestamp.digicert.com'
        }

        if ($env:WINDOWS_CERTIFICATE -and $env:WINDOWS_CERTIFICATE_PASSWORD) {
            $pfxPath = Join-Path $env:RUNNER_TEMP 'pamu-codesign.pfx'
            [IO.File]::WriteAllBytes($pfxPath, [Convert]::FromBase64String($env:WINDOWS_CERTIFICATE))
            $cert = Import-ReleaseSigningCertificate -PfxFilePath $pfxPath
            $importedThumbprint = $cert.Thumbprint
            $windowsConfig.certificateThumbprint = $cert.Thumbprint
        } elseif ($env:WINDOWS_CERT_THUMBPRINT) {
            $windowsConfig.certificateThumbprint = $env:WINDOWS_CERT_THUMBPRINT.Trim()
        } else {
            $signingCliVersion = '0.12.0'
            $signingCliSha256 = 'dd6fa95a0367cbd32ea520037c3df72d1ed8f523a5b07883b0c2a4034e918a53'
            $signingCliPath = Join-Path $env:RUNNER_TEMP 'artifact-signing-cli.exe'
            $signingCliUrl = "https://github.com/Levminer/artifact-signing-cli/releases/download/${signingCliVersion}/artifact-signing-cli.exe"
            Invoke-WebRequest -Uri $signingCliUrl -OutFile $signingCliPath -UseBasicParsing
            $actualSha256 = (Get-FileHash -LiteralPath $signingCliPath -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($actualSha256 -ne $signingCliSha256) {
                throw "artifact-signing-cli SHA-256 mismatch: expected $signingCliSha256, got $actualSha256"
            }
            $windowsConfig.signCommand = "`"$signingCliPath`" -e `"$($env:AZURE_TRUSTED_SIGNING_ENDPOINT)`" -a `"$($env:AZURE_TRUSTED_SIGNING_ACCOUNT_NAME)`" -c `"$($env:AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME)`" %1"
        }

        $signConfigPath = Join-Path $env:RUNNER_TEMP 'tauri-windows-sign.json'
        $signConfigJson = @{ bundle = @{ windows = $windowsConfig } } | ConvertTo-Json -Depth 5
        [IO.File]::WriteAllText($signConfigPath, "$signConfigJson`n", [Text.UTF8Encoding]::new($false))
        $tauriArgs += @('--config', $signConfigPath)
    }

    $tauriArgs += @('--', '--locked')
    Push-Location apps/desktop
    try {
        & cargo tauri @tauriArgs
        if ($LASTEXITCODE -ne 0) {
            throw "tauri build failed with exit code $LASTEXITCODE"
        }
    } finally {
        Pop-Location
    }

    $nsisDir = "target/$Target/release/bundle/nsis"
    $setups = @(Get-ChildItem -LiteralPath $nsisDir -Filter '*-setup.exe' -File)
    if ($setups.Count -ne 1) {
        throw "Expected 1 Windows NSIS setup installer in $nsisDir, found $($setups.Count)"
    }
    $setupFile = $setups[0]
    $sigFile = "$($setupFile.FullName).sig"
    if (-not (Test-Path -LiteralPath $sigFile -PathType Leaf)) {
        throw "Missing Ed25519 signature file: $sigFile"
    }

    if ($signEnabled) {
        $expectedPublisherCn = ([string]$env:PAMU_WINDOWS_PUBLISHER_CN).Trim()
        foreach ($binaryPath in @("target/$Target/release/pamu.exe", $setupFile.FullName)) {
            $signature = Get-AuthenticodeSignature -LiteralPath $binaryPath
            if ($signature.Status -ne 'Valid') {
                throw "Authenticode verification failed for ${binaryPath}: $($signature.Status) ($($signature.StatusMessage))"
            }
            if (-not $signature.TimeStamperCertificate) {
                throw "Authenticode verification failed for ${binaryPath}: missing RFC3161 TimeStamperCertificate"
            }
            if ($expectedPublisherCn) {
                $subject = $signature.SignerCertificate.Subject
                if (-not $subject -or $subject -notmatch "(?:^|,\s*)CN=`"?$([regex]::Escape($expectedPublisherCn))`"?(?:,|$)") {
                    throw "Authenticode publisher mismatch for ${binaryPath}: expected CN=${expectedPublisherCn}, got '${subject}'"
                }
            }
        }
    }

    $stageDir = 'release-bundle/windows-x86_64'
    New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
    Copy-Item -LiteralPath $setupFile.FullName -Destination (Join-Path $stageDir $setupFile.Name)
    Copy-Item -LiteralPath $sigFile -Destination (Join-Path $stageDir "$($setupFile.Name).sig")
    $hash = (Get-FileHash -LiteralPath (Join-Path $stageDir $setupFile.Name) -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText((Join-Path $stageDir 'SHA256SUMS'), "$hash  $($setupFile.Name)`n", [Text.UTF8Encoding]::new($false))
} finally {
    if ($importedThumbprint) {
        Remove-Item -LiteralPath "Cert:\CurrentUser\My\$importedThumbprint" -Force -ErrorAction SilentlyContinue
    }
    if ($pfxPath -and (Test-Path -LiteralPath $pfxPath)) {
        Remove-Item -LiteralPath $pfxPath -Force
    }
    if ($signConfigPath -and (Test-Path -LiteralPath $signConfigPath)) {
        Remove-Item -LiteralPath $signConfigPath -Force
    }
    if ($signingCliPath -and (Test-Path -LiteralPath $signingCliPath)) {
        Remove-Item -LiteralPath $signingCliPath -Force
    }
}
