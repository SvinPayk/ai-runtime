#requires -Version 5.1
<#
.SYNOPSIS
  Seed the public NetBox demo with a small, deterministic IPAM plan for the
  network-design agent.

.DESCRIPTION
  Allocation rule:
    10.200.0.0/16                       container pool
    10.200.<site index>.0/24            one block per active site
      10.200.<n>.0/26                   MGMT  (role: Server Management)
      10.200.<n>.64/26                  USERS (role: Corporate Users)
      10.200.<n>.128/26                 VOICE (role: Voice Services)
      10.200.<n>.192/26                 GUEST (role: Guest Access)
    gateways: .1, .65, .129, .193 in each site block

  Sites are active sites sorted by name, excluding entries named NDFC-LAB
  and names starting with Test. The script is idempotent: existing prefixes and
  gateway IPs are detected by prefix/address and skipped.

  The MCP server keeps using the read-only NETBOX_TOKEN. This script uses
  NETBOX_SEED_TOKEN (write enabled) when present, otherwise NETBOX_TOKEN.
  Use -DryRun to print the plan without creating anything.

.PARAMETER EnvFile
  Path to .env. Defaults to the repository root .env.
#>
[CmdletBinding()]
param(
    [string]$EnvFile,
    [string]$ParentPrefix = '10.200.0.0/16',
    [string]$TenantName = 'OpenCode Demo',
    [string]$TenantSlug = 'opencode-demo',
    [string]$TagSlug = 'opencode-demo',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

if (-not $EnvFile) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    $EnvFile = Join-Path $scriptDir '..\..\..\.env'
}
$EnvFile = (Resolve-Path -Path $EnvFile).Path

function Get-EnvValue {
    param([string]$Name)
    $pattern = '^\s*' + [regex]::Escape($Name) + '=(.*)$'
    $line = Get-Content -Path $EnvFile | Where-Object { $_ -match $pattern } | Select-Object -Last 1
    if (-not $line) { throw "Missing $Name in $EnvFile" }
    return ([regex]::Match($line, $pattern)).Groups[1].Value.Trim()
}

$NetBoxUrl = (Get-EnvValue 'NETBOX_URL').TrimEnd('/')
$SeedToken = $null
try { $SeedToken = Get-EnvValue 'NETBOX_SEED_TOKEN' } catch { }
if (-not $SeedToken) { $SeedToken = Get-EnvValue 'NETBOX_TOKEN' }
$scheme = if ($SeedToken.StartsWith('nbt_')) { 'Bearer' } else { 'Token' }
$Headers = @{
    Authorization = "$scheme $SeedToken"
    Accept        = 'application/json'
}

function Invoke-NetBox {
    param(
        [string]$Method = 'GET',
        [string]$Path,
        [object]$Body
    )
    $request = @{
        Method     = $Method
        Uri        = "$NetBoxUrl$Path"
        Headers    = $Headers
        TimeoutSec = 300
    }
    if ($PSBoundParameters.ContainsKey('Body') -and $null -ne $Body) {
        $request.Body = ($Body | ConvertTo-Json -Depth 10 -Compress)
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
        throw "NetBox $Method $Path failed: $($_.Exception.Message) $detail"
    }
}

function New-NetBoxObjects {
    param(
        [string]$Path,
        [object[]]$Items,
        [string]$Label,
        [scriptblock]$TestExists,
        [int]$MaxRetries = 4
    )
    if ($Items.Count -eq 0) {
        Write-Host "  ${Label}: nothing to create"
        return 0
    }
    if ($DryRun) {
        Write-Host "  ${Label}: would create $($Items.Count)"
        return 0
    }

    # Create one object at a time. Bulk writes on the public demo can return
    # 500 halfway through a transaction; single writes plus an existence check
    # keep the seed idempotent and let it survive transient failures.
    $created = 0
    $present = 0
    $failed = New-Object System.Collections.Generic.List[object]
    $index = 0

    foreach ($item in $Items) {
        $index++
        $done = $false
        for ($attempt = 1; $attempt -le $MaxRetries -and -not $done; $attempt++) {
            try {
                Invoke-NetBox -Method Post -Path $Path -Body $item | Out-Null
                $created++
                $done = $true
            } catch {
                $message = $_.Exception.Message
                if ($TestExists -and (& $TestExists $item)) {
                    $present++
                    $done = $true
                } else {
                    Write-Warning "${Label}: item $index failed (attempt $attempt/${MaxRetries}): $message"
                    if ($attempt -lt $MaxRetries) {
                        Start-Sleep -Seconds (2 * $attempt)
                    }
                }
            }
        }
        if (-not $done) {
            $key = if ($item.prefix) { $item.prefix } else { $item.address }
            Write-Host "  ${Label}: FAILED $key"
            $failed.Add($item) | Out-Null
        }
        if (($index % 5) -eq 0 -or $index -eq $Items.Count) {
            Write-Host "  ${Label}: processed $index/$($Items.Count) (created $created, already present $present, failed $($failed.Count))"
        }
        Start-Sleep -Milliseconds 200
    }
    if ($failed.Count -gt 0) {
        throw "$($failed.Count) $Label item(s) could not be created"
    }
    return $created
}

Write-Host "NetBox demo seed"
Write-Host "  URL:   $NetBoxUrl"
Write-Host "  mode:  $(if ($DryRun) { 'dry run' } else { 'apply' })"
Write-Host ''

$tenant = (Invoke-NetBox -Path "/api/tenancy/tenants/?slug=$TenantSlug&limit=1").results | Select-Object -First 1
if (-not $tenant) {
    if ($DryRun) {
        Write-Host "  tenant: would create $TenantName"
    } else {
        $tenant = Invoke-NetBox -Method Post -Path '/api/tenancy/tenants/' -Body @{
            name        = $TenantName
            slug        = $TenantSlug
            description = 'Sample network generated by opencode-runtime for read-only NetBox MCP demos.'
        }
        Write-Host "  tenant: created $TenantName (id $($tenant.id))"
    }
} else {
    Write-Host "  tenant: $TenantName (id $($tenant.id))"
}
$tenantId = if ($tenant) { $tenant.id } else { 0 }

$tag = (Invoke-NetBox -Path "/api/extras/tags/?slug=$TagSlug&limit=1").results | Select-Object -First 1
if (-not $tag) {
    if ($DryRun) {
        Write-Host "  tag: would create $TagSlug"
    } else {
        $tag = Invoke-NetBox -Method Post -Path '/api/extras/tags/' -Body @{
            name        = $TagSlug
            slug        = $TagSlug
            color       = '00a0a0'
            description = 'Objects generated by containers/ipam/scripts/seed-netbox-demo.ps1'
        }
        Write-Host "  tag: created $TagSlug (id $($tag.id))"
    }
} else {
    Write-Host "  tag: $TagSlug (id $($tag.id))"
}
$tagId = if ($tag) { $tag.id } else { 0 }

$roles = (Invoke-NetBox -Path '/api/ipam/roles/?limit=100').results
$roleBySlug = @{}
foreach ($role in $roles) { $roleBySlug[$role.slug] = $role.id }

$segments = @(
    @{ Key = 'MGMT';  Offset = 0;   Gateway = 1;   RoleSlug = 'server-management'; RoleName = 'Server Management'; RoleColor = '607d8b'; Name = 'management' },
    @{ Key = 'USERS'; Offset = 64;  Gateway = 65;  RoleSlug = 'corporate-users';   RoleName = 'Corporate Users';   RoleColor = '2196f3'; Name = 'user access' },
    @{ Key = 'VOICE'; Offset = 128; Gateway = 129; RoleSlug = 'voice-services';    RoleName = 'Voice Services';    RoleColor = 'ff9800'; Name = 'voice and collaboration' },
    @{ Key = 'GUEST'; Offset = 192; Gateway = 193; RoleSlug = 'guest-access';      RoleName = 'Guest Access';      RoleColor = '4caf50'; Name = 'guest and IoT' }
)
foreach ($segment in $segments) {
    if (-not $roleBySlug.ContainsKey($segment.RoleSlug)) {
        if ($DryRun) {
            Write-Host "  role: would create $($segment.RoleName)"
            $roleBySlug[$segment.RoleSlug] = 0
        } else {
            $role = Invoke-NetBox -Method Post -Path '/api/ipam/roles/' -Body @{
                name        = $segment.RoleName
                slug        = $segment.RoleSlug
                color       = $segment.RoleColor
                description = 'Role used by containers/ipam/scripts/seed-netbox-demo.ps1'
            }
            $roleBySlug[$segment.RoleSlug] = $role.id
            Write-Host "  role: created $($segment.RoleName) (id $($role.id))"
        }
    }
}

$sites = (Invoke-NetBox -Path '/api/dcim/sites/?limit=100&fields=id,name,slug,status').results |
    Where-Object { $_.status.value -eq 'active' -and $_.name -notmatch '(?i)^(NDFC-LAB$|Test)' } |
    Sort-Object name
if ($sites.Count -eq 0) { throw 'No active sites found' }
if ($sites.Count -gt 250) { throw "Too many sites for ${ParentPrefix}: $($sites.Count)" }

$prefixObjects = New-Object System.Collections.Generic.List[object]
$ipObjects = New-Object System.Collections.Generic.List[object]
$prefixObjects.Add(@{
    prefix      = $ParentPrefix
    status      = 'container'
    tenant      = $tenantId
    tags        = @($tagId)
    description = 'OC-DEMO allocation pool for per-site /24 blocks and /26 segments'
})

$siteIndex = 0
foreach ($site in $sites) {
    $siteIndex++
    $block = "10.200.$siteIndex.0/24"
    $prefixObjects.Add(@{
        prefix      = $block
        status      = 'active'
        tenant      = $tenantId
        tags        = @($tagId)
        description = "OC-DEMO site $($site.name) ($($site.slug))"
    })
    foreach ($segment in $segments) {
        $prefixObjects.Add(@{
            prefix      = "10.200.$siteIndex.$($segment.Offset)/26"
            status      = 'active'
            tenant      = $tenantId
            role        = $roleBySlug[$segment.RoleSlug]
            tags        = @($tagId)
            description = "OC-DEMO $($site.name) - $($segment.Key) ($($segment.Name))"
        })
        $ipObjects.Add(@{
            address     = "10.200.$siteIndex.$($segment.Gateway)/26"
            status      = 'active'
            tenant      = $tenantId
            tags        = @($tagId)
            description = "OC-DEMO $($site.name) - $($segment.Key) gateway"
            dns_name    = "gw-$($site.slug)-$($segment.Key.ToLower()).demo.opencode.local"
        })
    }
}

$existingPrefixes = @{}
foreach ($prefix in (Invoke-NetBox -Path '/api/ipam/prefixes/?limit=1000&fields=id,prefix').results) {
    $existingPrefixes[$prefix.prefix] = $true
}

if ($existingPrefixes.ContainsKey($ParentPrefix)) {
    Write-Host "  parent: $ParentPrefix already exists"
}

$prefixExists = {
    param($item)
    try {
        (Invoke-NetBox -Path "/api/ipam/prefixes/?prefix=$($item.prefix)&limit=1").count -gt 0
    } catch { $false }
}
$missingPrefixes = @($prefixObjects | Where-Object { -not $existingPrefixes.ContainsKey($_.prefix) })
$createdPrefixes = New-NetBoxObjects -Path '/api/ipam/prefixes/' -Items $missingPrefixes -Label 'prefixes' -TestExists $prefixExists

$existingIps = @{}
foreach ($ip in (Invoke-NetBox -Path "/api/ipam/ip-addresses/?parent=$ParentPrefix&limit=1000&fields=id,address").results) {
    $existingIps[$ip.address] = $true
}
$ipExists = {
    param($item)
    try {
        (Invoke-NetBox -Path "/api/ipam/ip-addresses/?address=$($item.address)&limit=1").count -gt 0
    } catch { $false }
}
$missingIps = @($ipObjects | Where-Object { -not $existingIps.ContainsKey($_.address) })
$createdIps = New-NetBoxObjects -Path '/api/ipam/ip-addresses/' -Items $missingIps -Label 'gateway IPs' -TestExists $ipExists

Write-Host ''
Write-Host 'Allocation map (site index -> /24 block):'
$siteIndex = 0
$sites | ForEach-Object {
    $siteIndex++
    [pscustomobject]@{
        Index   = $siteIndex
        Site    = $_.name
        Block   = "10.200.$siteIndex.0/24"
        MGMT    = "10.200.$siteIndex.0/26"
        USERS   = "10.200.$siteIndex.64/26"
        VOICE   = "10.200.$siteIndex.128/26"
        GUEST   = "10.200.$siteIndex.192/26"
    }
} | Format-Table -AutoSize

Write-Host ''
Write-Host ("Done. Desired prefixes: {0}; created now: {1}. Desired gateways: {2}; created now: {3}." -f `
    $prefixObjects.Count, $createdPrefixes, $ipObjects.Count, $createdIps)
if ($DryRun) { Write-Host 'Dry run only: nothing was written.' }
