# Windows 图标共用透明母版。
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$nativeDirectory = Join-Path $root 'apps\windows\windows\Windows'
$packageImages = Join-Path $root 'apps\windows\windows\Windows.Package\Images'
$master = [Drawing.Bitmap]::new((Join-Path $PSScriptRoot 'assets\nodex-icon.png'))

function Get-LogoBounds([Drawing.Bitmap]$image) {
    # 轮廓计算忽略近乎透明的像素，最长边留出抗锯齿边距。
    $area = [Drawing.Rectangle]::new(0, 0, $image.Width, $image.Height)
    $data = $image.LockBits($area, [Drawing.Imaging.ImageLockMode]::ReadWrite, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
        $pixels = [byte[]]::new($data.Stride * $image.Height)
        [Runtime.InteropServices.Marshal]::Copy($data.Scan0, $pixels, 0, $pixels.Length)
        $left = $image.Width; $right = -1
        $top = $image.Height; $bottom = -1
        for ($y = 0; $y -lt $image.Height; $y++) {
            for ($x = 0; $x -lt $image.Width; $x++) {
                $index = $y * $data.Stride + $x * 4 + 3
                if ($pixels[$index] -le 3) { $pixels[$index] = 0; continue }
                if ($pixels[$index] -lt 8) { continue }
                if ($x -lt $left) { $left = $x }
                if ($x -gt $right) { $right = $x }
                if ($y -lt $top) { $top = $y }
                if ($y -gt $bottom) { $bottom = $y }
            }
        }
        if ($right -lt $left) { throw '母版中没有可见图案。' }
        [Runtime.InteropServices.Marshal]::Copy($pixels, 0, $data.Scan0, $pixels.Length)
    } finally { $image.UnlockBits($data) }
    $side = [int][Math]::Min($image.Width, [Math]::Ceiling([Math]::Max($right - $left + 1, $bottom - $top + 1) * 1.04))
    $x = [Math]::Max(0, [Math]::Min($image.Width - $side, [int][Math]::Floor(($left + $right + 1 - $side) / 2)))
    $y = [Math]::Max(0, [Math]::Min($image.Height - $side, [int][Math]::Floor(($top + $bottom + 1 - $side) / 2)))
    return [Drawing.Rectangle]::new($x, $y, $side, $side)
}

function New-LogoBitmap([int]$width, [int]$height, [int]$logoSize, [switch]$Gray, [switch]$White) {
    # 图像等比缩放并居中，画布背景透明。
    $bitmap = [Drawing.Bitmap]::new($width, $height, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $attributes = [Drawing.Imaging.ImageAttributes]::new()
    try {
        $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $graphics.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $attributes.SetWrapMode([Drawing.Drawing2D.WrapMode]::TileFlipXY)
        $rect = [Drawing.Rectangle]::new([Math]::Floor(($width - $logoSize) / 2), [Math]::Floor(($height - $logoSize) / 2), $logoSize, $logoSize)
        $graphics.DrawImage($master, $rect, $sourceBounds.X, $sourceBounds.Y, $sourceBounds.Width, $sourceBounds.Height, [Drawing.GraphicsUnit]::Pixel, $attributes)
    } finally {
        $graphics.Dispose()
        $attributes.Dispose()
    }
    if ($Gray -or $White) {
        # 锁屏图标使用白色轮廓，断开图标使用原图亮度，两者均沿用原图透明度。
        for ($y = 0; $y -lt $height; $y++) {
            for ($x = 0; $x -lt $width; $x++) {
                $color = $bitmap.GetPixel($x, $y)
                if ($color.A -eq 0) { continue }
                $value = if ($White) { 255 } else { [int][Math]::Round(0.2126 * $color.R + 0.7152 * $color.G + 0.0722 * $color.B) }
                $bitmap.SetPixel($x, $y, [Drawing.Color]::FromArgb($color.A, $value, $value, $value))
            }
        }
    }
    return $bitmap
}

function Write-Icon([string]$path, [switch]$Gray) {
    $sizes = @(16, 20, 24, 32, 40, 48, 64, 128, 256)
    $frames = foreach ($size in $sizes) {
        $bitmap = New-LogoBitmap $size $size $size -Gray:$Gray
        $buffer = [IO.MemoryStream]::new()
        try {
            $bitmap.Save($buffer, [Drawing.Imaging.ImageFormat]::Png)
            ,$buffer.ToArray()
        } finally {
            $buffer.Dispose()
            $bitmap.Dispose()
        }
    }
    $writer = [IO.BinaryWriter]::new([IO.File]::Create($path))
    try {
        # ICO 目录记录各帧的实际偏移；宽高字节为 0 表示 256 像素。
        $writer.Write([uint16]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]$sizes.Count)
        $offset = 6 + 16 * $sizes.Count
        for ($i = 0; $i -lt $sizes.Count; $i++) {
            $dimension = [byte]($sizes[$i] % 256)
            $writer.Write($dimension)
            $writer.Write($dimension)
            $writer.Write([uint16]0)
            $writer.Write([uint16]1)
            $writer.Write([uint16]32)
            $writer.Write([uint32]$frames[$i].Length)
            $writer.Write([uint32]$offset)
            $offset += $frames[$i].Length
        }
        foreach ($frame in $frames) { $writer.Write([byte[]]$frame) }
    } finally {
        $writer.Dispose()
    }
}

function Write-LogoPng([string]$path, [int]$width, [int]$height, [int]$logoSize, [switch]$White) {
    $bitmap = New-LogoBitmap $width $height $logoSize -White:$White
    try { $bitmap.Save($path, [Drawing.Imaging.ImageFormat]::Png) }
    finally { $bitmap.Dispose() }
}

try {
    if ($master.Width -ne $master.Height) { throw 'Windows 图标母版必须是正方形。' }
    $sourceBounds = Get-LogoBounds $master
    Write-Icon (Join-Path $nativeDirectory 'Windows.ico')
    Copy-Item -LiteralPath (Join-Path $nativeDirectory 'Windows.ico') -Destination (Join-Path $nativeDirectory 'small.ico') -Force
    Write-Icon (Join-Path $nativeDirectory 'tray-disconnected.ico') -Gray

    # 资源尺寸对应清单中的 scale 和 targetsize，宽磁贴单独计算留白。
    Write-LogoPng (Join-Path $packageImages 'Square44x44Logo.scale-200.png') 88 88 88
    Write-LogoPng (Join-Path $packageImages 'Square44x44Logo.targetsize-24_altform-unplated.png') 24 24 24
    Write-LogoPng (Join-Path $packageImages 'Square150x150Logo.scale-200.png') 300 300 264
    Write-LogoPng (Join-Path $packageImages 'StoreLogo.png') 50 50 50
    Write-LogoPng (Join-Path $packageImages 'Wide310x150Logo.scale-200.png') 620 300 240
    Write-LogoPng (Join-Path $packageImages 'SplashScreen.scale-200.png') 1240 600 360
    Write-LogoPng (Join-Path $packageImages 'LockScreenLogo.scale-200.png') 48 48 48 -White
    Write-LogoPng (Join-Path $root 'apps\windows\tools\installer-wizard.png') 492 942 370
} finally {
    $master.Dispose()
}
