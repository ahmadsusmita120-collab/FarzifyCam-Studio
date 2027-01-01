using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO.MemoryMappedFiles;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace FarzifyCamStudio.Services;

/// <summary>
/// Pure C# Windows OBS Virtual Camera producer (zero Python / pyvirtualcam needed!).
/// Implements the exact official OBS Studio shared-memory-queue.c protocol ("OBSVirtualCamVideo")
/// with triple-buffered NV12 frames and fast unsafe BGR24 -> NV12 conversion.
/// </summary>
public sealed unsafe class ObsVirtualCamService : IDisposable
{
    private const string SharedMemoryName = "OBSVirtualCamVideo";
    private const uint StateStarting = 1;
    private const uint StateReady = 2;
    private const uint StateStopping = 3;
    private const uint FrameHeaderSize = 32;
    private const string ObsVcamClsid = "{A3FCE0F5-3493-419F-958A-ABA1250EC20B}";

    private readonly object _lock = new();
    private MemoryMappedFile? _mmf;
    private MemoryMappedViewAccessor? _accessor;
    private byte* _basePtr = null;
    private readonly uint[] _offsets = new uint[3];

    private bool _running;
    private int _width = 1920;
    private int _height = 1080;
    private int _fps = 30;
    private long _framesSent;
    private string _lastError = "";
    private readonly Stopwatch _clock = new();

    private byte[]? _latestNv12;
    private byte[]? _scratchNv12;
    private readonly AutoResetEvent _frameSignal = new(false);
    private Thread? _worker;

    public bool IsDriverInstalled()
    {
        try
        {
            using var key = Registry.LocalMachine.OpenSubKey(
                $@"SOFTWARE\Classes\CLSID\{{860BB310-5D01-11d0-BD3B-00A0C911CE86}}\Instance\{ObsVcamClsid}");
            if (key != null) return true;
            using var key2 = Registry.ClassesRoot.OpenSubKey($@"CLSID\{ObsVcamClsid}");
            return key2 != null;
        }
        catch
        {
            return false;
        }
    }

    public object GetStatus()
    {
        lock (_lock)
        {
            double elapsed = _running ? Math.Max(0.001, _clock.Elapsed.TotalSeconds) : 0.0;
            double actualFps = _running ? Math.Round(_framesSent / elapsed, 1) : 0.0;
            return new
            {
                available = IsDriverInstalled(),
                running = _running,
                width = _width,
                height = _height,
                fps = _fps,
                actual_fps = actualFps,
                frames_sent = _framesSent,
                device = "OBS Virtual Camera",
                error = _lastError,
            };
        }
    }

    public object Start(int width = 1920, int height = 1080, int fps = 30)
    {
        Stop();
        lock (_lock)
        {
            if (!IsDriverInstalled())
            {
                _lastError = "درایور OBS Virtual Camera روی سیستم نصب نیست (OBS Studio را نصب کنید).";
                return GetStatus();
            }

            // Ensure valid even dimensions for NV12 4:2:0 subsampling
            _width = Math.Clamp(width, 160, 3840) & ~1;
            _height = Math.Clamp(height, 120, 2160) & ~1;
            _fps = Math.Clamp(fps, 10, 60);
            _framesSent = 0;
            _lastError = "";

            try
            {
                // Exact byte layout of OBS shared-memory-queue.c (sizeof(queue_header) == 80)
                uint frameSize = (uint)(_width * _height * 3 / 2);
                uint size = Align32(80);

                for (int i = 0; i < 3; i++)
                {
                    _offsets[i] = size;
                    size += frameSize + FrameHeaderSize;
                    size = Align32(size);
                }

                // Fail cleanly if OBS Studio itself is already outputting to virtual cam
                try
                {
                    using var existing = MemoryMappedFile.OpenExisting(SharedMemoryName, MemoryMappedFileRights.Read);
                    _lastError = "OBS Virtual Camera هم‌اکنون توسط برنامه دیگری (مثلاً خود OBS) در حال استفاده است.";
                    return GetStatus();
                }
                catch (FileNotFoundException)
                {
                    // Expected — free to create!
                }

                _mmf = MemoryMappedFile.CreateNew(SharedMemoryName, size, MemoryMappedFileAccess.ReadWrite);
                _accessor = _mmf.CreateViewAccessor(0, size, MemoryMappedFileAccess.ReadWrite);
                byte* ptr = null;
                _accessor.SafeMemoryMappedViewHandle.AcquirePointer(ref ptr);
                _basePtr = ptr;

                // Zero header (80 bytes)
                NativeMemory.Clear(_basePtr, 80);

                // Write queue_header matching exact C struct offsets
                *(uint*)(_basePtr + 0) = 0;                         // write_idx
                *(uint*)(_basePtr + 4) = 0;                         // read_idx
                *(uint*)(_basePtr + 8) = StateStarting;             // state
                *(uint*)(_basePtr + 12) = _offsets[0];              // offsets[0]
                *(uint*)(_basePtr + 16) = _offsets[1];              // offsets[1]
                *(uint*)(_basePtr + 20) = _offsets[2];              // offsets[2]
                *(uint*)(_basePtr + 24) = 0;                        // type = VIDEO
                *(uint*)(_basePtr + 28) = (uint)_width;             // cx
                *(uint*)(_basePtr + 32) = (uint)_height;            // cy
                *(ulong*)(_basePtr + 40) = (ulong)(10_000_000 / _fps); // interval (100ns units)

                _latestNv12 = new byte[frameSize];
                _scratchNv12 = new byte[frameSize];
                // Fill black NV12 frame (Y=16, UV=128)
                Array.Fill(_latestNv12, (byte)16, 0, _width * _height);
                Array.Fill(_latestNv12, (byte)128, _width * _height, _width * _height / 2);

                _running = true;
                _clock.Restart();
                _frameSignal.Reset();
                _worker = new Thread(RunLoop) { IsBackground = true, Name = "FarzifyObsVCam" };
                _worker.Start();
            }
            catch (Exception ex)
            {
                _lastError = $"خطا در شروع OBS Virtual Camera: {ex.Message}";
                CleanupResourcesLocked();
            }
            return GetStatus();
        }
    }

    public void PushEncodedFrame(byte[] payload)
    {
        if (!_running || payload.Length == 0) return;

        int targetW, targetH;
        lock (_lock)
        {
            if (!_running) return;
            targetW = _width;
            targetH = _height;
        }

        try
        {
            using var ms = new MemoryStream(payload, writable: false);
            using var srcImg = Image.FromStream(ms, useEmbeddedColorManagement: false, validateImageData: false);

            Bitmap bmp;
            bool disposeBmp = false;
            if (srcImg is Bitmap existingBmp && existingBmp.Width == targetW && existingBmp.Height == targetH &&
                existingBmp.PixelFormat == PixelFormat.Format24bppRgb)
            {
                bmp = existingBmp;
            }
            else
            {
                bmp = new Bitmap(targetW, targetH, PixelFormat.Format24bppRgb);
                disposeBmp = true;
                using var g = Graphics.FromImage(bmp);
                g.CompositingMode = CompositingMode.SourceCopy;
                g.InterpolationMode = InterpolationMode.Bilinear;
                g.DrawImage(srcImg, 0, 0, targetW, targetH);
            }

            try
            {
                var nv12 = _scratchNv12;
                if (nv12 == null || nv12.Length != targetW * targetH * 3 / 2)
                    nv12 = new byte[targetW * targetH * 3 / 2];

                ConvertBgr24ToNv12(bmp, nv12, targetW, targetH);

                lock (_lock)
                {
                    if (!_running) return;
                    // Swap buffers (zero allocation after first frame!)
                    var prev = _latestNv12;
                    _latestNv12 = nv12;
                    _scratchNv12 = prev;
                }
                _frameSignal.Set();
            }
            finally
            {
                if (disposeBmp) bmp.Dispose();
            }
        }
        catch
        {
            // Ignore malformed single frame
        }
    }

    private void RunLoop()
    {
        while (_running)
        {
            int waitMs = Math.Max(10, 1000 / Math.Max(1, _fps));
            _frameSignal.WaitOne(waitMs);

            lock (_lock)
            {
                if (!_running || _basePtr == null || _latestNv12 == null) continue;
                try
                {
                    WriteFrameLocked(_latestNv12);
                    _framesSent++;
                }
                catch (Exception ex)
                {
                    _lastError = ex.Message;
                    _running = false;
                    break;
                }
            }
        }
    }

    private void WriteFrameLocked(byte[] nv12)
    {
        uint nextIdx = *(uint*)(_basePtr + 0) + 1;
        *(uint*)(_basePtr + 0) = nextIdx;

        uint slot = nextIdx % 3;
        uint off = _offsets[slot];

        // Presentation timestamp in 100ns units
        ulong ts100ns = (ulong)(_clock.ElapsedTicks * 10_000_000.0 / Stopwatch.Frequency);
        *(ulong*)(_basePtr + off) = ts100ns;

        byte* dst = _basePtr + off + FrameHeaderSize;
        fixed (byte* src = nv12)
        {
            Buffer.MemoryCopy(src, dst, nv12.Length, nv12.Length);
        }

        Thread.MemoryBarrier();
        *(uint*)(_basePtr + 4) = nextIdx;          // read_idx
        *(uint*)(_basePtr + 8) = StateReady;       // state = READY
    }

    private static void ConvertBgr24ToNv12(Bitmap bmp, byte[] dstNv12, int width, int height)
    {
        var rect = new Rectangle(0, 0, width, height);
        var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        try
        {
            byte* scan0 = (byte*)data.Scan0;
            int stride = data.Stride;
            int yPlaneSize = width * height;

            fixed (byte* dstBase = dstNv12)
            {
                byte* yDst = dstBase;
                byte* uvDst = dstBase + yPlaneSize;

                for (int y = 0; y < height; y++)
                {
                    byte* row = scan0 + y * stride;
                    byte* yRow = yDst + y * width;
                    bool writeUv = (y & 1) == 0;
                    byte* uvRow = uvDst + (y >> 1) * width;

                    for (int x = 0; x < width; x++)
                    {
                        int px = x * 3;
                        int b = row[px];
                        int g = row[px + 1];
                        int r = row[px + 2];

                        // Studio BT.601 Y (16..235)
                        yRow[x] = (byte)(((66 * r + 129 * g + 25 * b + 128) >> 8) + 16);

                        if (writeUv && (x & 1) == 0)
                        {
                            uvRow[x] = (byte)(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
                            uvRow[x + 1] = (byte)(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
                        }
                    }
                }
            }
        }
        finally
        {
            bmp.UnlockBits(data);
        }
    }

    public object Stop()
    {
        Thread? worker;
        lock (_lock)
        {
            _running = false;
            worker = _worker;
            _worker = null;
        }
        _frameSignal.Set();
        if (worker != null && worker.IsAlive)
            worker.Join(1500);

        lock (_lock)
        {
            CleanupResourcesLocked();
            return GetStatus();
        }
    }

    private void CleanupResourcesLocked()
    {
        if (_basePtr != null)
        {
            try
            {
                *(uint*)(_basePtr + 8) = StateStopping;
                Thread.MemoryBarrier();
            }
            catch { }
            _accessor?.SafeMemoryMappedViewHandle.ReleasePointer();
            _basePtr = null;
        }
        _accessor?.Dispose();
        _accessor = null;
        _mmf?.Dispose();
        _mmf = null;
        _running = false;
    }

    private static uint Align32(uint size) => (size + 31u) & ~31u;

    public void Dispose()
    {
        Stop();
        _frameSignal.Dispose();
    }
}
