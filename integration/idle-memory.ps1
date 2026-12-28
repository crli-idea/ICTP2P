# Take private-working-set snapshots for one or more Windows data roots, including helpers.
param(
    [Parameter(Mandatory)][int[]]$ManagerId,
    [Parameter(Mandatory)][string]$RequiredIds,
    [Parameter(Mandatory)][string]$OutputPath,
    [int]$WarmupSeconds = 5,
    [ValidateRange(2,3600)][int]$Samples = 15
)
$ErrorActionPreference = 'Stop'
$expected = @(($RequiredIds -split ',') | ForEach-Object { [int]$_ })
$limit = 100000000
Start-Sleep -Seconds $WarmupSeconds
$frames = for ($i=0; $i -lt $Samples; $i++) {
    if ($i -gt 0) { Start-Sleep -Seconds 1 }
    $snapshot = @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process)
    $family = @{}
    foreach ($rootId in $ManagerId) {
        if ($rootId -le 0) { throw 'Invalid root PID' }
        $family[$rootId] = $true
    }
    do {
        $before = $family.Count
        foreach ($p in $snapshot) {
            if ($family.ContainsKey([int]$p.CreatingProcessID)) {
                $family[[int]$p.IDProcess] = $true
            }
        }
    } while ($family.Count -gt $before)
    $members = @($snapshot | Where-Object { $family.ContainsKey([int]$_.IDProcess) } |
        Sort-Object IDProcess -Unique |
        Select-Object IDProcess,CreatingProcessID,Name,WorkingSetPrivate,PercentProcessorTime,HandleCount,ThreadCount)
    foreach ($required in @($ManagerId) + $expected) {
        if ($required -notin $members.IDProcess) { throw "Incomplete sample: missing PID $required" }
    }
    if ($members | Where-Object { $null -eq $_.WorkingSetPrivate }) { throw 'Missing working set' }
    [pscustomobject]@{
        time = Get-Date -Format o
        bytes = [long]($members | Measure-Object WorkingSetPrivate -Sum).Sum
        processes = $members
    }
}
$peak = [long]($frames | Measure-Object bytes -Maximum).Maximum
[pscustomobject]@{
    root_pids=$ManagerId; limit_bytes=$limit; peak_bytes=$peak; warmup_seconds=$WarmupSeconds
    os=[Environment]::OSVersion.VersionString; samples=$frames
} | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $OutputPath -Encoding utf8
Write-Output "Combined peak: $peak bytes / $limit bytes in $Samples idle snapshots"
if ($peak -gt $limit) { throw 'Total memory budget exceeded' }
