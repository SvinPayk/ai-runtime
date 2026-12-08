#requires -Version 5.1
<#
.SYNOPSIS
  Create the `netbox-capacity-exact` code evaluator in Langfuse if it is
  missing.

.DESCRIPTION
  Reads the evaluator source from containers/ipam/langfuse/netbox-capacity-evaluator.ts
  and creates a TypeScript code evaluator with the project API key. Existing
  evaluators with the same name are left untouched.
#>
[CmdletBinding()]
param(
    [string]$EnvFile,
    [string]$SourceFile,
    [switch]$Update
)

$ErrorActionPreference = 'Stop'

if (-not $EnvFile) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    $EnvFile = Join-Path $scriptDir '..\..\..\.env'
}
if (-not $SourceFile) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    $SourceFile = Join-Path $scriptDir 'netbox-capacity-evaluator.ts'
}
$EnvFile = (Resolve-Path -Path $EnvFile).Path
$SourceFile = (Resolve-Path -Path $SourceFile).Path

function Get-EnvValue {
    param([string]$Name)
    $pattern = '^\s*' + [regex]::Escape($Name) + '=(.*)$'
    $line = Get-Content -Path $EnvFile | Where-Object { $_ -match $pattern } | Select-Object -Last 1
    if (-not $line) { throw "Missing $Name in $EnvFile" }
    return ([regex]::Match($line, $pattern)).Groups[1].Value.Trim()
}

$publicKey = Get-EnvValue 'LANGFUSE_PUBLIC_KEY'
$secretKey = Get-EnvValue 'LANGFUSE_SECRET_KEY'
$base = 'https://cloud.langfuse.com'
try {
    $configuredBase = Get-EnvValue 'LANGFUSE_BASE_URL'
    if ($configuredBase) { $base = $configuredBase.TrimEnd('/') }
} catch { }
$auth = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${publicKey}:${secretKey}"))
$headers = @{
    Authorization = "Basic $auth"
    Accept        = 'application/json'
}

function Invoke-Langfuse {
    param(
        [string]$Method = 'GET',
        [string]$Path,
        [object]$Body
    )
    $request = @{
        Method     = $Method
        Uri        = "$base$Path"
        Headers    = $headers
        TimeoutSec = 90
    }
    if ($PSBoundParameters.ContainsKey('Body') -and $null -ne $Body) {
        $json = $Body | ConvertTo-Json -Depth 20 -Compress
        $request.Body = [Text.Encoding]::UTF8.GetBytes($json)
        $request.ContentType = 'application/json; charset=utf-8'
    }
    try {
        return Invoke-RestMethod @request
    } catch {
        $detail = ''
        try {
            $stream = $_.Exception.Response.GetResponseStream()
            $reader = New-Object System.IO.StreamReader($stream)
            $detail = $reader.ReadToEnd()
        } catch { }
        throw "Langfuse $Method $Path failed: $($_.Exception.Message) $detail"
    }
}

$name = 'netbox-capacity-exact'
$existing = Invoke-Langfuse -Path '/api/public/v2/evaluators?limit=100'
$match = @($existing.data) | Where-Object { $_.name -eq $name } | Select-Object -First 1
$source = [IO.File]::ReadAllText($SourceFile, [Text.Encoding]::UTF8)

if ($match -and -not $Update) {
    Write-Host "Evaluator already exists: $($match.id) (use -Update to publish a new version)"
    return
}

$body = @{
    type               = 'code'
    name               = $name
    description        = 'Детерминированные проверки точных префиксов/ID и read-only для skill netbox-capacity.'
    sourceCode         = $source
    sourceCodeLanguage = 'TYPESCRIPT'
}

if ($match) {
    $updated = Invoke-Langfuse -Method Patch -Path "/api/public/v2/evaluators/$($match.id)" -Body $body
    Write-Host "Evaluator updated: $($updated.id) (version $($updated.version))"
} else {
    $created = Invoke-Langfuse -Method Post -Path '/api/public/v2/evaluators' -Body $body
    Write-Host "Evaluator created: $($created.id) (version $($created.version))"
}
