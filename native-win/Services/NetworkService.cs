using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using QRCoder;

namespace FarzifyCamStudio.Services;

public sealed class NetworkInterfaceDto
{
    public string Name { get; set; } = "";
    public string Ip { get; set; } = "";
    public string Kind { get; set; } = "lan"; // lan, usb, virtual, vpn
    public bool Recommended { get; set; }
}

public static class NetworkService
{
    private static readonly string[] VpnKeywords =
        { "vpn", "expressvpn", "nord", "wintun", "wireguard", "tailscale", "zerotier" };

    private static readonly string[] VirtualKeywords =
        { "wsl", "vethernet", "hyper-v", "vmware", "virtualbox", "docker", "loopback", "tap-", "tun", "hamachi", "radmin" };

    public static List<NetworkInterfaceDto> DiscoverInterfaces()
    {
        var list = new List<NetworkInterfaceDto>();
        foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (nic.OperationalStatus != OperationalStatus.Up) continue;
            if (nic.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;

            var props = nic.GetIPProperties();
            foreach (var ua in props.UnicastAddresses)
            {
                if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                var ip = ua.Address.ToString();
                if (IPAddress.IsLoopback(ua.Address) || ip.StartsWith("169.254.", StringComparison.Ordinal))
                    continue;

                var lower = $"{nic.Name} {nic.Description}".ToLowerInvariant();
                string kind;
                if (lower.Contains("apple mobile device") ||
                    lower.Contains("remote ndis") ||
                    lower.Contains("rndis") ||
                    lower.Contains("samsung mobile usb") ||
                    lower.Contains("android") ||
                    ip.StartsWith("172.20.10.", StringComparison.Ordinal) ||
                    ip.StartsWith("192.168.42.", StringComparison.Ordinal))
                    kind = "usb";
                else if (VpnKeywords.Any(k => lower.Contains(k)) || ip.StartsWith("100.64.", StringComparison.Ordinal))
                    kind = "vpn";
                else if (VirtualKeywords.Any(k => lower.Contains(k)))
                    kind = "virtual";
                else
                    kind = "lan";

                list.Add(new NetworkInterfaceDto
                {
                    Name = nic.Name,
                    Ip = ip,
                    Kind = kind,
                });
            }
        }

        // Prefer direct USB cable tether (0ms Wi-Fi jitter, Camo-grade instant!) whenever plugged in, then LAN Wi-Fi
        int RankKind(string k) => k switch { "usb" => 0, "lan" => 1, "virtual" => 2, "vpn" => 3, _ => 9 };

        list.Sort((a, b) =>
        {
            int c = RankKind(a.Kind).CompareTo(RankKind(b.Kind));
            if (c != 0) return c;
            int a192 = a.Ip.StartsWith("192.168.", StringComparison.Ordinal) ? 0 : 1;
            int b192 = b.Ip.StartsWith("192.168.", StringComparison.Ordinal) ? 0 : 1;
            c = a192.CompareTo(b192);
            if (c != 0) return c;
            return string.Compare(a.Name, b.Name, StringComparison.OrdinalIgnoreCase);
        });

        var best = list.FirstOrDefault(x => x.Kind is "lan" or "usb");
        if (best != null) best.Recommended = true;

        if (list.Count == 0)
        {
            list.Add(new NetworkInterfaceDto { Name = "Localhost", Ip = "127.0.0.1", Kind = "lan", Recommended = true });
        }

        return list;
    }

    public static string GetPrimaryLanIp(List<NetworkInterfaceDto>? ifaces = null)
    {
        ifaces ??= DiscoverInterfaces();
        return ifaces.FirstOrDefault(x => x.Recommended)?.Ip ?? ifaces[0].Ip;
    }

    public static string MakeQrDataUrl(string url)
    {
        using var gen = new QRCodeGenerator();
        using var data = gen.CreateQrCode(url, QRCodeGenerator.ECCLevel.M);
        var png = new PngByteQRCode(data);
        var bytes = png.GetGraphic(8, new byte[] { 11, 11, 12 }, new byte[] { 250, 250, 250 });
        return "data:image/png;base64," + Convert.ToBase64String(bytes);
    }
}
