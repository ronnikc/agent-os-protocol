# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital
#
# Phase 47 (E47-07) — Pluggable Release-Only Windows Authenticode Signing & Verification.
#
# Supports WINDOWS_SIGNING_PROVIDER:
#   - none                    : Dry-run / PR / optional-unsigned mode (records honest unsigned report)
#   - publisher-cert-signtool : Standard public-trust Authenticode certificate via signtool.exe + RFC 3161 SHA-256 timestamping
#                               (PFX/cert-store/HSM/KMS configured strictly in the protected release environment)
#   - custom-signtool         : Custom KMS/HSM CLI invoked directly (NEVER via cmd.exe /c), via either
#                               WINDOWS_CUSTOM_SIGN_ARGV_JSON (JSON array of [exe, arg1, ..., '{file}', ...])
#                               or WINDOWS_CUSTOM_SIGN_COMMAND (tokenized without shell metacharacters).
#
# Zero secrets are required on PRs or dry runs. Whenever -RequireSigning is set (or
# AGENT_OS_REQUIRE_RELEASE_SIGNING=true / AGENT_OS_REQUIRE_WINDOWS_SIGNING=true on a real release),
# any missing provider, missing target glob match, failed signature, failed
# `signtool verify /pa /all /v /tw`, failed `Get-AuthenticodeSignature` status, missing RFC 3161
# timestamp, or unexpected publisher identity terminates immediately with exit code 1.

[CmdletBinding(PositionalBinding = $false)]
param(
  [Parameter(Mandatory = $false)]
  [ValidateSet('none', 'publisher-cert-signtool', 'custom-signtool')]
  [string]$Provider = $(if ($env:WINDOWS_SIGNING_PROVIDER) { $env:WINDOWS_SIGNING_PROVIDER } else { 'none' }),

  [Parameter(Mandatory = $false)]
  [string[]]$Targets = @(),

  [Parameter(Mandatory = $false)]
  [string[]]$VerifyOnlyTargets = @(),

  [Parameter(Mandatory = $false)]
  [string]$ReportPath = 'signing-verification-windows.json',

  [Parameter(Mandatory = $false)]
  [string]$TimestampUrl = $(if ($env:WINDOWS_TIMESTAMP_URL) { $env:WINDOWS_TIMESTAMP_URL } else { 'http://timestamp.digicert.com' }),

  [Parameter(Mandatory = $false)]
  [string]$ExpectedPublisher = $env:WINDOWS_EXPECTED_PUBLISHER,

  [Parameter(Mandatory = $false)]
  [string]$ExpectedThumbprint = $env:WINDOWS_EXPECTED_THUMBPRINT,

  [Parameter(Mandatory = $false)]
  [switch]$RequireSigning,

  [Parameter(Mandatory = $false)]
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-Sha256Hex([string]$Path) {
  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $hashBytes = $sha256.ComputeHash($stream)
    return ([System.BitConverter]::ToString($hashBytes)).Replace('-', '').ToLowerInvariant()
  } finally {
    $stream.Dispose()
    $sha256.Dispose()
  }
}

function Resolve-TargetList([string[]]$Patterns, [string]$Label) {
  $resolved = @()
  foreach ($p in $Patterns) {
    if ([string]::IsNullOrWhiteSpace($p)) { continue }
    $matched = @(Get-Item -Path $p -ErrorAction SilentlyContinue | Where-Object { -not $_.PSIsContainer })
    if ($matched.Count -eq 0) {
      throw "Required $Label target pattern matched zero files: $p"
    }
    foreach ($item in $matched) {
      $resolved += $item.FullName
    }
  }
  return @($resolved | Sort-Object -Unique)
}

function Find-SignTool {
  $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $kits = 'C:\Program Files (x86)\Windows Kits\10\bin'
  if (Test-Path $kits) {
    $found = Get-ChildItem -Path $kits -Recurse -Filter 'signtool.exe' -ErrorAction SilentlyContinue |
      Where-Object { $_.FullName -match '\\x64\\signtool\.exe$' } |
      Sort-Object FullName -Descending |
      Select-Object -First 1
    if ($found) { return $found.FullName }
  }
  return $null
}

function Test-PublisherMatch([string]$Subject, [string]$Expected) {
  if ([string]::IsNullOrWhiteSpace($Expected)) { return $true }
  if ([string]::IsNullOrWhiteSpace($Subject)) { return $false }
  $exp = $Expected.Trim()
  if ($Subject.Equals($exp, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  # Match exact X.500 DN RDN field value (CN=... or O=...) without loose arbitrary substring matching
  $parts = $Subject -split ',\s*(?=(?:[^"]*"[^"]*")*[^"]*$)'
  foreach ($part in $parts) {
    $trimmed = $part.Trim()
    if ($trimmed.Equals($exp, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    if ($trimmed -match '^(CN|O)=(.+)$') {
      $val = $Matches[2].Trim().Trim('"')
      if ($val.Equals($exp, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
  }
  return $false
}

function Parse-CustomSignArgv([string]$FilePath) {
  if ($FilePath -match '[\r\n\0]') {
    throw "Refusing target path containing control characters."
  }
  if (-not [string]::IsNullOrWhiteSpace($env:WINDOWS_CUSTOM_SIGN_ARGV_JSON)) {
    $raw = $env:WINDOWS_CUSTOM_SIGN_ARGV_JSON | ConvertFrom-Json
    $argv = @()
    $hasPlaceholder = $false
    foreach ($tok in @($raw)) {
      $s = [string]$tok
      if ($s -eq '{file}') {
        $argv += $FilePath
        $hasPlaceholder = $true
      } elseif ($s.Contains('{file}')) {
        $argv += $s.Replace('{file}', $FilePath)
        $hasPlaceholder = $true
      } else {
        $argv += $s
      }
    }
    if ($argv.Count -lt 2 -or -not $hasPlaceholder) {
      throw "WINDOWS_CUSTOM_SIGN_ARGV_JSON must be a JSON string array [executable, ..., '{file}', ...]."
    }
    return $argv
  }

  $tpl = $env:WINDOWS_CUSTOM_SIGN_COMMAND
  if ([string]::IsNullOrWhiteSpace($tpl)) {
    throw "provider 'custom-signtool' requires WINDOWS_CUSTOM_SIGN_ARGV_JSON or WINDOWS_CUSTOM_SIGN_COMMAND containing '{file}'."
  }
  if (-not $tpl.Contains('{file}')) {
    throw "WINDOWS_CUSTOM_SIGN_COMMAND must contain the '{file}' placeholder."
  }
  # Reject shell metacharacters outright (we NEVER invoke cmd.exe /c)
  if ($tpl -match '[&|;<>`$\r\n%]') {
    throw "WINDOWS_CUSTOM_SIGN_COMMAND contains disallowed shell metacharacters. Use WINDOWS_CUSTOM_SIGN_ARGV_JSON for complex arguments."
  }
  # Tokenize respecting double-quoted segments without shell evaluation
  $matches = [regex]::Matches($tpl, '"([^"]*)"|(\S+)')
  $tokens = @()
  foreach ($m in $matches) {
    $val = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
    if ($val -eq '{file}') {
      $tokens += $FilePath
    } elseif ($val.Contains('{file}')) {
      $tokens += $val.Replace('{file}', $FilePath)
    } else {
      $tokens += $val
    }
  }
  if ($tokens.Count -lt 2) {
    throw "WINDOWS_CUSTOM_SIGN_COMMAND must contain an executable and at least one argument."
  }
  return $tokens
}

$resolvedSignFiles = @()
if ($Targets -and $Targets.Count -gt 0) {
  $resolvedSignFiles = @(Resolve-TargetList -Patterns $Targets -Label 'sign')
}
$resolvedVerifyOnlyFiles = @()
if ($VerifyOnlyTargets -and $VerifyOnlyTargets.Count -gt 0) {
  $resolvedVerifyOnlyFiles = @(Resolve-TargetList -Patterns $VerifyOnlyTargets -Label 'verify-only')
}
if (($resolvedSignFiles.Count + $resolvedVerifyOnlyFiles.Count) -eq 0) {
  throw "No target files specified via -Targets or -VerifyOnlyTargets."
}

$mustSign = (
  $RequireSigning.IsPresent -or
  $env:AGENT_OS_REQUIRE_WINDOWS_SIGNING -eq 'true' -or
  $env:AGENT_OS_REQUIRE_RELEASE_SIGNING -eq 'true'
) -and (-not $DryRun.IsPresent)

# Resolve relative $ReportPath against PowerShell $PWD (not .NET process CWD)
$resolvedReportPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ReportPath)
$reportDir = Split-Path -Parent $resolvedReportPath
if ($reportDir -and -not (Test-Path $reportDir)) {
  New-Item -ItemType Directory -Path $reportDir -Force | Out-Null
}

# Handle unsigned / dry-run / provider=none mode honestly (NEVER claim signed!)
if ($Provider -eq 'none' -or $DryRun.IsPresent) {
  $entries = @()
  $allInspected = @($resolvedSignFiles + $resolvedVerifyOnlyFiles | Sort-Object -Unique)
  foreach ($f in $allInspected) {
    $sha = Get-Sha256Hex $f
    $sig = $null
    if (Get-Command Get-AuthenticodeSignature -ErrorAction SilentlyContinue) {
      $sig = Get-AuthenticodeSignature -FilePath $f -ErrorAction SilentlyContinue
    }
    $entries += [ordered]@{
      file = (Split-Path -Leaf $f)
      action = $(if ($resolvedVerifyOnlyFiles -contains $f) { 'verify-only' } else { 'sign-skipped' })
      preSha256 = $sha
      postSha256 = $sha
      authenticodeStatus = $(if ($sig) { [string]$sig.Status } else { 'NotSigned' })
      signtoolVerifyExitCode = $null
      timestampVerified = $false
      verified = $false
    }
  }
  $report = [ordered]@{
    schemaVersion = 'phase47.windows_signing_report.v1'
    platform = 'windows-x64'
    provider = $Provider
    mode = 'unsigned'
    dryRun = [bool]$DryRun.IsPresent
    verified = $false
    expectedPublisher = $(if ($ExpectedPublisher) { $ExpectedPublisher } else { $null })
    timestampUrl = $TimestampUrl
    generatedAt = (Get-Date).ToUniversalTime().ToString('o')
    files = $entries
  }
  [System.IO.File]::WriteAllText($resolvedReportPath, ($report | ConvertTo-Json -Depth 6), [System.Text.UTF8Encoding]::new($false))

  if ($mustSign) {
    Write-Error "AGENT_OS_REQUIRE_RELEASE_SIGNING/WINDOWS_SIGNING is enabled, but WINDOWS_SIGNING_PROVIDER='$Provider' cannot produce verified Authenticode signatures."
    exit 1
  }
  Write-Host "Windows signing skipped honestly (provider=$Provider, dryRun=$($DryRun.IsPresent)); report written to $resolvedReportPath"
  exit 0
}

if ([string]::IsNullOrWhiteSpace($ExpectedPublisher) -and [string]::IsNullOrWhiteSpace($ExpectedThumbprint)) {
  throw 'Set WINDOWS_EXPECTED_PUBLISHER or WINDOWS_EXPECTED_THUMBPRINT to verify the signing identity.'
}

$signTool = Find-SignTool
if (-not $signTool) {
  throw "signtool.exe is required for provider '$Provider' and cryptographic post-signing verification, but was not found on PATH or Windows 10 SDK."
}

$tempPfxPath = $null
try {
  if ($resolvedSignFiles.Count -gt 0) {
    if ($Provider -eq 'publisher-cert-signtool') {
      if ($env:WINDOWS_CERT_PFX_BASE64) {
        $tempPfxPath = Join-Path ([System.IO.Path]::GetTempPath()) ("aos-sign-" + [System.Guid]::NewGuid().ToString('N') + ".pfx")
        [System.IO.File]::WriteAllBytes($tempPfxPath, [System.Convert]::FromBase64String($env:WINDOWS_CERT_PFX_BASE64))
      } elseif (-not $env:WINDOWS_CERT_SHA1 -and -not $env:WINDOWS_CERT_SUBJECT) {
        throw "provider 'publisher-cert-signtool' requires WINDOWS_CERT_PFX_BASE64 (+ WINDOWS_CERT_PASSWORD) or WINDOWS_CERT_SHA1 / WINDOWS_CERT_SUBJECT."
      }
    } elseif ($Provider -eq 'custom-signtool') {
      # Validate custom command syntax up front before signing any file
      [void](Parse-CustomSignArgv -FilePath $resolvedSignFiles[0])
    }
  }

  $results = @()
  $allVerified = $true

  function Invoke-VerifyFile([string]$FilePath, [string]$PreSha, [string]$Action) {
    $postSha = Get-Sha256Hex $FilePath

    # Mandatory cryptographic post-signing verification gate:
    # 1. signtool verify /pa /all /v /tw (Default Authenticode policy + all signatures + RFC 3161 timestamp warning=error)
    & $signTool verify /pa /all /v /tw $FilePath | Out-Host
    $verifyExit = $LASTEXITCODE

    # 2. PowerShell Get-AuthenticodeSignature Status == Valid + timestamp + publisher identity match
    $sig = Get-AuthenticodeSignature -FilePath $FilePath
    $statusStr = [string]$sig.Status
    $subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { '' }
    $thumbprint = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Thumbprint } else { '' }
    $hasTimestamp = ($null -ne $sig.TimeStamperCertificate)

    $publisherOk = Test-PublisherMatch -Subject $subject -Expected $ExpectedPublisher
    if ($ExpectedThumbprint -and ($thumbprint.ToUpperInvariant() -ne $ExpectedThumbprint.Trim().ToUpperInvariant())) {
      $publisherOk = $false
    }

    $fileOk = ($verifyExit -eq 0) -and ($statusStr -eq 'Valid') -and $hasTimestamp -and $publisherOk
    return [ordered]@{
      file = (Split-Path -Leaf $FilePath)
      action = $Action
      preSha256 = $PreSha
      postSha256 = $postSha
      authenticodeStatus = $statusStr
      signerSubject = $subject
      signerThumbprint = $thumbprint
      signtoolVerifyExitCode = $verifyExit
      timestampVerified = $hasTimestamp
      publisherMatched = $publisherOk
      verified = $fileOk
    }
  }

  foreach ($filePath in $resolvedSignFiles) {
    $preSha = Get-Sha256Hex $filePath
    Write-Host "Signing $(Split-Path -Leaf $filePath) using provider=$Provider ..."

    if ($Provider -eq 'publisher-cert-signtool') {
      $signArgs = @('sign', '/fd', 'SHA256', '/td', 'SHA256', '/tr', $TimestampUrl)
      if ($tempPfxPath) {
        $signArgs += @('/f', $tempPfxPath)
        if ($env:WINDOWS_CERT_PASSWORD) { $signArgs += @('/p', $env:WINDOWS_CERT_PASSWORD) }
      } elseif ($env:WINDOWS_CERT_SHA1) {
        $signArgs += @('/sha1', $env:WINDOWS_CERT_SHA1)
        if ($env:WINDOWS_CERT_CSP) { $signArgs += @('/csp', $env:WINDOWS_CERT_CSP) }
      } elseif ($env:WINDOWS_CERT_SUBJECT) {
        $signArgs += @('/n', $env:WINDOWS_CERT_SUBJECT)
      }
      $signArgs += $filePath
      & $signTool @signArgs
      if ($LASTEXITCODE -ne 0) {
        throw "signtool sign failed for $filePath with exit code $LASTEXITCODE"
      }
    } elseif ($Provider -eq 'custom-signtool') {
      $argv = Parse-CustomSignArgv -FilePath $filePath
      $exe = $argv[0]
      $exeArgs = @()
      if ($argv.Count -gt 1) { $exeArgs = @($argv[1..($argv.Count - 1)]) }
      $prevTargetEnv = $env:AGENT_OS_SIGN_FILE
      try {
        $env:AGENT_OS_SIGN_FILE = $filePath
        & $exe @exeArgs
        if ($LASTEXITCODE -ne 0) {
          throw "custom-signtool command failed for $filePath with exit code $LASTEXITCODE"
        }
      } finally {
        if ($null -eq $prevTargetEnv) { Remove-Item Env:AGENT_OS_SIGN_FILE -ErrorAction SilentlyContinue }
        else { $env:AGENT_OS_SIGN_FILE = $prevTargetEnv }
      }
    }

    $entry = Invoke-VerifyFile -FilePath $filePath -PreSha $preSha -Action 'signed-and-verified'
    if (-not $entry.verified) { $allVerified = $false }
    $results += $entry
  }

  foreach ($verifyFile in $resolvedVerifyOnlyFiles) {
    if ($resolvedSignFiles -contains $verifyFile) { continue }
    Write-Host "Verifying pre-signed binary $(Split-Path -Leaf $verifyFile) (no re-sign) ..."
    $preSha = Get-Sha256Hex $verifyFile
    $entry = Invoke-VerifyFile -FilePath $verifyFile -PreSha $preSha -Action 'verified-only'
    if (-not $entry.verified) { $allVerified = $false }
    $results += $entry
  }

  $report = [ordered]@{
    schemaVersion = 'phase47.windows_signing_report.v1'
    platform = 'windows-x64'
    provider = $Provider
    mode = $(if ($allVerified) { 'authenticode-verified' } else { 'verification-failed' })
    dryRun = $false
    verified = $allVerified
    expectedPublisher = $(if ($ExpectedPublisher) { $ExpectedPublisher } else { $null })
    timestampUrl = $TimestampUrl
    generatedAt = (Get-Date).ToUniversalTime().ToString('o')
    files = $results
  }
  [System.IO.File]::WriteAllText($resolvedReportPath, ($report | ConvertTo-Json -Depth 6), [System.Text.UTF8Encoding]::new($false))

  if (-not $allVerified) {
    Write-Error "Windows Authenticode post-signing verification failed. See $resolvedReportPath for exact diagnostics."
    exit 1
  }
  Write-Host "Verified Windows Authenticode signatures and RFC 3161 timestamps for $($results.Count) file(s)."
} finally {
  if ($tempPfxPath -and (Test-Path $tempPfxPath)) {
    Remove-Item -Path $tempPfxPath -Force -ErrorAction SilentlyContinue
  }
}
