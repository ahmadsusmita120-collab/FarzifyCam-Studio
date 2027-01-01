using System.Runtime.InteropServices;
using System.Text.Json;
using FarzifyCamStudio.Server;

namespace FarzifyCamStudio;

/// <summary>
/// COM-visible native bridge exposed to WebView2 JS at `window.chrome.webview.hostObjects.farzifyNative`.
/// Every WinForms UI operation is strictly marshaled onto the STA UI thread (zero cross-thread hangs!).
/// </summary>
[ClassInterface(ClassInterfaceType.AutoDual)]
[ComVisible(true)]
public sealed class NativeBridge
{
    private readonly MainForm _form;
    private readonly StudioWebServer _server;
    private readonly string _configPath;

    public NativeBridge(MainForm form, StudioWebServer server)
    {
        _form = form;
        _server = server;
        _configPath = Path.Combine(server.AppRoot, "config.json");
    }

    public bool is_desktop_app() => true;

    public bool win_minimize()
    {
        _form.RunOnUi(() => _form.WindowState = FormWindowState.Minimized);
        return true;
    }

    public string win_toggle_maximize()
    {
        bool maximized = _form.RunOnUi(() => _form.ToggleMaximize());
        return JsonSerializer.Serialize(new { maximized });
    }

    public string win_toggle_fullscreen()
    {
        bool fullscreen = _form.RunOnUi(() => _form.ToggleFullscreen());
        return JsonSerializer.Serialize(new { fullscreen });
    }

    public string win_toggle_on_top()
    {
        bool onTop = _form.RunOnUi(() => _form.ToggleTopMost());
        return JsonSerializer.Serialize(new { on_top = onTop });
    }

    public bool win_close()
    {
        // Always post asynchronously so WebView2 COM call returns cleanly before Close() tears down WebView2!
        _form.BeginOnUi(() => _form.RequestCleanExit());
        return true;
    }

    public string pick_recordings_folder()
    {
        return _form.RunOnUi(() =>
        {
            using var dlg = new FolderBrowserDialog
            {
                Description = "انتخاب پوشه ذخیره ویدیوهای Farzify Cam Studio",
                InitialDirectory = _server.Recorder.RecordingsDir,
                UseDescriptionForTitle = true,
            };
            if (dlg.ShowDialog(_form) == DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
            {
                var dir = _server.Recorder.SetOutputDir(dlg.SelectedPath);
                return JsonSerializer.Serialize(new
                {
                    ok = true,
                    output_dir = dir,
                    recordings = _server.Recorder.ListRecordings().Select(r => new
                    {
                        filename = r.Filename,
                        path = r.Path,
                        size_mb = r.SizeMb,
                        created_at = r.CreatedAt,
                    }),
                });
            }
            return JsonSerializer.Serialize(new { ok = false, cancelled = true });
        });
    }

    public string pick_lut_file()
    {
        return _form.RunOnUi(() =>
        {
            using var dlg = new OpenFileDialog
            {
                Title = "انتخاب فایل 3D LUT استاندارد (.cube)",
                InitialDirectory = _server.Luts.LutsDir,
                Filter = "3D LUT Files (*.cube)|*.cube|All Files (*.*)|*.*",
                Multiselect = false,
            };
            if (dlg.ShowDialog(_form) == DialogResult.OK && File.Exists(dlg.FileName))
            {
                try
                {
                    var imported = _server.Luts.ImportFromPath(dlg.FileName);
                    return JsonSerializer.Serialize(new
                    {
                        ok = true,
                        lut = new
                        {
                            id = imported.Id,
                            name = imported.Name,
                            url = imported.Url,
                            size_kb = imported.SizeKb,
                        },
                    });
                }
                catch (Exception ex)
                {
                    return JsonSerializer.Serialize(new { ok = false, error = ex.Message });
                }
            }
            return JsonSerializer.Serialize(new { ok = false, cancelled = true });
        });
    }

    public string reveal_recording(string filename)
    {
        bool ok = _server.Recorder.RevealRecording(filename);
        return JsonSerializer.Serialize(new { ok });
    }

    public string play_recording(string filename)
    {
        bool ok = _server.Recorder.PlayRecording(filename);
        return JsonSerializer.Serialize(new { ok });
    }

    public bool open_recordings_folder() => _server.Recorder.OpenFolder();

    public string run_firewall_setup()
    {
        bool ok = _server.SystemInfo.RunFirewallSetup(_server.AppRoot);
        return JsonSerializer.Serialize(new { ok });
    }

    public string install_ffmpeg_guided()
    {
        bool ok = _server.SystemInfo.InstallFfmpegGuided();
        return JsonSerializer.Serialize(new { ok });
    }

    public string load_app_config()
    {
        try
        {
            if (File.Exists(_configPath))
                return File.ReadAllText(_configPath);
        }
        catch { }
        return "{}";
    }

    public bool save_app_config(string jsonText)
    {
        try
        {
            File.WriteAllText(_configPath, jsonText);
            return true;
        }
        catch { return false; }
    }

    public string get_system_telemetry()
    {
        return JsonSerializer.Serialize(_server.SystemInfo.GetTelemetry(_server.Recorder.RecordingsDir));
    }
}
