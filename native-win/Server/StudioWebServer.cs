using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using FarzifyCamStudio.Services;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;

namespace FarzifyCamStudio.Server;

/// <summary>
/// Embedded ASP.NET Core Kestrel dual-protocol server (HTTP:18080 for desktop/setup + HTTPS:8443 for iPhone/Android PWA).
/// Runs completely inside FarzifyCamStudio.exe — zero Python, zero external server process.
/// </summary>
public sealed class StudioWebServer : IAsyncDisposable
{
    public const int HttpPort = 18080;
    public const int HttpsPort = 8443;

    public int ActiveHttpPort { get; private set; } = HttpPort;
    public int ActiveHttpsPort { get; private set; } = HttpsPort;

    public string AppRoot { get; }
    public string StaticDir { get; }
    public CertService Certs { get; }
    public SignalingService Signaling { get; }
    public LutService Luts { get; }
    public ObsVirtualCamService VCam { get; }
    public RecorderService Recorder { get; }
    public SystemService SystemInfo { get; }

    private string? _selectedIp;
    private WebApplication? _webApp;
    private CancellationTokenSource? _cts;

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
        PropertyNameCaseInsensitive = true,
    };

    public StudioWebServer(string appRoot)
    {
        AppRoot = appRoot;
        StaticDir = Path.Combine(appRoot, "static");
        Certs = new CertService(Path.Combine(appRoot, "certs"));
        Signaling = new SignalingService();
        Luts = new LutService(Path.Combine(appRoot, "luts"));
        VCam = new ObsVirtualCamService();
        Recorder = new RecorderService(Path.Combine(appRoot, "Recordings"));
        SystemInfo = new SystemService();
    }

    private static bool IsPortCompletelyFree(int port)
    {
        try
        {
            using var l1 = new TcpListener(IPAddress.Loopback, port);
            l1.Server.ExclusiveAddressUse = true;
            l1.Start();
            l1.Stop();
            using var l2 = new TcpListener(IPAddress.Any, port);
            l2.Server.ExclusiveAddressUse = true;
            l2.Start();
            l2.Stop();
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static int FindAvailablePort(int preferred, int maxScan = 30)
    {
        for (int p = preferred; p < preferred + maxScan; p++)
        {
            if (IsPortCompletelyFree(p)) return p;
        }
        return preferred;
    }

    public async Task StartAsync()
    {
        ActiveHttpPort = FindAvailablePort(HttpPort);
        ActiveHttpsPort = FindAvailablePort(HttpsPort);

        var ifaces = NetworkService.DiscoverInterfaces();
        var serverCert = Certs.EnsureServerCertificate(ifaces.Select(i => i.Ip));
        _selectedIp = NetworkService.GetPrimaryLanIp(ifaces);

        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            ContentRootPath = AppRoot,
            WebRootPath = StaticDir,
        });

        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(k =>
        {
            k.Limits.MaxRequestBodySize = 32 * 1024 * 1024;
            k.Listen(IPAddress.Any, ActiveHttpPort);
            k.Listen(IPAddress.Any, ActiveHttpsPort, lo =>
            {
                lo.UseHttps(https =>
                {
                    https.ServerCertificateSelector = (_, _) => Certs.CurrentServerCertificate ?? serverCert;
                });
            });
        });

        var app = builder.Build();
        app.UseWebSockets(new WebSocketOptions
        {
            KeepAliveInterval = TimeSpan.FromSeconds(25),
        });

        // Allow local LAN cross-origin requests seamlessly
        app.Use(async (ctx, next) =>
        {
            ctx.Response.Headers["Access-Control-Allow-Origin"] = "*";
            ctx.Response.Headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS";
            ctx.Response.Headers["Access-Control-Allow-Headers"] = "Content-Type";
            if (HttpMethods.IsOptions(ctx.Request.Method))
            {
                ctx.Response.StatusCode = 204;
                return;
            }
            await next();
        });

        // Custom MIME types for MediaPipe WASM, .mjs, .tflite, .task, .cube, .woff2
        var contentTypes = new FileExtensionContentTypeProvider();
        contentTypes.Mappings[".mjs"] = "application/javascript";
        contentTypes.Mappings[".wasm"] = "application/wasm";
        contentTypes.Mappings[".tflite"] = "application/octet-stream";
        contentTypes.Mappings[".task"] = "application/octet-stream";
        contentTypes.Mappings[".cube"] = "text/plain; charset=utf-8";
        contentTypes.Mappings[".woff2"] = "font/woff2";
        contentTypes.Mappings[".webmanifest"] = "application/manifest+json";

        app.UseStaticFiles(new StaticFileOptions
        {
            FileProvider = new PhysicalFileProvider(StaticDir),
            RequestPath = "/static",
            ContentTypeProvider = contentTypes,
            OnPrepareResponse = ctx =>
            {
                var ext = Path.GetExtension(ctx.File.Name).ToLowerInvariant();
                if (ext is ".js" or ".mjs" or ".css" or ".html" or ".json")
                {
                    ctx.Context.Response.Headers["Cache-Control"] = "no-store, no-cache, must-revalidate";
                    ctx.Context.Response.Headers["Pragma"] = "no-cache";
                }
            },
        });

        app.UseStaticFiles(new StaticFileOptions
        {
            FileProvider = new PhysicalFileProvider(Luts.LutsDir),
            RequestPath = "/luts",
            ContentTypeProvider = contentTypes,
        });

        MapRoutes(app);

        _cts = new CancellationTokenSource();
        _webApp = app;
        await app.StartAsync(_cts.Token);
    }

    private void MapRoutes(WebApplication app)
    {
        // --- Pages & PWA Entrypoints (never stale-cached in WebView2 or iOS Safari!) ---
        app.MapGet("/", () => Results.Redirect("/studio"));
        app.MapGet("/studio", (HttpContext ctx) =>
        {
            ctx.Response.Headers["Cache-Control"] = "no-store, no-cache, must-revalidate";
            return Results.File(Path.Combine(StaticDir, "studio", "index.html"), "text/html; charset=utf-8");
        });
        app.MapGet("/cam", (HttpContext ctx) =>
        {
            ctx.Response.Headers["Cache-Control"] = "no-store, no-cache, must-revalidate";
            return Results.File(Path.Combine(StaticDir, "cam", "index.html"), "text/html; charset=utf-8");
        });
        app.MapGet("/setup", (HttpContext ctx) =>
        {
            ctx.Response.Headers["Cache-Control"] = "no-store, no-cache, must-revalidate";
            return Results.File(Path.Combine(StaticDir, "cam", "setup.html"), "text/html; charset=utf-8");
        });
        app.MapGet("/cam/manifest.json", () => Results.File(Path.Combine(StaticDir, "cam", "manifest.json"), "application/manifest+json"));
        app.MapGet("/cam/sw.js", () => Results.File(Path.Combine(StaticDir, "cam", "sw.js"), "application/javascript; charset=utf-8"));

        // --- Certificates & Apple iOS Profile ---
        app.MapGet("/certs/farzify-ca.mobileconfig", () =>
        {
            var data = Certs.BuildIosMobileConfig();
            return Results.File(data, "application/x-apple-aspen-config", "FarzifyCam-CA.mobileconfig");
        });

        app.MapGet("/certs/farzify-ca.crt", () =>
        {
            Certs.EnsureServerCertificate(NetworkService.DiscoverInterfaces().Select(i => i.Ip));
            return Results.File(Certs.CaCertPath, "application/x-x509-ca-cert", "FarzifyCam-RootCA.crt");
        });

        // --- Health & System State & QR Pairing ---
        app.MapGet("/api/health", () => Results.Json(new
        {
            ok = true,
            brand = "Farzify Cam Studio",
            version = "2.0.0",
            engine = "csharp-net8",
            http_port = ActiveHttpPort,
            https_port = ActiveHttpsPort,
        }));

        app.MapGet("/api/state", (string? ip, string? room) =>
        {
            var r = string.IsNullOrWhiteSpace(room) ? "main" : room.Trim();
            var ifaces = NetworkService.DiscoverInterfaces();
            Certs.EnsureServerCertificate(ifaces.Select(i => i.Ip));
            if (!string.IsNullOrWhiteSpace(ip) && ifaces.Any(i => i.Ip == ip))
                _selectedIp = ip;
            if (string.IsNullOrWhiteSpace(_selectedIp) || !ifaces.Any(i => i.Ip == _selectedIp))
                _selectedIp = NetworkService.GetPrimaryLanIp(ifaces);

            string activeIp = _selectedIp!;
            string camUrl = $"https://{activeIp}:{ActiveHttpsPort}/cam?room={Uri.EscapeDataString(r)}";
            string setupUrl = $"http://{activeIp}:{ActiveHttpPort}/setup?room={Uri.EscapeDataString(r)}";
            string cleanUrl = $"http://127.0.0.1:{ActiveHttpPort}/studio?mode=clean&room={Uri.EscapeDataString(r)}";

            return Results.Json(new
            {
                brand = "Farzify Cam Studio",
                version = "2.0.0",
                engine = "csharp-net8",
                room = r,
                http_port = ActiveHttpPort,
                https_port = ActiveHttpsPort,
                selected_ip = activeIp,
                interfaces = ifaces.Select(i => new { name = i.Name, ip = i.Ip, kind = i.Kind, recommended = i.Recommended }),
                cam_url = camUrl,
                setup_url = setupUrl,
                studio_clean_url = cleanUrl,
                qr_cam = NetworkService.MakeQrDataUrl(camUrl),
                qr_setup = NetworkService.MakeQrDataUrl(setupUrl),
                vcam = VCam.GetStatus(),
                recording = Recorder.GetStatus(),
                recordings = Recorder.ListRecordings().Select(MapRec),
                prerequisites = SystemInfo.GetPrerequisites(Recorder, VCam),
            });
        });

        app.MapGet("/api/system/telemetry", () => Results.Json(SystemInfo.GetTelemetry(Recorder.RecordingsDir)));
        app.MapGet("/api/system/prerequisites", () =>
        {
            Recorder.RefreshFfmpeg();
            return Results.Json(SystemInfo.GetPrerequisites(Recorder, VCam));
        });

        // --- WebRTC Signaling (HTTPS REST Long-Polling — Zero iOS Safari WSS self-signed issues!) ---
        app.MapPost("/api/signal/send", async (HttpContext ctx) =>
        {
            JsonDocument doc;
            try { doc = await JsonDocument.ParseAsync(ctx.Request.Body); }
            catch { return Results.BadRequest(new { ok = false, error = "Invalid JSON payload." }); }
            using var _ = doc;
            var root = doc.RootElement;
            string room = root.TryGetProperty("room", out var p) ? p.GetString() ?? "main" : "main";
            string sender = root.TryGetProperty("sender", out p) ? p.GetString() ?? "" : "";
            string target = root.TryGetProperty("target", out p) ? p.GetString() ?? "" : "";
            string type = root.TryGetProperty("type", out p) ? p.GetString() ?? "" : "";
            var payload = root.TryGetProperty("payload", out p) ? p : JsonDocument.Parse("{}").RootElement;

            var signalRoom = Signaling.GetRoom(room);
            var msg = signalRoom.Push(sender, target, type, payload);

            // Smart VPN-Bypass LAN ICE Helper:
            // If iPhone has a VPN (198.18.x.x / 100.64.x.x / 172.19.x.x), Safari often only advertises
            // its fake-IP TUN address. Synthesize a companion ICE candidate with the real LAN IP observed on TCP!
            if (sender == "phone" && type == "ice" &&
                payload.ValueKind == JsonValueKind.Object &&
                payload.TryGetProperty("candidate", out var candEl))
            {
                var candStr = candEl.GetString() ?? "";
                var remoteIp = ctx.Connection.RemoteIpAddress?.MapToIPv4().ToString() ?? "";
                if (!string.IsNullOrEmpty(remoteIp) &&
                    (remoteIp.StartsWith("192.168.") || remoteIp.StartsWith("10.") || remoteIp.StartsWith("172.20.10.")) &&
                    !candStr.Contains($" {remoteIp} ", StringComparison.Ordinal))
                {
                    var parts = candStr.Split(' ');
                    if (parts.Length >= 8 && (parts[4].StartsWith("198.18.") || parts[4].StartsWith("100.64.") || parts[4].EndsWith(".local")))
                    {
                        parts[4] = remoteIp;
                        var rewritten = string.Join(' ', parts);
                        var dict = new Dictionary<string, object?>
                        {
                            ["candidate"] = rewritten,
                            ["sdpMid"] = payload.TryGetProperty("sdpMid", out var sm) ? sm.GetString() : "0",
                            ["sdpMLineIndex"] = payload.TryGetProperty("sdpMLineIndex", out var idx) && idx.TryGetInt32(out int iv) ? iv : 0,
                        };
                        using var synDoc = JsonDocument.Parse(JsonSerializer.Serialize(dict));
                        signalRoom.Push(sender, target, type, synDoc.RootElement);
                    }
                }
            }

            return Results.Json(new { ok = true, seq = msg.Seq });
        });

        app.MapGet("/api/signal/poll", async (HttpContext ctx, string? room, string? client, int since = 0, double timeout = 12.0) =>
        {
            var r = Signaling.GetRoom(room);
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(
                ctx.RequestAborted, _cts?.Token ?? CancellationToken.None);
            var (msgs, nextSeq) = await r.PollAsync(client ?? "phone", since, timeout, linked.Token);
            return Results.Json(new
            {
                messages = msgs.Select(m => new
                {
                    seq = m.Seq,
                    sender = m.Sender,
                    target = m.Target,
                    type = m.Type,
                    payload = m.Payload,
                    ts = m.Ts,
                }),
                next_seq = nextSeq,
            });
        });

        app.MapPost("/api/signal/reset", async (HttpContext ctx) =>
        {
            JsonDocument doc;
            try { doc = await JsonDocument.ParseAsync(ctx.Request.Body); }
            catch { return Results.BadRequest(new { ok = false, error = "Invalid JSON payload." }); }
            using var _ = doc;
            var root = doc.RootElement;
            string room = root.TryGetProperty("room", out var p) ? p.GetString() ?? "main" : "main";
            string sender = root.TryGetProperty("sender", out p) ? p.GetString() ?? "phone" : "phone";
            int seq = Signaling.GetRoom(room).ClearForReconnect(sender);
            return Results.Json(new { ok = true, seq });
        });

        // --- 3D LUTs (.cube) ---
        app.MapGet("/api/luts", () => Results.Json(new
        {
            luts = Luts.ListLuts().Select(l => new { id = l.Id, name = l.Name, url = l.Url, size_kb = l.SizeKb }),
        }));

        app.MapPost("/api/luts/upload", async (HttpContext ctx) =>
        {
            if (!ctx.Request.HasFormContentType) return Results.BadRequest("Expected multipart form.");
            var form = await ctx.Request.ReadFormAsync();
            var file = form.Files.GetFile("file");
            if (file == null || !file.FileName.EndsWith(".cube", StringComparison.OrdinalIgnoreCase))
                return Results.BadRequest("Only .cube 3D LUT files are supported.");
            if (file.Length > 25 * 1024 * 1024)
                return Results.BadRequest("LUT exceeds 25MB limit.");

            using var ms = new MemoryStream();
            await file.CopyToAsync(ms);
            var saved = Luts.SaveUploadedLut(file.FileName, ms.ToArray());
            return Results.Json(new
            {
                ok = true,
                lut = new { id = saved.Id, name = saved.Name, url = saved.Url, size_kb = saved.SizeKb },
            });
        });

        // --- OBS Virtual Camera ---
        app.MapGet("/api/vcam/status", () => Results.Json(VCam.GetStatus()));
        app.MapPost("/api/vcam/start", async (HttpContext ctx) =>
        {
            int w = 1920, h = 1080, fps = 30;
            try
            {
                using var doc = await JsonDocument.ParseAsync(ctx.Request.Body);
                var r = doc.RootElement;
                if (r.TryGetProperty("width", out var p) && p.TryGetInt32(out int pw)) w = pw;
                if (r.TryGetProperty("height", out p) && p.TryGetInt32(out int ph)) h = ph;
                if (r.TryGetProperty("fps", out p) && p.TryGetInt32(out int pf)) fps = pf;
            }
            catch { }
            return Results.Json(VCam.Start(w, h, fps));
        });
        app.MapPost("/api/vcam/stop", () => Results.Json(VCam.Stop()));

        app.Map("/ws/vcam", async (HttpContext ctx) =>
        {
            if (!ctx.WebSockets.IsWebSocketRequest) { ctx.Response.StatusCode = 400; return; }
            using var ws = await ctx.WebSockets.AcceptWebSocketAsync();
            var buf = new byte[256 * 1024];
            using var ms = new MemoryStream();
            try
            {
                while (ws.State == WebSocketState.Open)
                {
                    ms.SetLength(0);
                    WebSocketReceiveResult res;
                    do
                    {
                        res = await ws.ReceiveAsync(buf, ctx.RequestAborted);
                        if (res.MessageType == WebSocketMessageType.Close) return;
                        if (res.Count > 0) ms.Write(buf, 0, res.Count);
                    } while (!res.EndOfMessage);

                    if (res.MessageType == WebSocketMessageType.Binary && ms.Length > 0)
                        VCam.PushEncodedFrame(ms.ToArray());
                }
            }
            catch { }
        });

        // --- Recordings API + Streaming WebSocket ---
        app.MapGet("/api/recordings", () => Results.Json(new
        {
            output_dir = Recorder.RecordingsDir,
            status = Recorder.GetStatus(),
            recordings = Recorder.ListRecordings().Select(MapRec),
        }));

        app.MapPost("/api/recordings/folder", async (HttpContext ctx) =>
        {
            try
            {
                using var doc = await JsonDocument.ParseAsync(ctx.Request.Body);
                string folder = doc.RootElement.TryGetProperty("folder", out var p) ? p.GetString() ?? "" : "";
                if (string.IsNullOrWhiteSpace(folder))
                    return Results.BadRequest(new { ok = false, error = "مسیر پوشه معتبر نیست." });
                var dir = Recorder.SetOutputDir(folder);
                return Results.Json(new { ok = true, output_dir = dir, recordings = Recorder.ListRecordings().Select(MapRec) });
            }
            catch (Exception ex)
            {
                return Results.Json(new { ok = false, error = $"امکان استفاده از این مسیر نیست: {ex.Message}" });
            }
        });

        app.MapPost("/api/recordings/open-folder", () => Results.Json(new { ok = Recorder.OpenFolder(), output_dir = Recorder.RecordingsDir }));
        app.MapPost("/api/recordings/reveal/{filename}", (string filename) => Results.Json(new { ok = Recorder.RevealRecording(filename) }));
        app.MapPost("/api/recordings/play/{filename}", (string filename) => Results.Json(new { ok = Recorder.PlayRecording(filename) }));
        app.MapDelete("/api/recordings/{filename}", (string filename) =>
            Recorder.DeleteRecording(filename) ? Results.Json(new { ok = true }) : Results.NotFound());

        app.Map("/ws/record", async (HttpContext ctx) =>
        {
            if (!ctx.WebSockets.IsWebSocketRequest) { ctx.Response.StatusCode = 400; return; }
            using var ws = await ctx.WebSockets.AcceptWebSocketAsync();
            var buf = new byte[512 * 1024];
            using var ms = new MemoryStream();
            bool started = false;

            async Task SendJsonAsync(object obj)
            {
                if (ws.State != WebSocketState.Open) return;
                var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(obj));
                await ws.SendAsync(bytes, WebSocketMessageType.Text, true, CancellationToken.None);
            }

            try
            {
                while (ws.State == WebSocketState.Open)
                {
                    ms.SetLength(0);
                    WebSocketReceiveResult res;
                    do
                    {
                        res = await ws.ReceiveAsync(buf, ctx.RequestAborted);
                        if (res.MessageType == WebSocketMessageType.Close) goto done;
                        if (res.Count > 0) ms.Write(buf, 0, res.Count);
                    } while (!res.EndOfMessage);

                    if (res.MessageType == WebSocketMessageType.Text)
                    {
                        using var doc = JsonDocument.Parse(ms.ToArray());
                        var action = doc.RootElement.TryGetProperty("action", out var a) ? a.GetString() : "";
                        if (action == "start")
                        {
                            var cfg = doc.RootElement.TryGetProperty("config", out var c)
                                ? c : JsonDocument.Parse("{}").RootElement;
                            var st = Recorder.Start(cfg);
                            started = Recorder.IsActive;
                            if (started)
                                await SendJsonAsync(new { @event = "started", status = st });
                            else
                                await SendJsonAsync(new { @event = "error", error = "امکان شروع ضبط در پوشه انتخاب‌شده وجود ندارد.", status = st });
                        }
                        else if (action == "stop")
                        {
                            await SendJsonAsync(new { @event = "finalizing" });
                            var result = await Task.Run(() => Recorder.Finish());
                            started = false;
                            await SendJsonAsync(new
                            {
                                @event = "finished",
                                result,
                                recordings = Recorder.ListRecordings().Select(MapRec),
                            });
                        }
                    }
                    else if (res.MessageType == WebSocketMessageType.Binary && ms.Length > 0)
                    {
                        var (mbWritten, durSec, chunks) = Recorder.WriteChunk(ms.GetBuffer(), (int)ms.Length);
                        await SendJsonAsync(new
                        {
                            @event = "progress",
                            mb_written = mbWritten,
                            duration_sec = durSec,
                            chunks,
                        });
                    }
                }
            }
            catch { }
            done:
            if (started)
            {
                await Task.Run(() => Recorder.Finish());
            }
        });
    }

    private static object MapRec(RecordingItemDto r) => new
    {
        filename = r.Filename,
        path = r.Path,
        size_mb = r.SizeMb,
        created_at = r.CreatedAt,
    };

    public void ShutdownFast()
    {
        try { _cts?.Cancel(); } catch { }
        try { Signaling.Shutdown(); } catch { }
        try { VCam.Dispose(); } catch { }
        try { Recorder.FlushAndWaitOnExit(6000); } catch { }
        if (_webApp != null)
        {
            try
            {
                using var stopCts = new CancellationTokenSource(TimeSpan.FromMilliseconds(700));
                _webApp.StopAsync(stopCts.Token).GetAwaiter().GetResult();
            }
            catch { }
        }
    }

    public async ValueTask DisposeAsync()
    {
        try { _cts?.Cancel(); } catch { }
        try { Signaling.Shutdown(); } catch { }
        try { VCam.Dispose(); } catch { }
        if (_webApp != null)
        {
            try
            {
                using var stopCts = new CancellationTokenSource(TimeSpan.FromMilliseconds(800));
                await _webApp.StopAsync(stopCts.Token).ConfigureAwait(false);
            }
            catch { }
        }
        _cts?.Dispose();
    }
}
