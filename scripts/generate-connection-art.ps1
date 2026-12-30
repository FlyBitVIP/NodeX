# 从 SVG 离线生成原生位图。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$nodexRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
if (!('NodexConnectionArt' -as [type])) {
    $references = @([Drawing.Bitmap].Assembly.Location, [Drawing.Color].Assembly.Location, [regex].Assembly.Location)
    foreach ($assembly in @('System.Private.Windows.GdiPlus.dll', 'System.Private.Windows.Core.dll')) {
        $location = Join-Path $PSHOME $assembly
        if (Test-Path -LiteralPath $location) { $references += $location }
    }
    Add-Type -ReferencedAssemblies $references -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.Text.RegularExpressions;

public static class NodexConnectionArt {
  public static void Render(string source, float units, int size, string target) {
    var tokens = Regex.Matches(source, @"[MCZ]|-?\d+(?:\.\d+)?");
    using (var path = new GraphicsPath()) {
      int index = 0; var position = new PointF();
      Func<float> number = () => float.Parse(tokens[index++].Value, CultureInfo.InvariantCulture);
      while (index < tokens.Count) {
        var command = tokens[index++].Value;
        if (command == "M") { position = new PointF(number(), number()); path.StartFigure(); }
        else if (command == "C") {
          var first = new PointF(number(), number()); var second = new PointF(number(), number()); var next = new PointF(number(), number());
          path.AddBezier(position, first, second, next); position = next;
        } else if (command == "Z") path.CloseFigure();
        else throw new InvalidOperationException("仅支持本地 SVG 的 M/C/Z 路径。");
      }
      using (var high = new Bitmap(size * 4, size * 4, PixelFormat.Format32bppArgb)) {
        using (var graphics = Graphics.FromImage(high)) {
          graphics.SmoothingMode = SmoothingMode.AntiAlias; graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
          graphics.ScaleTransform(high.Width / units, high.Height / units);
          using (var brush = new SolidBrush(Color.White)) graphics.FillPath(brush, path);
        }
        using (var output = new Bitmap(size, size, PixelFormat.Format32bppArgb)) {
          using (var graphics = Graphics.FromImage(output)) {
            graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
            graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
            graphics.DrawImage(high, new Rectangle(0, 0, size, size));
          }
          output.Save(target, ImageFormat.Png);
        }
      }
    }
  }
}
'@
}
foreach ($item in @(
    @{Name = 'backdrop'; Size = 512; Target = 'packages/ui/src/assets/connection/backdrop.png'},
    @{Name = 'play'; Size = 72; Target = 'packages/ui/src/assets/icons/play.png'}
)) {
    [xml]$svg = Get-Content -LiteralPath (Join-Path $PSScriptRoot "assets/$($item.Name).svg") -Raw -Encoding UTF8
    $target = Join-Path $nodexRoot $item.Target
    New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
    $units = [single]($svg.svg.viewBox.Split(' ')[2])
    [NodexConnectionArt]::Render([string]$svg.svg.path.d, $units, $item.Size, $target)
}
