using System.Diagnostics;
using System.Runtime.InteropServices;
using FarzifyCamStudio.Server;

namespace FarzifyCamStudio;

internal static class Program
{
    private const int SwRestore = 9;

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindow(string? lpClassName, string lpWindowName);

    [STAThread]
    private static void Main(string[] args)
    {
        const string mutexName = "Global\\FarzifyCamStudio_SingleInstance_v2";
        var singleInstance = new Mutex(true, mutexName, out bool isFirst);
        if (!isFirst)
        {
            // Check existing instance: find real "Farzify Cam Studio" window (avoid Windows IME overlay handles!).
            // If found, restore & bring to front cleanly; otherwise clear any zombie background process!
            int selfPid = Environment.ProcessId;
            bool broughtToFront = false;
            var realHwnd = FindWindow(null, "Farzify Cam Studio");
            if (realHwnd != IntPtr.Zero)
            {
                ShowWindow(realHwnd, SwRestore);
                SetForegroundWindow(realHwnd);
                broughtToFront = true;
            }
            else
            {
                foreach (var proc in Process.GetProcessesByName("FarzifyCamStudio"))
                {
                    if (proc.Id == selfPid) continue;
                    try
                    {
                        proc.Kill(entireProcessTree: true);
                        proc.WaitForExit(1500);
                    }
                    catch { }
                }
            }

            if (broughtToFront)
            {
                singleInstance.Dispose();
                return;
            }

            // Re-acquire mutex after clearing any zombie background process
            singleInstance.Dispose();
            singleInstance = new Mutex(true, mutexName, out isFirst);
            if (!isFirst)
            {
                singleInstance.Dispose();
                return;
            }
        }

        try { SetCurrentProcessExplicitAppUserModelID("Farzify.CamStudio.Native.2"); } catch { }

        ApplicationConfiguration.Initialize();

        string appRoot = ResolveAppRoot();
        var server = new StudioWebServer(appRoot);

        try
        {
            server.StartAsync().GetAwaiter().GetResult();
        }
        catch (Exception ex)
        {
            MessageBox.Show(
                $"خطا در راه‌اندازی سرور داخلی شبکه محلی:\n{ex.Message}",
                "Farzify Cam Studio",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            try { singleInstance.ReleaseMutex(); } catch { }
            singleInstance.Dispose();
            Environment.Exit(1);
            return;
        }

        try
        {
            // Intentionally avoid `using var mainForm` so mainForm.Dispose() -> WebView2.Dispose()
            // cannot deadlock the STA thread when active mic/WebRTC streams are open on close!
            var mainForm = new MainForm(server);
            Application.Run(mainForm);
        }
        finally
        {
            // Fast non-blocking shutdown on threadpool (max 700ms) + immediate clean process exit!
            // Guarantees FarzifyCamStudio.exe NEVER lingers in Task Manager after clicking X!
            try { Task.Run(() => server.ShutdownFast()).Wait(700); } catch { }
            try { singleInstance.ReleaseMutex(); } catch { }
            try { singleInstance.Dispose(); } catch { }
            Environment.Exit(0);
        }
    }

    private static string ResolveAppRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (int i = 0; i < 6 && dir != null; i++)
        {
            if (Directory.Exists(Path.Combine(dir.FullName, "static")))
                return dir.FullName;
            dir = dir.Parent;
        }
        return AppContext.BaseDirectory;
    }
}
