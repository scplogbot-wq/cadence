# Cadence Desktop — Exact Task Manager Private Working Set RAM Profiler
param(
    [string]$ExePath = "",
    [switch]$Launch,
    [int]$WaitSec = 6,
    [switch]$StopAfter,
    [switch]$Json
)

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class WinMemProbe {
    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_MEMORY_COUNTERS_EX2 {
        public uint cb;
        public uint PageFaultCount;
        public UIntPtr PeakWorkingSetSize;
        public UIntPtr WorkingSetSize;
        public UIntPtr QuotaPeakPagedPoolUsage;
        public UIntPtr QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage;
        public UIntPtr QuotaNonPagedPoolUsage;
        public UIntPtr PagefileUsage;
        public UIntPtr PeakPagefileUsage;
        public UIntPtr PrivateUsage;
        public UIntPtr PrivateWorkingSetSize;
        public ulong SharedCommitUsage;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr h);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool K32GetProcessMemoryInfo(IntPtr hProcess, out PROCESS_MEMORY_COUNTERS_EX2 ppsmemCounters, uint cb);

    public static bool Query(uint pid, out ulong privWs, out ulong ws, out ulong commit) {
        privWs = 0; ws = 0; commit = 0;
        IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (h == IntPtr.Zero) return false;
        try {
            var c = new PROCESS_MEMORY_COUNTERS_EX2();
            c.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS_EX2));
            if (!K32GetProcessMemoryInfo(h, out c, c.cb)) return false;
            privWs = c.PrivateWorkingSetSize.ToUInt64();
            ws = c.WorkingSetSize.ToUInt64();
            commit = c.PrivateUsage.ToUInt64();
            return true;
        } finally {
            CloseHandle(h);
        }
    }
}
"@ -Language CSharp

function Get-Role($name, $cmd) {
    if ($name -ieq "cadence.exe") { return "Rust Core" }
    if (-not $cmd) { return "WebView2" }
    if ($cmd -match '--type=gpu-process') { return "WV2:GPU" }
    if ($cmd -match '--type=renderer') { return "WV2:Renderer" }
    if ($cmd -match '--type=crashpad-handler') { return "WV2:Crashpad" }
    if ($cmd -match '--utility-sub-type=network\.mojom\.NetworkService') { return "WV2:Network" }
    if ($cmd -match '--utility-sub-type=storage\.mojom\.StorageService') { return "WV2:Storage" }
    if ($cmd -match '--utility-sub-type=audio\.mojom\.AudioService') { return "WV2:Audio" }
    if ($cmd -match '--utility-sub-type=([^\s]+)') { return "WV2:Util($($Matches[1].Split('.')[-1]))" }
    if ($cmd -match '--type=utility') { return "WV2:Utility" }
    if ($cmd -match '--embedded-browser-webview=1') { return "WV2:Browser" }
    return "WebView2"
}

$launchedProc = $null
if ($Launch) {
    if (-not $ExePath) {
        $ExePath = Join-Path (Split-Path $PSScriptRoot -Parent) "release\cadence.exe"
    }
    if (-not (Test-Path $ExePath)) {
        Write-Error "Executable not found: $ExePath"
        exit 1
    }
    $launchedProc = Start-Process -FilePath $ExePath -PassThru
    Start-Sleep -Seconds $WaitSec
}

$allProcs = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine
$roots = @($allProcs | Where-Object { $_.Name -ieq "cadence.exe" })
if ($roots.Count -eq 0) {
    Write-Output "No running cadence.exe process found."
    exit 1
}

$byParent = @{}
foreach ($p in $allProcs) {
    $pp = [uint32]$p.ParentProcessId
    if (-not $byParent.ContainsKey($pp)) { $byParent[$pp] = New-Object System.Collections.ArrayList }
    [void]$byParent[$pp].Add($p)
}

$selected = @{}
$queue = New-Object System.Collections.Queue
foreach ($r in $roots) {
    $selected[[uint32]$r.ProcessId] = $r
    $queue.Enqueue([uint32]$r.ProcessId)
}
while ($queue.Count -gt 0) {
    $curr = $queue.Dequeue()
    if ($byParent.ContainsKey($curr)) {
        foreach ($child in $byParent[$curr]) {
            $cid = [uint32]$child.ProcessId
            if (-not $selected.ContainsKey($cid)) {
                $selected[$cid] = $child
                $queue.Enqueue($cid)
            }
        }
    }
}
foreach ($p in $allProcs) {
    if ($p.Name -ieq "msedgewebview2.exe" -and $p.CommandLine -and $p.CommandLine -match 'app\.cadence\.player|Cadence') {
        $pidU = [uint32]$p.ProcessId
        if (-not $selected.ContainsKey($pidU)) {
            $selected[$pidU] = $p
        }
    }
}

$rows = @()
[uint64]$totPrivWs = 0
[uint64]$totWs = 0
[uint64]$totCommit = 0

foreach ($kv in $selected.GetEnumerator()) {
    $pidU = [uint32]$kv.Key
    $p = $kv.Value
    [uint64]$privWs = 0; [uint64]$ws = 0; [uint64]$commit = 0
    if ([WinMemProbe]::Query($pidU, [ref]$privWs, [ref]$ws, [ref]$commit)) {
        $totPrivWs += $privWs
        $totWs += $ws
        $totCommit += $commit
        $rows += [PSCustomObject]@{
            PID = $pidU
            Role = (Get-Role $p.Name $p.CommandLine)
            PrivWS_MB = [math]::Round($privWs / 1MB, 2)
            WS_MB = [math]::Round($ws / 1MB, 2)
            Commit_MB = [math]::Round($commit / 1MB, 2)
        }
    }
}

$rows = $rows | Sort-Object PrivWS_MB -Descending

if ($Json) {
    [PSCustomObject]@{
        processCount = $rows.Count
        totalPrivWsMb = [math]::Round($totPrivWs / 1MB, 2)
        totalWsMb = [math]::Round($totWs / 1MB, 2)
        totalCommitMb = [math]::Round($totCommit / 1MB, 2)
        processes = $rows
    } | ConvertTo-Json -Depth 4
} else {
    $rows | Format-Table -AutoSize
    Write-Output ("TOTAL ({0} procs) | Private WS (TaskMgr): {1:N2} MB | Working Set: {2:N2} MB | Commit: {3:N2} MB" -f $rows.Count, ($totPrivWs / 1MB), ($totWs / 1MB), ($totCommit / 1MB))
}

if ($StopAfter -and $launchedProc) {
    Stop-Process -Id $launchedProc.Id -Force -ErrorAction SilentlyContinue
}
