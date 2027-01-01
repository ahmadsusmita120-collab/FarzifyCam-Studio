using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace FarzifyCamStudio.Services;

public sealed class LutItemDto
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string Url { get; set; } = "";
    public double SizeKb { get; set; }
}

public sealed class LutService
{
    private readonly string _lutsDir;

    public string LutsDir => _lutsDir;

    public LutService(string lutsDir)
    {
        _lutsDir = lutsDir;
        Directory.CreateDirectory(_lutsDir);
        EnsureBuiltinLuts();
    }

    public List<LutItemDto> ListLuts()
    {
        EnsureBuiltinLuts();
        return Directory.GetFiles(_lutsDir, "*.cube")
            .OrderBy(f => Path.GetFileName(f), StringComparer.OrdinalIgnoreCase)
            .Select(f =>
            {
                var fi = new FileInfo(f);
                return new LutItemDto
                {
                    Id = fi.Name,
                    Name = Path.GetFileNameWithoutExtension(fi.Name).Replace('-', ' ').Replace('_', ' '),
                    Url = "/luts/" + Uri.EscapeDataString(fi.Name),
                    SizeKb = Math.Round(fi.Length / 1024.0, 1),
                };
            })
            .ToList();
    }

    public LutItemDto SaveUploadedLut(string rawFileName, byte[] data)
    {
        var stem = Path.GetFileNameWithoutExtension(rawFileName);
        var safeStem = Regex.Replace(stem, @"[^A-Za-z0-9._-]+", "_");
        if (string.IsNullOrWhiteSpace(safeStem)) safeStem = "Custom_LUT";
        if (safeStem.Length > 64) safeStem = safeStem[..64];
        var destName = safeStem + ".cube";
        var destPath = Path.Combine(_lutsDir, destName);
        File.WriteAllBytes(destPath, data);
        return new LutItemDto
        {
            Id = destName,
            Name = safeStem.Replace('-', ' ').Replace('_', ' '),
            Url = "/luts/" + Uri.EscapeDataString(destName),
            SizeKb = Math.Round(data.Length / 1024.0, 1),
        };
    }

    public LutItemDto ImportFromPath(string sourcePath)
    {
        var bytes = File.ReadAllBytes(sourcePath);
        return SaveUploadedLut(Path.GetFileName(sourcePath), bytes);
    }

    public void EnsureBuiltinLuts()
    {
        var catalog = new (string file, string title, Func<double, double, double, (double, double, double)> fn)[]
        {
            ("Camo-Cinematic-Warm.cube", "Camo Cinematic Warm", LutWarm),
            ("Kodak-2383-Cinema24.cube", "Kodak 2383 Cinema 24", LutKodak2383),
            ("Moody-Obsidian-Pro.cube", "Moody Obsidian Pro", LutMoodyObsidian),
            ("Clean-YouTube-Studio.cube", "Clean YouTube Studio", LutCleanStudio),
            ("Hollywood-Teal-Orange.cube", "Hollywood Teal & Orange", LutTealOrange),
        };

        foreach (var (file, title, fn) in catalog)
        {
            var path = Path.Combine(_lutsDir, file);
            if (!File.Exists(path))
                WriteCube(path, title, fn, 17);
        }
    }

    private static double Clamp(double v) => v < 0 ? 0 : (v > 1 ? 1 : v);
    private static double Luma(double r, double g, double b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
    private static double Mix(double a, double b, double t) => a + (b - a) * t;
    private static double SCurve(double x, double s)
    {
        double c = x - 0.5;
        return Clamp(0.5 + c * (1.0 + s * (1.0 - 4.0 * c * c)));
    }

    private static (double, double, double) LutWarm(double r, double g, double b)
    {
        double y = Luma(r, g, b);
        r = SCurve(r, 0.14); g = SCurve(g, 0.12); b = SCurve(b, 0.10);
        double sw = Math.Pow(1.0 - y, 2.0), hw = Math.Pow(y, 1.3);
        r += 0.048 * hw - 0.015 * sw;
        g += 0.022 * hw + 0.004 * sw;
        b += -0.036 * hw + 0.024 * sw;
        double l2 = Luma(r, g, b);
        return (Clamp(Mix(l2, r, 1.08)), Clamp(Mix(l2, g, 1.06)), Clamp(Mix(l2, b, 1.04)));
    }

    private static (double, double, double) LutKodak2383(double r, double g, double b)
    {
        double y = Luma(r, g, b);
        r = 0.018 + 0.968 * SCurve(r, 0.24);
        g = 0.020 + 0.966 * SCurve(g, 0.22);
        b = 0.024 + 0.952 * SCurve(b, 0.18);
        double sh = Math.Pow(1.0 - y, 2.2), mid = 4.0 * y * (1.0 - y), hi = Math.Pow(y, 1.6);
        r += -0.032 * sh + 0.038 * mid + 0.032 * hi;
        g += 0.008 * sh + 0.012 * mid + 0.018 * hi;
        b += 0.042 * sh - 0.030 * mid - 0.048 * hi;
        double l2 = Luma(r, g, b);
        return (Clamp(Mix(l2, r, 1.10)), Clamp(Mix(l2, g, 1.07)), Clamp(Mix(l2, b, 1.05)));
    }

    private static (double, double, double) LutMoodyObsidian(double r, double g, double b)
    {
        double y = Luma(r, g, b);
        r = SCurve(r, 0.28) * 0.96; g = SCurve(g, 0.26) * 0.95; b = SCurve(b, 0.24) * 0.97;
        double sh = Math.Pow(1.0 - y, 2.0), hi = Math.Pow(y, 1.5);
        r += -0.028 * sh + 0.035 * hi;
        g += -0.012 * sh + 0.014 * hi;
        b += 0.030 * sh - 0.016 * hi;
        double l2 = Luma(r, g, b);
        return (Clamp(Mix(l2, r, 0.92)), Clamp(Mix(l2, g, 0.90)), Clamp(Mix(l2, b, 0.94)));
    }

    private static (double, double, double) LutCleanStudio(double r, double g, double b)
    {
        double y = Luma(r, g, b);
        r = SCurve(r, 0.10); g = SCurve(g, 0.10); b = SCurve(b, 0.10);
        double mid = 4.0 * y * (1.0 - y);
        r += 0.016 * mid; g += 0.008 * mid; b -= 0.006 * mid;
        double l2 = Luma(r, g, b);
        return (Clamp(Mix(l2, r, 1.07)), Clamp(Mix(l2, g, 1.06)), Clamp(Mix(l2, b, 1.06)));
    }

    private static (double, double, double) LutTealOrange(double r, double g, double b)
    {
        double y = Luma(r, g, b);
        r = SCurve(r, 0.20); g = SCurve(g, 0.18); b = SCurve(b, 0.16);
        double sh = Math.Pow(1.0 - y, 1.8), hi = Math.Pow(y, 1.3);
        r += -0.045 * sh + 0.062 * hi;
        g += 0.018 * sh + 0.012 * hi;
        b += 0.068 * sh - 0.058 * hi;
        double l2 = Luma(r, g, b);
        return (Clamp(Mix(l2, r, 1.12)), Clamp(Mix(l2, g, 1.05)), Clamp(Mix(l2, b, 1.10)));
    }

    private static void WriteCube(string path, string title, Func<double, double, double, (double, double, double)> fn, int size)
    {
        var sb = new StringBuilder(size * size * size * 28);
        sb.AppendLine($"TITLE \"{title}\"");
        sb.AppendLine($"LUT_3D_SIZE {size}");
        sb.AppendLine("DOMAIN_MIN 0.0 0.0 0.0");
        sb.AppendLine("DOMAIN_MAX 1.0 1.0 1.0");
        sb.AppendLine();
        double denom = size - 1.0;
        var inv = CultureInfo.InvariantCulture;
        for (int bi = 0; bi < size; bi++)
        {
            double b = bi / denom;
            for (int gi = 0; gi < size; gi++)
            {
                double g = gi / denom;
                for (int ri = 0; ri < size; ri++)
                {
                    double r = ri / denom;
                    var (or_, og_, ob_) = fn(r, g, b);
                    sb.AppendLine($"{or_.ToString("F6", inv)} {og_.ToString("F6", inv)} {ob_.ToString("F6", inv)}");
                }
            }
        }
        File.WriteAllText(path, sb.ToString(), Encoding.UTF8);
    }
}
