using System.Diagnostics;
using System.Text.Json;

namespace FarzifyCamStudio.Services;

public sealed class FfmpegInfoDto
{
    public bool Available { get; set; }
    public string? Path { get; set; }
    public List<string> Encoders { get; set; } = new() { "libx264" };
}

public sealed class RecordingItemDto
{
    public string Filename { get; set; } = "";
    public string Path { get; set; } = "";
    public double SizeMb { get; set; }
    public string CreatedAt { get; set; } = "";
}

public sealed class RecorderService
{
    private readonly object _lock = new();
    private string _recordingsDir;
    private FfmpegInfoDto _ffmpegInfo;

    private bool _active;
    private bool _finalizing;
    private FileStream? _stream;
    private string? _rawPath;
    private string? _finalPath;
    private readonly Stopwatch _clock = new();
    private long _bytesWritten;
    private int _chunksWritten;
    private RecordingConfig _config = new();
    private object? _lastResult;
    private string _lastError = "";

    public string RecordingsDir => _recordingsDir;
    public FfmpegInfoDto FfmpegInfo => _ffmpegInfo;
    public bool IsActive { get { lock (_lock) return _active; } }
    public bool IsFinalizing { get { lock (_lock) return _finalizing; } }

    public RecorderService(string recordingsDir)
    {
        _recordingsDir = recordingsDir;
        Directory.CreateDirectory(_recordingsDir);
        _ffmpegInfo = DetectFfmpeg();
    }

    public void RefreshFfmpeg()
    {
        lock (_lock)
        {
            _ffmpegInfo = DetectFfmpeg();
        }
    }

    public static FfmpegInfoDto DetectFfmpeg()
    {
        string? exe = FindExecutable("ffmpeg.exe");
        if (string.IsNullOrEmpty(exe))
            return new FfmpegInfoDto { Available = false, Path = null, Encoders = new() { "libx264" } };

        var encoders = new List<string>();
        try
        {
            using var p = Process.Start(new ProcessStartInfo
            {
                FileName = exe,
                Arguments = "-hide_banner -encoders",
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            });
            if (p != null)
            {
                var outTask = p.StandardOutput.ReadToEndAsync();
                var errTask = p.StandardError.ReadToEndAsync();
                p.WaitForExit(6000);
                string output = (outTask.Wait(1500) ? outTask.Result : "") + (errTask.Wait(1500) ? errTask.Result : "");
                foreach (var c in new[] { "h264_nvenc", "hevc_nvenc", "h264_qsv", "hevc_qsv", "libx264" })
                {
                    if (output.Contains(c, StringComparison.Ordinal))
                        encoders.Add(c);
                }
            }
        }
        catch { }

        if (encoders.Count == 0) encoders.Add("libx264");
        return new FfmpegInfoDto { Available = true, Path = exe, Encoders = encoders };
    }

    private static string? FindExecutable(string name)
    {
        var pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (var dir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                var full = Path.Combine(dir.Trim(), name);
                if (File.Exists(full)) return full;
            }
            catch { }
        }
        // Check WinGet packages folder fallback
        var wingetRoot = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Microsoft", "WinGet", "Packages");
        if (Directory.Exists(wingetRoot))
        {
            try
            {
                var found = Directory.GetFiles(wingetRoot, name, SearchOption.AllDirectories).FirstOrDefault();
                if (!string.IsNullOrEmpty(found)) return found;
            }
            catch { }
        }
        return null;
    }

    public string SetOutputDir(string folder)
    {
        lock (_lock)
        {
            Directory.CreateDirectory(folder);
            _recordingsDir = folder;
            return _recordingsDir;
        }
    }

    public object GetStatus()
    {
        lock (_lock)
        {
            return new
            {
                active = _active,
                finalizing = _finalizing,
                duration_sec = _active ? Math.Round(_clock.Elapsed.TotalSeconds, 2) : 0.0,
                bytes_written = _bytesWritten,
                mb_written = Math.Round(_bytesWritten / (1024.0 * 1024.0), 2),
                chunks = _chunksWritten,
                output_dir = _recordingsDir,
                ffmpeg = new
                {
                    available = _ffmpegInfo.Available,
                    path = _ffmpegInfo.Path,
                    encoders = _ffmpegInfo.Encoders,
                },
                last_result = _lastResult,
                last_error = _lastError,
            };
        }
    }

    public object Start(JsonElement cfgJson)
    {
        lock (_lock)
        {
            if (_active) return GetStatus();

            var cfg = ParseConfig(cfgJson);
            if (!string.IsNullOrWhiteSpace(cfg.OutputDir))
            {
                try { SetOutputDir(cfg.OutputDir); }
                catch (Exception ex) { _lastError = ex.Message; return GetStatus(); }
            }

            string stamp = DateTime.Now.ToString("yyyy-MM-dd_HH-mm-ss");
            string rawExt = cfg.MimeType.Contains("mp4", StringComparison.OrdinalIgnoreCase) ? "mp4" : "webm";
            string container = cfg.Container.Equals("mkv", StringComparison.OrdinalIgnoreCase) ? "mkv" : "mp4";
            string baseName = $"FarzifyCam_{stamp}_{cfg.ResolutionLabel}_{cfg.Fps}fps";

            _rawPath = Path.Combine(_recordingsDir, $".{baseName}.raw.{rawExt}");
            _finalPath = Path.Combine(_recordingsDir, $"{baseName}.{container}");
            _config = cfg;
            _stream = new FileStream(_rawPath, FileMode.Create, FileAccess.Write, FileShare.Read, 65536);
            _active = true;
            _finalizing = false;
            _bytesWritten = 0;
            _chunksWritten = 0;
            _lastError = "";
            _clock.Restart();
            return GetStatus();
        }
    }

    public (double MbWritten, double DurationSec, int Chunks) WriteChunk(byte[] data, int count)
    {
        lock (_lock)
        {
            if (!_active || _stream == null) return (0, 0, 0);
            _stream.Write(data, 0, count);
            _bytesWritten += count;
            _chunksWritten++;
            return (Math.Round(_bytesWritten / (1024.0 * 1024.0), 2), Math.Round(_clock.Elapsed.TotalSeconds, 2), _chunksWritten);
        }
    }

    public object Finish()
    {
        string? rawPath;
        string? finalPath;
        RecordingConfig cfg;
        double duration;

        lock (_lock)
        {
            if (!_active) return GetStatus();
            _active = false;
            _finalizing = true;
            duration = Math.Round(_clock.Elapsed.TotalSeconds, 2);
            try { _stream?.Flush(); _stream?.Dispose(); } catch { }
            _stream = null;
            rawPath = _rawPath;
            finalPath = _finalPath;
            cfg = _config;
        }

        var result = FinalizeWithFfmpeg(rawPath, finalPath, cfg, duration);
        lock (_lock)
        {
            _finalizing = false;
            _lastResult = result;
        }
        return result;
    }

    private object FinalizeWithFfmpeg(string? rawPath, string? finalPath, RecordingConfig cfg, double duration)
    {
        if (string.IsNullOrEmpty(rawPath) || string.IsNullOrEmpty(finalPath) || !File.Exists(rawPath))
            return new { ok = false, error = "بافر ضبط پیدا نشد." };

        var rawInfo = new FileInfo(rawPath);
        if (rawInfo.Length == 0)
        {
            try { File.Delete(rawPath); } catch { }
            return new { ok = false, error = "فایل ضبط خالی بود (0 بایت)." };
        }

        if (!_ffmpegInfo.Available || string.IsNullOrEmpty(_ffmpegInfo.Path))
        {
            string fallback = Path.ChangeExtension(finalPath, Path.GetExtension(rawPath));
            File.Move(rawPath, fallback, overwrite: true);
            return new
            {
                ok = true,
                path = fallback,
                filename = Path.GetFileName(fallback),
                size_mb = Math.Round(new FileInfo(fallback).Length / (1024.0 * 1024.0), 2),
                duration_sec = duration,
                encoder = "raw-fallback",
            };
        }

        int fps = Math.Clamp(cfg.Fps, 12, 120);
        int br = Math.Clamp(cfg.BitrateMbps, 8, 120);
        string encoder = cfg.Encoder;
        if (encoder != "copy" && !_ffmpegInfo.Encoders.Contains(encoder))
        {
            encoder = _ffmpegInfo.Encoders.FirstOrDefault(e => e is "h264_nvenc" or "h264_qsv" or "libx264") ?? "libx264";
        }

        var args = new List<string> { "-y", "-hide_banner", "-loglevel", "warning", "-i", rawPath };

        if (!cfg.CfrMaster || encoder == "copy")
        {
            if (cfg.MimeType.Contains("mp4", StringComparison.OrdinalIgnoreCase) ||
                cfg.MimeType.Contains("h264", StringComparison.OrdinalIgnoreCase) ||
                cfg.MimeType.Contains("avc1", StringComparison.OrdinalIgnoreCase))
            {
                args.AddRange(new[] { "-c:v", "copy", "-af", "aresample=async=1:first_pts=0", "-c:a", "aac", "-b:a", "320k", "-ar", "48000" });
            }
            else
            {
                encoder = _ffmpegInfo.Encoders.FirstOrDefault(e => e is "h264_nvenc" or "h264_qsv" or "libx264") ?? "libx264";
                args.AddRange(BuildEncoderArgs(encoder, fps, br));
            }
        }
        else
        {
            args.AddRange(BuildEncoderArgs(encoder, fps, br));
        }

        if (finalPath.EndsWith(".mp4", StringComparison.OrdinalIgnoreCase))
            args.AddRange(new[] { "-movflags", "+faststart" });
        args.Add(finalPath);

        var (ok, stderr) = RunFfmpeg(_ffmpegInfo.Path, args);
        if (!ok)
        {
            // Safe software libx264 fallback
            var safeArgs = new List<string>
            {
                "-y", "-hide_banner", "-loglevel", "warning", "-i", rawPath,
                "-fps_mode", "cfr", "-r", fps.ToString(), "-pix_fmt", "yuv420p",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "16",
                "-af", "aresample=async=1:first_pts=0", "-c:a", "aac", "-b:a", "320k", "-ar", "48000",
                "-movflags", "+faststart", finalPath,
            };
            var (ok2, stderr2) = RunFfmpeg(_ffmpegInfo.Path, safeArgs);
            if (!ok2)
            {
                return new { ok = false, error = $"FFmpeg error: {(stderr + " " + stderr2).Trim()}", raw_kept = rawPath };
            }
            encoder = "libx264-fallback";
        }

        TryDeleteTempFile(rawPath);
        return new
        {
            ok = true,
            path = finalPath,
            filename = Path.GetFileName(finalPath),
            size_mb = Math.Round(new FileInfo(finalPath).Length / (1024.0 * 1024.0), 2),
            duration_sec = duration,
            fps,
            encoder,
        };
    }

    private static void TryDeleteTempFile(string path)
    {
        for (int i = 0; i < 6; i++)
        {
            try
            {
                if (!File.Exists(path)) return;
                File.Delete(path);
                return;
            }
            catch
            {
                Thread.Sleep(120);
            }
        }
    }

    public void FlushAndWaitOnExit(int maxWaitMs = 8000)
    {
        bool needFinish;
        lock (_lock)
        {
            needFinish = _active;
        }
        if (needFinish)
        {
            try { Task.Run(() => Finish()).Wait(maxWaitMs); } catch { }
            return;
        }
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < maxWaitMs)
        {
            bool fin;
            lock (_lock) fin = _finalizing;
            if (!fin) break;
            Thread.Sleep(100);
        }
    }

    private static (bool ok, string stderr) RunFfmpeg(string exe, List<string> args)
    {
        var psi = new ProcessStartInfo
        {
            FileName = exe,
            RedirectStandardError = true,
            RedirectStandardOutput = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        foreach (var a in args) psi.ArgumentList.Add(a);

        using var p = Process.Start(psi);
        if (p == null) return (false, "Cannot launch ffmpeg.");
        var outTask = p.StandardOutput.ReadToEndAsync();
        var errTask = p.StandardError.ReadToEndAsync();
        bool exited = p.WaitForExit(600_000);
        if (!exited)
        {
            try { p.Kill(entireProcessTree: true); } catch { }
            return (false, "FFmpeg timed out.");
        }
        string err = errTask.Wait(2000) ? errTask.Result : "";
        try { outTask.Wait(500); } catch { }
        return (p.ExitCode == 0, err);
    }

    private static IEnumerable<string> BuildEncoderArgs(string encoder, int fps, int brMbps)
    {
        string br = $"{brMbps}M";
        string maxBr = $"{(int)(brMbps * 1.4)}M";
        string buf = $"{brMbps * 2}M";
        string gop = (fps * 2).ToString();

        var common = new List<string> { "-fps_mode", "cfr", "-r", fps.ToString(), "-pix_fmt", "yuv420p" };
        var audio = new[] { "-af", "aresample=async=1:first_pts=0", "-c:a", "aac", "-b:a", "320k", "-ar", "48000" };

        if (encoder == "h264_nvenc")
        {
            common.AddRange(new[]
            {
                "-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "18",
                "-b:v", br, "-maxrate", maxBr, "-bufsize", buf, "-profile:v", "high", "-g", gop,
            });
        }
        else if (encoder == "hevc_nvenc")
        {
            common.AddRange(new[]
            {
                "-c:v", "hevc_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "19",
                "-b:v", br, "-maxrate", maxBr, "-bufsize", buf, "-tag:v", "hvc1", "-g", gop,
            });
        }
        else if (encoder == "h264_qsv")
        {
            common.AddRange(new[]
            {
                "-c:v", "h264_qsv", "-preset", "medium", "-global_quality", "18",
                "-b:v", br, "-maxrate", maxBr, "-g", gop,
            });
        }
        else if (encoder == "hevc_qsv")
        {
            common.AddRange(new[]
            {
                "-c:v", "hevc_qsv", "-preset", "medium", "-global_quality", "19",
                "-b:v", br, "-maxrate", maxBr, "-tag:v", "hvc1", "-g", gop,
            });
        }
        else
        {
            common.AddRange(new[] { "-c:v", "libx264", "-preset", "fast", "-crf", "16", "-g", gop });
        }

        common.AddRange(audio);
        return common;
    }

    public List<RecordingItemDto> ListRecordings(int limit = 30)
    {
        if (!Directory.Exists(_recordingsDir)) return new();
        var exts = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".mp4", ".mkv", ".webm" };
        return Directory.GetFiles(_recordingsDir)
            .Select(p => new FileInfo(p))
            .Where(fi => !fi.Name.StartsWith('.') && exts.Contains(fi.Extension))
            .OrderByDescending(fi => fi.LastWriteTimeUtc)
            .Take(limit)
            .Select(fi => new RecordingItemDto
            {
                Filename = fi.Name,
                Path = fi.FullName,
                SizeMb = Math.Round(fi.Length / (1024.0 * 1024.0), 2),
                CreatedAt = fi.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss"),
            })
            .ToList();
    }

    public bool DeleteRecording(string filename)
    {
        if (filename.Contains('/') || filename.Contains('\\') || filename.Contains("..")) return false;
        var target = Path.Combine(_recordingsDir, filename);
        if (!File.Exists(target)) return false;
        File.Delete(target);
        return true;
    }

    public bool RevealRecording(string filename)
    {
        if (filename.Contains('/') || filename.Contains('\\') || filename.Contains("..")) return false;
        var target = Path.Combine(_recordingsDir, filename);
        if (!File.Exists(target)) return false;
        Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{target}\"") { UseShellExecute = true });
        return true;
    }

    public bool PlayRecording(string filename)
    {
        if (filename.Contains('/') || filename.Contains('\\') || filename.Contains("..")) return false;
        var target = Path.Combine(_recordingsDir, filename);
        if (!File.Exists(target)) return false;
        Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });
        return true;
    }

    public bool OpenFolder()
    {
        Directory.CreateDirectory(_recordingsDir);
        Process.Start(new ProcessStartInfo("explorer.exe", $"\"{_recordingsDir}\"") { UseShellExecute = true });
        return true;
    }

    private static RecordingConfig ParseConfig(JsonElement el)
    {
        var cfg = new RecordingConfig();
        if (el.ValueKind != JsonValueKind.Object) return cfg;
        if (el.TryGetProperty("fps", out var v) && v.TryGetInt32(out int fps)) cfg.Fps = fps;
        if (el.TryGetProperty("bitrate_mbps", out v) && v.TryGetInt32(out int br)) cfg.BitrateMbps = br;
        if (el.TryGetProperty("cfr_master", out v) && v.ValueKind is JsonValueKind.True or JsonValueKind.False) cfg.CfrMaster = v.GetBoolean();
        if (el.TryGetProperty("container", out v) && v.ValueKind == JsonValueKind.String) cfg.Container = v.GetString() ?? "mp4";
        if (el.TryGetProperty("encoder", out v) && v.ValueKind == JsonValueKind.String) cfg.Encoder = v.GetString() ?? "h264_nvenc";
        if (el.TryGetProperty("resolution_label", out v) && v.ValueKind == JsonValueKind.String) cfg.ResolutionLabel = v.GetString() ?? "4K";
        if (el.TryGetProperty("mime_type", out v) && v.ValueKind == JsonValueKind.String) cfg.MimeType = v.GetString() ?? "video/webm";
        if (el.TryGetProperty("output_dir", out v) && v.ValueKind == JsonValueKind.String) cfg.OutputDir = v.GetString() ?? "";
        return cfg;
    }

    private sealed class RecordingConfig
    {
        public int Fps { get; set; } = 24;
        public int BitrateMbps { get; set; } = 45;
        public bool CfrMaster { get; set; } = true;
        public string Container { get; set; } = "mp4";
        public string Encoder { get; set; } = "h264_nvenc";
        public string ResolutionLabel { get; set; } = "4K";
        public string MimeType { get; set; } = "video/webm";
        public string OutputDir { get; set; } = "";
    }
}
