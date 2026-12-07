#requires -Version 5.1
<#
.SYNOPSIS
  Ask the network-design agent a natural-language question through the
  OpenCode tenant API.

.EXAMPLE
  powershell -File scripts/ask-netbox.ps1 -Question "Найди все /26 в пуле OpenCode Demo."

.NOTES
  Creates a temporary session, waits for the answer, prints the final text and
  deletes the session. Uses OPENCODE_SERVER_PASSWORD and OPENCODE_HOST_PORT
  from .env.
#>
[CmdletBinding()]
param(
    [string]$Question,
    [string]$QuestionFile,
    [string]$OutputFile,
    [string]$Agent = 'network-design',
    [string]$EnvFile,
    [int]$TimeoutSec = 300
)

$ErrorActionPreference = 'Stop'

if (-not $Question -and -not $QuestionFile) {
    throw 'Pass -Question or -QuestionFile'
}
if ($QuestionFile) {
    $QuestionFile = (Resolve-Path -Path $QuestionFile).Path
    $Question = [IO.File]::ReadAllText($QuestionFile, [Text.Encoding]::UTF8)
}

if (-not $EnvFile) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    $EnvFile = Join-Path $scriptDir '..\.env'
}
$EnvFile = (Resolve-Path -Path $EnvFile).Path

function Get-EnvValue {
    param([string]$Name)
    $pattern = '^\s*' + [regex]::Escape($Name) + '=(.*)$'
    $line = Get-Content -Path $EnvFile | Where-Object { $_ -match $pattern } | Select-Object -Last 1
    if (-not $line) { throw "Missing $Name in $EnvFile" }
    return ([regex]::Match($line, $pattern)).Groups[1].Value.Trim()
}

$password = Get-EnvValue 'OPENCODE_SERVER_PASSWORD'
$port = Get-EnvValue 'OPENCODE_HOST_PORT'
$base = "http://127.0.0.1:$port"
$headers = @{
    Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("opencode:$password"))
}

$session = Invoke-RestMethod -Method Post -Uri "$base/api/session" -Headers $headers `
    -ContentType 'application/json; charset=utf-8' `
    -Body (@{
        title    = 'netbox-ask'
        agent    = $Agent
        location = @{ directory = '/workspace' }
    } | ConvertTo-Json)
$sessionId = $session.data.id

try {
    Invoke-RestMethod -Method Post -Uri "$base/api/session/$sessionId/prompt" -Headers $headers `
        -ContentType 'application/json; charset=utf-8' `
        -Body (@{ text = $Question } | ConvertTo-Json) | Out-Null

    Invoke-RestMethod -Method Post -Uri "$base/api/experimental/session/$sessionId/wait" `
        -Headers $headers -TimeoutSec $TimeoutSec | Out-Null

    # Windows PowerShell 5.1 decodes a JSON response without a charset as
    # Latin-1. Fetch the raw bytes with curl and decode them as UTF-8 so the
    # answer is not double-encoded.
    $messageFile = [IO.Path]::GetTempFileName()
    try {
        curl.exe -sS --max-time 60 -H "Authorization: $($headers.Authorization)" `
            -H 'Accept: application/json; charset=utf-8' `
            -o $messageFile "$base/api/session/$sessionId/message"
        $messages = [IO.File]::ReadAllText($messageFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
    } finally {
        Remove-Item -Path $messageFile -ErrorAction SilentlyContinue
    }
    $assistant = $messages.data | Where-Object { $_.type -eq 'assistant' } | Select-Object -First 1
    $text = @($assistant.content | Where-Object { $_.type -eq 'text' } | ForEach-Object { $_.text }) -join "`n"
    if (-not $text) {
        throw "No text answer in session $sessionId"
    }
    if ($OutputFile) {
        $target = if ([IO.Path]::IsPathRooted($OutputFile)) { $OutputFile } else { Join-Path (Get-Location) $OutputFile }
        [IO.File]::WriteAllText($target, $text, (New-Object Text.UTF8Encoding($false)))
    } else {
        Write-Output $text
    }
} finally {
    try {
        Invoke-RestMethod -Method Delete -Uri "$base/api/session/$sessionId" -Headers $headers | Out-Null
    } catch { }
}
