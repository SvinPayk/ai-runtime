param(
  [switch]$Apply,
  [switch]$All,
  [string]$EnvFile = ".env",
  [string]$Before = "",
  [int]$PageSize = 1000,
  [int]$BatchSize = 50
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $EnvFile)) {
  throw "Env file not found: $EnvFile"
}

$envMap = @{}
Get-Content $EnvFile | ForEach-Object {
  if ($_ -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
    $envMap[$Matches[1]] = $Matches[2].Trim()
  }
}

$publicKey = $envMap["LANGFUSE_PUBLIC_KEY"]
$secretKey = $envMap["LANGFUSE_SECRET_KEY"]
if (-not $publicKey -or -not $secretKey) {
  throw "LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY are required in $EnvFile"
}

$base = $envMap["LANGFUSE_BASE_URL"]
if (-not $base) { $base = "https://cloud.langfuse.com" }
$base = $base.TrimEnd('/')
$auth = "Basic " + [Convert]::ToBase64String(
  [Text.Encoding]::UTF8.GetBytes($publicKey + ":" + $secretKey)
)
$headers = @{ Authorization = $auth }

function Invoke-Langfuse {
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [string]$Method = "Get",
    [object]$Body = $null
  )

  while ($true) {
    try {
      $params = @{
        Uri         = $Uri
        Method      = $Method
        Headers     = $headers
        TimeoutSec  = 60
      }
      if ($Body -ne $null) {
        $params.ContentType = "application/json"
        $params.Body = ($Body | ConvertTo-Json -Depth 5 -Compress)
      }
      return Invoke-RestMethod @params
    } catch {
      $response = $_.Exception.Response
      if ($response -and [int]$response.StatusCode -eq 429) {
        $retry = 5
        try { $retry = [int]$response.Headers["Retry-After"] } catch {}
        if ($retry -lt 1) { $retry = 5 }
        Write-Host "rate limited, sleeping ${retry}s"
        Start-Sleep -Seconds $retry
        continue
      }
      if ($response -and [int]$response.StatusCode -eq 403) {
        throw "Langfuse returned 403 Forbidden. The API key needs the 'traces:delete' permission. Create a project key with that permission and pass it with -EnvFile, or delete traces in the Langfuse UI."
      }
      if ($response -and [int]$response.StatusCode -eq 401) {
        throw "Langfuse returned 401 Unauthorized. Check LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY."
      }
      throw
    }
  }
}

$traceState = @{} # traceId -> $true when any span has sessionId
$cursor = $null
$pages = 0
$observations = 0

do {
  $query = "limit=$PageSize&fields=core,basic"
  if ($Before) { $query += "&toStartTime=" + [uri]::EscapeDataString($Before) }
  if ($cursor) { $query += "&cursor=" + [uri]::EscapeDataString($cursor) }

  $response = Invoke-Langfuse -Uri "$base/api/public/v2/observations?$query"
  foreach ($observation in $response.data) {
    $observations++
    $traceId = $observation.traceId
    if (-not $traceState.ContainsKey($traceId)) {
      $traceState[$traceId] = $false
    }
    if ($observation.sessionId) {
      $traceState[$traceId] = $true
    }
  }

  $cursor = $response.meta.cursor
  $pages++
  Write-Host "page $pages`: observations=$observations traces=$($traceState.Count)"
  if ($cursor) { Start-Sleep -Seconds 3 }
} while ($cursor)

$candidates = @($traceState.Keys | Where-Object { $All -or -not $traceState[$_] })

Write-Host ""
Write-Host "traces total      : $($traceState.Count)"
Write-Host "with sessionId    : $(@($traceState.Keys | Where-Object { $traceState[$_] }).Count)"
Write-Host "without sessionId : $(@($traceState.Keys | Where-Object { -not $traceState[$_] }).Count)"
Write-Host "to delete         : $($candidates.Count) $(if ($All) { '(ALL traces)' } else { '(background only)' })"
if ($Before) { Write-Host "before            : $Before" }

if (-not $Apply) {
  Write-Host ""
  Write-Host "Dry run. Nothing deleted."
  Write-Host "Run with -Apply to delete the traces listed above."
  exit 0
}

if ($candidates.Count -eq 0) {
  Write-Host "Nothing to delete."
  exit 0
}

$deleted = 0
for ($offset = 0; $offset -lt $candidates.Count; $offset += $BatchSize) {
  $end = [Math]::Min($offset + $BatchSize, $candidates.Count) - 1
  $batch = @($candidates[$offset..$end])
  Invoke-Langfuse -Uri "$base/api/public/traces" -Method "Delete" -Body @{ traceIds = $batch } | Out-Null
  $deleted += $batch.Count
  Write-Host "deleted $deleted / $($candidates.Count)"
  Start-Sleep -Seconds 3
}

Write-Host "Done. Deleted $deleted traces."
