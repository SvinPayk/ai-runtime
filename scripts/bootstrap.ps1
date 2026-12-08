#requires -Version 5.1
<#
.SYNOPSIS
  Build, seed and smoke-test the OpenCode tenant demo on a clean machine.

.DESCRIPTION
  This is the repeatable entry point for a fresh checkout:
    1. validate .env
    2. build the pinned image
    3. start the IPAM tenant and NetBox MCP
    4. sync prompts and skills from containers/*/langfuse into Langfuse
    5. seed the NetBox demo data (idempotent)
    6. start the Routing tenant and run both smoke tests
    7. optionally start the A2A orchestration demo

  External dependencies are intentional: an OpenAI-compatible LLM gateway,
  a Langfuse Cloud project (or three projects), and a NetBox instance with an
  API token. The repository owns everything else.

.EXAMPLE
  powershell -File scripts/bootstrap.ps1 -Check

.EXAMPLE
  powershell -File scripts/bootstrap.ps1 -SkipNetBox

.EXAMPLE
  powershell -File scripts/bootstrap.ps1 -WithOrchestration -RunDemo
#>
[CmdletBinding()]
param(
    [string]$EnvFile,
    [switch]$Check,
    [switch]$SkipBuild,
    [switch]$SkipNetBox,
    [switch]$WithOrchestration,
    [switch]$RunDemo
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if (-not $EnvFile) { $EnvFile = Join-Path $repo '.env' }
$EnvFile = [IO.Path]::GetFullPath($EnvFile)

function Get-EnvValue {
    param([string]$Name)
    if (-not (Test-Path $EnvFile)) { return $null }
    $pattern = '^\s*' + [regex]::Escape($Name) + '=(.*)$'
    $line = Get-Content -Path $EnvFile | Where-Object { $_ -match $pattern } | Select-Object -Last 1
    if (-not $line) { return $null }
    return ([regex]::Match($line, $pattern)).Groups[1].Value.Trim()
}

function Test-Value {
    param([string]$Name)
    $value = Get-EnvValue $Name
    return $value -and $value -ne 'change-me'
}

function Require-Value {
    param([string]$Name, [System.Collections.Generic.List[string]]$Missing)
    if (-not (Test-Value $Name)) { $Missing.Add($Name) | Out-Null }
}

function Invoke-Docker {
    param([string[]]$Arguments)
    # Docker Compose writes progress to stderr. With $ErrorActionPreference=Stop,
    # Windows PowerShell 5.1 turns the first stderr line into a terminating
    # error. Relax it only around the native call and keep the real exit code.
    $previous = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        & docker @Arguments 2>&1 | ForEach-Object { Write-Host $_ }
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
    if ($code -ne 0) {
        throw "docker $($Arguments -join ' ') failed with exit code $code"
    }
}

function Invoke-NodeSeed {
    $node = Get-Command node -ErrorAction SilentlyContinue
    Push-Location $repo
    try {
        if ($node) {
            & node scripts/seed-langfuse-content.mjs
        } else {
            $mount = $repo -replace '\\', '/'
            Invoke-Docker @(
                'run', '--rm',
                '-v', "${mount}:/work",
                '-w', '/work',
                '--env-file', $EnvFile,
                'node:24-alpine',
                'node', 'scripts/seed-langfuse-content.mjs'
            )
        }
        if ($LASTEXITCODE -ne 0) { throw "Langfuse content seed failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
}

function Invoke-NetBoxSeed {
    $pwsh = Get-Command pwsh -ErrorAction SilentlyContinue
    $powershell = Get-Command powershell -ErrorAction SilentlyContinue
    Push-Location $repo
    try {
        if ($pwsh) {
            & $pwsh.Source -NoProfile -File containers/ipam/scripts/seed-netbox-demo.ps1
        } elseif ($powershell) {
            & $powershell.Source -NoProfile -File containers/ipam/scripts/seed-netbox-demo.ps1
        } else {
            $mount = $repo -replace '\\', '/'
            Invoke-Docker @(
                'run', '--rm',
                '-v', "${mount}:/work",
                '-w', '/work',
                '--env-file', $EnvFile,
                'mcr.microsoft.com/powershell:lts-alpine',
                'pwsh', '-NoProfile', '-File', 'containers/ipam/scripts/seed-netbox-demo.ps1'
            )
        }
    } finally {
        Pop-Location
    }
}

if (-not (Test-Path $EnvFile)) {
    Copy-Item (Join-Path $repo '.env.example') $EnvFile
    throw "Created $EnvFile from .env.example. Fill in the secrets, then rerun this script."
}

$missing = New-Object System.Collections.Generic.List[string]
Require-Value 'OPENCODE_SERVER_PASSWORD' $missing
Require-Value 'LLM_API_KEY' $missing
Require-Value 'NETBOX_URL' $missing
Require-Value 'NETBOX_TOKEN' $missing
Require-Value 'NETBOX_MCP_AUTH_TOKEN' $missing

$sharedLangfuse = (Test-Value 'LANGFUSE_PUBLIC_KEY') -and (Test-Value 'LANGFUSE_SECRET_KEY')
$ipamLangfuse = (Test-Value 'LANGFUSE_IPAM_PUBLIC_KEY') -and (Test-Value 'LANGFUSE_IPAM_SECRET_KEY')
if (-not ($sharedLangfuse -or $ipamLangfuse)) { $missing.Add('LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY') | Out-Null }
if ($WithOrchestration) {
    Require-Value 'LANGFUSE_ORCHESTRATOR_PUBLIC_KEY' $missing
    Require-Value 'LANGFUSE_ORCHESTRATOR_SECRET_KEY' $missing
}

if ($missing.Count -gt 0) {
    throw "Fill these values in ${EnvFile}:`n  - " + (($missing | Select-Object -Unique) -join "`n  - ")
}

Write-Host "Configuration: OK ($EnvFile)"
if ($Check) { return }

if (-not $SkipBuild) {
    Write-Host "`nBuilding the runtime image"
    Push-Location $repo
    try { Invoke-Docker @('compose', '--env-file', $EnvFile, '-f', 'containers/ipam/compose.yml', 'build') } finally { Pop-Location }
}

Write-Host "`nStarting the IPAM tenant"
Push-Location $repo
try {
    Invoke-Docker @('compose', '--env-file', $EnvFile, '-f', 'containers/ipam/compose.yml', 'up', '-d', '--wait')
} finally { Pop-Location }

Write-Host "`nSeeding Langfuse prompts and skills"
Invoke-NodeSeed

if (-not $SkipNetBox) {
    Write-Host "`nSeeding NetBox demo data"
    try {
        Invoke-NetBoxSeed
    } catch {
        Write-Warning "NetBox seed failed: $($_.Exception.Message)"
        Write-Warning "The runtime is up, but NetBox queries may be empty. Fix the token and rerun with -SkipBuild."
    }
} else {
    Write-Host "`nSkipping NetBox seed (-SkipNetBox)"
}

Write-Host "`nSmoke-testing the IPAM tenant"
Push-Location $repo
try {
    Invoke-Docker @('compose', '--env-file', $EnvFile, '-f', 'containers/ipam/compose.yml', 'exec', '-T', 'opencode', 'opencode-runtime-smoke')

    Write-Host "`nStarting the Routing tenant"
    Invoke-Docker @('compose', '--env-file', $EnvFile, '-f', 'containers/routing/compose.yml', 'up', '-d', '--wait')
    Invoke-Docker @('compose', '--env-file', $EnvFile, '-f', 'containers/routing/compose.yml', 'exec', '-T', 'opencode', 'opencode-runtime-smoke', 'internet-routing')

    if ($WithOrchestration) {
        Write-Host "`nStarting the A2A orchestration demo"
        $a2a = @(
            'compose', '--env-file', $EnvFile,
            '-f', 'containers/orchestrator/compose.yml',
            '-f', 'containers/orchestrator/compose.a2a.yml'
        )
        Invoke-Docker ($a2a + @('build', 'a2a-orchestrator'))
        Invoke-Docker ($a2a + @('up', '-d', '--wait'))

        if ($RunDemo) {
            $node = Get-Command node -ErrorAction SilentlyContinue
            if (-not $node) { throw "Node.js is required for -RunDemo. Install Node 20+ and rerun." }
            & node containers/orchestrator/demo.mjs --report containers/orchestrator/demo-run.html
            if ($LASTEXITCODE -ne 0) { throw "A2A demo failed with exit code $LASTEXITCODE" }
        }
    }
} finally { Pop-Location }

$ipamPort = Get-EnvValue 'OPENCODE_HOST_PORT'
if (-not $ipamPort) { $ipamPort = '14096' }
$routingPort = Get-EnvValue 'OPENCODE_ROUTING_HOST_PORT'
if (-not $routingPort) { $routingPort = '14097' }

Write-Host "`nReady:"
Write-Host "  IPAM      http://127.0.0.1:$ipamPort"
Write-Host "  Routing   http://127.0.0.1:$routingPort"
if ($WithOrchestration) {
    Write-Host "  A2A       http://127.0.0.1:14110  (gateway http://127.0.0.1:14130)"
}
Write-Host "  Password  OPENCODE_SERVER_PASSWORD from .env (user: opencode)"
