using System.Diagnostics;
using System.Runtime.InteropServices;

namespace FarzifyCamStudio.Services;

/// <summary>
/// Zero-dependency Win32 CPU/RAM/Disk telemetry + guided prerequisite checks (FFmpeg, OBS VirtualCam, Firewall).
/// </summary>
public sealed class SystemService
{
    private ulong _prevIdle;
    private ulong _prevKernel;
    private ulong _prevUser;
    private double _lastCpuPct;
    private readonly object _lock = new();

    public SystemService()
    {
        SampleCpu();
    }

    public object GetTelemetry(string recordingsDir)
    {
        double cpu = SampleCpu();
        var (ramPct, ramUsedGb, ramTotalGb) = ReadMemory();
        var (drive, freeGb) = ReadDisk(recordingsDir);

        return new
        {
            cpu_pct = Math.Round(cpu, 1),
            ram_pct = Math.Round(ramPct, 1),
            ram_used_gb = Math.Round(ramUsedGb, 1),
            ram_total_gb = Math.Round(ramTotalGb, 1),
            disk_drive = drive,
            disk_free_gb = Math.Round(freeGb, 1),
        };
    }

    public object GetPrerequisites(RecorderService recorder, ObsVirtualCamService vcam)
    {
        return new
        {
            ffmpeg_installed = recorder.FfmpegInfo.Available,
            ffmpeg_encoders = recorder.FfmpegInfo.Encoders,
            obs_vcam_installed = vcam.IsDriverInstalled(),
            winget_available = IsWingetAvailable(),
        };
    }

    public bool InstallFfmpegGuided()
    {
        try
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = "-NoExit -Command \"Write-Host 'Installing FFmpeg via WinGet...' -ForegroundColor Cyan; winget install --id Gyan.FFmpeg --exact --accept-package-agreements --accept-source-agreements; Write-Host 'Done! Restart Farzify Cam Studio.' -ForegroundColor Green\"",
                UseShellExecute = true,
            });
            return true;
        }
        catch { return false; }
    }

    public bool RunFirewallSetup(string appRoot)
    {
        try
        {
            var script = Path.Combine(appRoot, "Setup-Firewall-LAN.ps1");
            if (File.Exists(script))
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = $"-NoProfile -ExecutionPolicy Bypass -File \"{script}\"",
                    Verb = "runas",
                    UseShellExecute = true,
                });
                return true;
            }
            // Inline fallback if script wasn't shipped alongside exe
            Process.Start(new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = "-NoProfile -Command \"New-NetFirewallRule -DisplayName 'Farzify Cam Studio HTTP (18080)' -Direction Inbound -Protocol TCP -LocalPort 18080 -Profile Private,Public -Action Allow -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName 'Farzify Cam Studio HTTPS (8443)' -Direction Inbound -Protocol TCP -LocalPort 8443 -Profile Private,Public -Action Allow -ErrorAction SilentlyContinue\"",
                Verb = "runas",
                UseShellExecute = true,
            });
            return true;
        }
        catch { return false; }
    }

    private static bool IsWingetAvailable()
    {
        var pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        return pathEnv.Split(Path.PathSeparator).Any(d =>
        {
            try { return File.Exists(Path.Combine(d.Trim(), "winget.exe")); }
            catch { return false; }
        });
    }

    private double SampleCpu()
    {
        lock (_lock)
        {
            if (!GetSystemTimes(out var idleFt, out var kernelFt, out var userFt))
                return _lastCpuPct;

            ulong idle = ToUInt64(idleFt);
            ulong kernel = ToUInt64(kernelFt);
            ulong user = ToUInt64(userFt);

            if (_prevKernel != 0 || _prevUser != 0)
            {
                ulong dIdle = idle - _prevIdle;
                ulong dTotal = (kernel - _prevKernel) + (user - _prevUser);
                if (dTotal > 0)
                {
                    double busy = (double)(dTotal - dIdle) * 100.0 / dTotal;
                    _lastCpuPct = Math.Clamp(busy, 0.0, 100.0);
                }
            }
            _prevIdle = idle;
            _prevKernel = kernel;
            _prevUser = user;
            return _lastCpuPct;
        }
    }

    private static (double pct, double usedGb, double totalGb) ReadMemory()
    {
        var st = new MEMORYSTATUSEX { dwLength = (uint)Marshal.SizeOf<MEMORYSTATUSEX>() };
        if (!GlobalMemoryStatusEx(ref st)) return (0, 0, 0);
        double total = st.ullTotalPhys / (1024.0 * 1024.0 * 1024.0);
        double used = (st.ullTotalPhys - st.ullAvailPhys) / (1024.0 * 1024.0 * 1024.0);
        return (st.dwMemoryLoad, used, total);
    }

    private static (string drive, double freeGb) ReadDisk(string folder)
    {
        try
        {
            var root = Path.GetPathRoot(folder) ?? "C:\\";
            var di = new DriveInfo(root);
            return (root.TrimEnd('\\'), di.AvailableFreeSpace / (1024.0 * 1024.0 * 1024.0));
        }
        catch
        {
            return ("C:", 0.0);
        }
    }

    private static ulong ToUInt64(FILETIME ft) => ((ulong)ft.dwHighDateTime << 32) | ft.dwLowDateTime;

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME
    {
        public uint dwLowDateTime;
        public uint dwHighDateTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MEMORYSTATUSEX
    {
        public uint dwLength;
        public uint dwMemoryLoad;
        public ulong ullTotalPhys;
        public ulong ullAvailPhys;
        public ulong ullTotalPageFile;
        public ulong ullAvailPageFile;
        public ulong ullTotalVirtual;
        public ulong ullAvailVirtual;
        public ulong ullAvailExtendedVirtual;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetSystemTimes(out FILETIME idle, out FILETIME kernel, out FILETIME user);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX lpBuffer);
}
