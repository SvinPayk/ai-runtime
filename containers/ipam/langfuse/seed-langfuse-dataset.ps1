#requires -Version 5.1
<#
.SYNOPSIS
  Create or update the Langfuse dataset used by the NetBox capacity regression
  experiment.

.DESCRIPTION
  Reads containers/ipam/langfuse/netbox-capacity-dataset.json (UTF-8), creates
  the dataset if needed and upserts every item by its stable id.

.EXAMPLE
  powershell -File containers/ipam/langfuse/seed-langfuse-dataset.ps1 -DryRun
  powershell -File containers/ipam/langfuse/seed-langfuse-dataset.ps1
#>
[CmdletBinding()]
param(
    [string]$EnvFile,
    [string]$DatasetFile,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

if (-not $EnvFile) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    $EnvFile = Join-Path $scriptDir '..\..\..\.env'
}
if (-not $DatasetFile) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    $DatasetFile = Join-Path $scriptDir 'netbox-capacity-dataset.json'
}
$EnvFile = (Resolve-Path -Path $EnvFile).Path
$DatasetFile = (Resolve-Path -Path $DatasetFile).Path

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

$dataset = [IO.File]::ReadAllText($DatasetFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
Write-Host "Dataset: $($dataset.name)"
Write-Host "Items:   $($dataset.items.Count)"
Write-Host "Mode:    $(if ($DryRun) { 'dry run' } else { 'apply' })"

if (-not $DryRun) {
    try {
        Invoke-Langfuse -Method Post -Path '/api/public/v2/datasets' -Body @{
            name        = $dataset.name
            description = $dataset.description
            metadata    = $dataset.metadata
        } | Out-Null
        Write-Host '  dataset: created'
    } catch {
        if ($_.Exception.Message -match 'already|exist|unique|duplicate') {
            Write-Host '  dataset: already exists'
        } else {
            throw
        }
    }
}

foreach ($item in $dataset.items) {
    if ($DryRun) {
        Write-Host "  item: would upsert $($item.id)"
        continue
    }
    Invoke-Langfuse -Method Post -Path '/api/public/dataset-items' -Body @{
        datasetName    = $dataset.name
        id             = $item.id
        input          = $item.input
        expectedOutput = $item.expectedOutput
        metadata       = $item.metadata
    } | Out-Null
    Write-Host "  item: upserted $($item.id)"
}

Write-Host 'Done.'
