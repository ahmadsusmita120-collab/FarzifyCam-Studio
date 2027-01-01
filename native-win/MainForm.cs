using System.Drawing;
using System.Runtime.InteropServices;
using System.Text.Json;
using FarzifyCamStudio.Server;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace FarzifyCamStudio;

/// <summary>
/// Rock-solid Native Windows 11 Frameless Studio Window hosting official Microsoft WebView2.
/// Supports true Windows 11 Snap Layouts, DWM rounded corners, dark graphite border, native edge resize,
/// titlebar drag, silent local Mic/Camera permissions, and System Tray quick controls.
/// </summary>
public sealed class MainForm : Form
{
    private const int WmClose = 0x0010;
    private const int WmNcCalcSize = 0x0083;
    private const int WmNcHitTest = 0x0084;
    private const int WmNcLButtonDown = 0x00A1;
    private const int HtCaption = 2;
    private const int HtLeft = 10, HtRight = 11, HtTop = 12, HtTopLeft = 13, HtTopRight = 14,
                      HtBottom = 15, HtBottomLeft = 16, HtBottomRight = 17;
    private const int ResizeGrip = 8;

    private readonly StudioWebServer _server;
    private readonly WebView2 _webView;
    private readonly NativeBridge _bridge;
    private readonly NotifyIcon _trayIcon;

    private bool _isFullscreen;
    private FormWindowState _preFsState = FormWindowState.Normal;
    private Rectangle _preFsBounds;
    private int _exiting;

    public MainForm(StudioWebServer server)
    {
        _server = server;
        _bridge = new NativeBridge(this, server);

        Text = "Farzify Cam Studio";
        BackColor = Color.FromArgb(17, 17, 19);
        StartPosition = FormStartPosition.CenterScreen;
        var wa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1920, 1080);
        int initW = Math.Clamp((int)(wa.Width * 0.84), 1080, 1680);
        int initH = Math.Clamp((int)(wa.Height * 0.86), 720, 1020);
        Size = new Size(initW, initH);
        MinimumSize = new Size(880, 580);
        FormBorderStyle = FormBorderStyle.Sizable;
        ControlBox = false;
        DoubleBuffered = true;
        // 6px matte border outside WebView2 exposes all 8 native Win32 resize edges & corners!
        Padding = new Padding(6);

        var icoPath = Path.Combine(server.AppRoot, "assets", "farzify-cam.ico");
        if (File.Exists(icoPath))
        {
            Icon = new Icon(icoPath);
        }

        // System Tray quick access
        var trayMenu = new ContextMenuStrip();
        trayMenu.Items.Add("نمایش Farzify Cam Studio", null, (_, _) => BringToFrontClean());
        trayMenu.Items.Add("باز کردن پوشه ضبط‌ها", null, (_, _) => _server.Recorder.OpenFolder());
        trayMenu.Items.Add(new ToolStripSeparator());
        trayMenu.Items.Add("خروج", null, (_, _) => RequestCleanExit());

        _trayIcon = new NotifyIcon
        {
            Icon = Icon ?? SystemIcons.Application,
            Text = "Farzify Cam Studio — Wireless Cinema & 4K24",
            Visible = true,
            ContextMenuStrip = trayMenu,
        };
        _trayIcon.DoubleClick += (_, _) => BringToFrontClean();

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.FromArgb(11, 11, 12),
        };
        Controls.Add(_webView);

        Load += async (_, _) => await InitializeWebViewAsync();
        FormClosing += (_, _) => RequestCleanExit();
    }

    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        // Remove 5px resize padding when maximized or fullscreen so UI goes edge-to-edge
        var targetPad = (_isFullscreen || WindowState == FormWindowState.Maximized)
            ? Padding.Empty
            : new Padding(6);
        if (Padding != targetPad)
        {
            Padding = targetPad;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        ApplyDwmWindows11Chrome();
    }

    private void ApplyDwmWindows11Chrome()
    {
        try
        {
            int dark = 1;
            DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int)); // DWMWA_USE_IMMERSIVE_DARK_MODE
            int round = 2;
            DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int)); // DWMWA_WINDOW_CORNER_PREFERENCE = ROUND
            int border = 0x002C2A2A;
            DwmSetWindowAttribute(Handle, 34, ref border, sizeof(int)); // Matte graphite hairline border
        }
        catch { }
    }

    private async Task InitializeWebViewAsync()
    {
        try
        {
            var dataDir = Path.Combine(_server.AppRoot, ".webview2-data");
            Directory.CreateDirectory(dataDir);

            var envOpts = new CoreWebView2EnvironmentOptions(
                "--no-proxy-server --autoplay-policy=no-user-gesture-required --force_high_performance_gpu --enable-gpu-rasterization --enable-zero-copy --enable-accelerated-video-encode --enable-features=MediaFoundationD3D11VideoCapture,PlatformHEVCEncoderSupport --disable-features=HardwareMediaKeyHandling");
            var env = await CoreWebView2Environment.CreateAsync(null, dataDir, envOpts);
            await _webView.EnsureCoreWebView2Async(env);

            var core = _webView.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreDevToolsEnabled = Environment.GetCommandLineArgs().Contains("--debug");
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsSwipeNavigationEnabled = false;
            core.Settings.IsZoomControlEnabled = false;

            // Silently grant local Microphone & Camera permissions on 127.0.0.1 (UI thread safe!)
            core.PermissionRequested += (_, args) =>
            {
                if (args.Uri.StartsWith("http://127.0.0.1", StringComparison.OrdinalIgnoreCase) ||
                    args.Uri.StartsWith("http://localhost", StringComparison.OrdinalIgnoreCase))
                {
                    if (args.PermissionKind is CoreWebView2PermissionKind.Microphone
                        or CoreWebView2PermissionKind.Camera
                        or CoreWebView2PermissionKind.ClipboardRead)
                    {
                        args.State = CoreWebView2PermissionState.Allow;
                    }
                }
            };

            // Native Win32 drag-window & double-click maximize messages from titlebar
            core.WebMessageReceived += (_, args) =>
            {
                try
                {
                    using var doc = JsonDocument.Parse(args.WebMessageAsJson);
                    var type = doc.RootElement.TryGetProperty("type", out var t) ? t.GetString() : "";
                    if (type == "drag_window")
                    {
                        ReleaseCapture();
                        SendMessage(Handle, WmNcLButtonDown, HtCaption, 0);
                    }
                    else if (type == "toggle_maximize")
                    {
                        ToggleMaximize();
                    }
                    else if (type == "close_window")
                    {
                        RequestCleanExit();
                    }
                    else if (type == "resize_window" && WindowState == FormWindowState.Normal && !_isFullscreen)
                    {
                        int edge = doc.RootElement.TryGetProperty("edge", out var ep) && ep.TryGetInt32(out int eVal)
                            ? eVal : HtBottomRight;
                        if (edge >= HtLeft && edge <= HtBottomRight)
                        {
                            ReleaseCapture();
                            SendMessage(Handle, WmNcLButtonDown, edge, 0);
                        }
                    }
                }
                catch { }
            };

            // Expose native C# bridge + clean JS shim matching studio.js API
            core.AddHostObjectToScript("farzifyNative", _bridge);
            await core.AddScriptToExecuteOnDocumentCreatedAsync(BuildBridgeShimScript());

            core.Navigate($"http://127.0.0.1:{_server.ActiveHttpPort}/studio?desktop=1");
        }
        catch (Exception ex)
        {
            MessageBox.Show(
                $"خطا در راه‌اندازی WebView2:\n{ex.Message}\n\nلطفاً مطمئن شوید Microsoft Edge WebView2 Runtime روی ویندوز نصب است.",
                "Farzify Cam Studio",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
        }
    }

    private static string BuildBridgeShimScript() => """
(() => {
  const host = () => window.chrome && window.chrome.webview && window.chrome.webview.hostObjects && window.chrome.webview.hostObjects.farzifyNative;
  const parseJson = async (promise) => {
    const raw = await promise;
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    return raw;
  };

  window.pywebview = {
    api: {
      is_desktop_app: () => true,
      win_minimize: () => host()?.win_minimize(),
      win_toggle_maximize: () => parseJson(host()?.win_toggle_maximize()),
      win_toggle_fullscreen: () => parseJson(host()?.win_toggle_fullscreen()),
      win_toggle_on_top: () => parseJson(host()?.win_toggle_on_top()),
      win_close: () => {
        if (window.chrome && window.chrome.webview) {
          window.chrome.webview.postMessage({ type: 'close_window' });
          return true;
        }
        return host()?.win_close();
      },
      pick_recordings_folder: () => parseJson(host()?.pick_recordings_folder()),
      pick_lut_file: () => parseJson(host()?.pick_lut_file()),
      reveal_recording: (f) => parseJson(host()?.reveal_recording(String(f))),
      play_recording: (f) => parseJson(host()?.play_recording(String(f))),
      open_recordings_folder: () => host()?.open_recordings_folder(),
      run_firewall_setup: () => parseJson(host()?.run_firewall_setup()),
      install_ffmpeg_guided: () => parseJson(host()?.install_ffmpeg_guided()),
      load_app_config: () => parseJson(host()?.load_app_config()),
      save_app_config: (obj) => host()?.save_app_config(JSON.stringify(obj || {})),
      get_system_telemetry: () => parseJson(host()?.get_system_telemetry()),
    }
  };

  // Wire native Win32 titlebar drag + 8-edge smooth resize inside WebView2
  window.addEventListener('DOMContentLoaded', () => {
    const tb = document.querySelector('.pywebview-drag-region');
    if (tb && window.chrome && window.chrome.webview) {
      tb.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        if (e.target.closest('.no-drag, button, select, input, a')) return;
        window.chrome.webview.postMessage({ type: 'drag_window' });
      });
    }

    // Invisible 5px inner edge/corner resize handles for effortless Win32 resizing at any DPI
    if (window.chrome && window.chrome.webview && !document.getElementById('fz-resize-handles')) {
      const wrap = document.createElement('div');
      wrap.id = 'fz-resize-handles';
      const edges = [
        { edge: 10, css: 'left:0;top:8px;bottom:8px;width:5px;cursor:ew-resize;' },
        { edge: 11, css: 'right:0;top:8px;bottom:8px;width:5px;cursor:ew-resize;' },
        { edge: 12, css: 'top:0;left:8px;right:8px;height:4px;cursor:ns-resize;' },
        { edge: 15, css: 'bottom:0;left:8px;right:8px;height:5px;cursor:ns-resize;' },
        { edge: 13, css: 'left:0;top:0;width:10px;height:10px;cursor:nwse-resize;' },
        { edge: 14, css: 'right:0;top:0;width:10px;height:10px;cursor:nesw-resize;' },
        { edge: 16, css: 'left:0;bottom:0;width:10px;height:10px;cursor:nesw-resize;' },
        { edge: 17, css: 'right:0;bottom:0;width:10px;height:10px;cursor:nwse-resize;' },
      ];
      for (const item of edges) {
        const d = document.createElement('div');
        d.style.cssText = 'position:fixed;z-index:9999;background:transparent;' + item.css;
        d.addEventListener('mousedown', (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          window.chrome.webview.postMessage({ type: 'resize_window', edge: item.edge });
        });
        wrap.appendChild(d);
      }
      document.body.appendChild(wrap);
    }

    window.dispatchEvent(new Event('pywebviewready'));
  });
})();
""";

    public void RunOnUi(Action action)
    {
        if (InvokeRequired) Invoke(action);
        else action();
    }

    public void BeginOnUi(Action action)
    {
        if (IsDisposed || !IsHandleCreated) return;
        BeginInvoke(action);
    }

    public T RunOnUi<T>(Func<T> func)
    {
        return InvokeRequired ? (T)Invoke(func) : func();
    }

    public bool ToggleMaximize()
    {
        if (_isFullscreen) ToggleFullscreen();
        WindowState = WindowState == FormWindowState.Maximized
            ? FormWindowState.Normal
            : FormWindowState.Maximized;
        return WindowState == FormWindowState.Maximized;
    }

    public bool ToggleFullscreen()
    {
        if (!_isFullscreen)
        {
            _preFsState = WindowState;
            _preFsBounds = Bounds;
            WindowState = FormWindowState.Normal;
            FormBorderStyle = FormBorderStyle.None;
            Bounds = Screen.FromControl(this).Bounds;
            _isFullscreen = true;
        }
        else
        {
            FormBorderStyle = FormBorderStyle.Sizable;
            Bounds = _preFsBounds;
            WindowState = _preFsState;
            _isFullscreen = false;
            ApplyDwmWindows11Chrome();
        }
        return _isFullscreen;
    }

    public bool ToggleTopMost()
    {
        TopMost = !TopMost;
        return TopMost;
    }

    public void BringToFrontClean()
    {
        if (WindowState == FormWindowState.Minimized)
            WindowState = FormWindowState.Normal;
        Show();
        Activate();
    }

    public void RequestCleanExit()
    {
        if (Interlocked.Exchange(ref _exiting, 1) != 0) return;
        try { Hide(); } catch { }
        try
        {
            _trayIcon.Visible = false;
            _trayIcon.Dispose();
        }
        catch { }
        try { _server.VCam.Stop(); } catch { }
        try { _server.Signaling.Shutdown(); } catch { }
        // If a recording is actively saving/finalizing, give FFmpeg up to 8s to finish cleanly; otherwise exit in <=600ms!
        int shutdownBudgetMs = (_server.Recorder.IsActive || _server.Recorder.IsFinalizing) ? 8000 : 600;
        try { Task.Run(() => _server.ShutdownFast()).Wait(shutdownBudgetMs); } catch { }
        Environment.Exit(0);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WmClose)
        {
            RequestCleanExit();
            return;
        }
        if (m.Msg == WmNcCalcSize && m.WParam != IntPtr.Zero && !_isFullscreen)
        {
            // Keep clean client area up to window edges while preserving Windows 11 Snap & Resize
            if (WindowState == FormWindowState.Maximized)
            {
                var p = Marshal.PtrToStructure<NCCALCSIZE_PARAMS>(m.LParam);
                int pad = GetSystemMetrics(32) + GetSystemMetrics(92); // SM_CXSIZEFRAME + SM_CXPADDEDBORDER
                p.rgrc0.Left += pad;
                p.rgrc0.Top += pad;
                p.rgrc0.Right -= pad;
                p.rgrc0.Bottom -= pad;
                Marshal.StructureToPtr(p, m.LParam, false);
            }
            m.Result = IntPtr.Zero;
            return;
        }

        if (m.Msg == WmNcHitTest && !_isFullscreen && WindowState == FormWindowState.Normal)
        {
            int x = unchecked((short)(m.LParam.ToInt64() & 0xFFFF));
            int y = unchecked((short)((m.LParam.ToInt64() >> 16) & 0xFFFF));
            var pt = PointToClient(new Point(x, y));
            bool left = pt.X <= ResizeGrip;
            bool right = pt.X >= ClientSize.Width - ResizeGrip;
            bool top = pt.Y <= ResizeGrip;
            bool bottom = pt.Y >= ClientSize.Height - ResizeGrip;

            if (top && left) { m.Result = (IntPtr)HtTopLeft; return; }
            if (top && right) { m.Result = (IntPtr)HtTopRight; return; }
            if (bottom && left) { m.Result = (IntPtr)HtBottomLeft; return; }
            if (bottom && right) { m.Result = (IntPtr)HtBottomRight; return; }
            if (left) { m.Result = (IntPtr)HtLeft; return; }
            if (right) { m.Result = (IntPtr)HtRight; return; }
            if (top) { m.Result = (IntPtr)HtTop; return; }
            if (bottom) { m.Result = (IntPtr)HtBottom; return; }
        }

        base.WndProc(ref m);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct NCCALCSIZE_PARAMS
    {
        public RECT rgrc0, rgrc1, rgrc2;
        public IntPtr lppos;
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    [DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, int msg, int wParam, int lParam);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);
}
