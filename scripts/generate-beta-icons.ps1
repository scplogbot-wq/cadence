param(
    [string]$SourceIcon = "$PSScriptRoot\..\src-tauri\icons\icon.png",
    [string]$OverlayResDir = "$PSScriptRoot\..\android-overlay\res",
    [string]$OutBetaIcon = "$PSScriptRoot\..\src-tauri\icons\icon-beta.png"
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Render-BetaIcon([System.Drawing.Image]$src, [int]$size, [bool]$adaptiveForeground, [string]$outPath) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.Clear([System.Drawing.Color]::Transparent)

    if ($adaptiveForeground) {
        $pad = [int][Math]::Round($size * 0.20)
        $drawW = $size - ($pad * 2)
        $g.DrawImage($src, $pad, [int][Math]::Round($pad * 0.85), $drawW, $drawW)
        $pillW = [float]($size * 0.44)
        $pillH = [float]($size * 0.145)
        $pillX = ($size - $pillW) / 2.0
        $pillY = [float]($size * 0.64)
        $fontSize = [float]($size * 0.088)
    } else {
        $g.DrawImage($src, 0, 0, $size, $size)
        $pillW = [float]($size * 0.58)
        $pillH = [float]($size * 0.21)
        $pillX = ($size - $pillW) / 2.0
        $pillY = [float]($size * 0.72)
        $fontSize = [float]($size * 0.125)
    }

    $path = New-RoundedRectPath $pillX $pillY $pillW $pillH ($pillH / 2.0)
    $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(242, 232, 122, 62))
    $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(215, 255, 245, 235), [Math]::Max(1.0, $size * 0.014))
    $g.FillPath($bgBrush, $path)
    $g.DrawPath($borderPen, $path)

    $font = New-Object System.Drawing.Font("Segoe UI", [Math]::Max(6.0, $fontSize), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 22, 13, 7))
    $fmt = New-Object System.Drawing.StringFormat
    $fmt.Alignment = [System.Drawing.StringAlignment]::Center
    $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
    $rectY = [float]($pillY + ($size * 0.005))
    $rect = [System.Drawing.RectangleF]::new([float]$pillX, $rectY, [float]$pillW, [float]$pillH)
    $g.DrawString("BETA", $font, $textBrush, $rect, $fmt)

    $dir = Split-Path -Parent $outPath
    if (!(Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)

    $fmt.Dispose(); $textBrush.Dispose(); $font.Dispose(); $borderPen.Dispose(); $bgBrush.Dispose(); $path.Dispose(); $g.Dispose(); $bmp.Dispose()
}

$srcImg = [System.Drawing.Image]::FromFile((Resolve-Path $SourceIcon))
try {
    Render-BetaIcon $srcImg 512 $false $OutBetaIcon

    $densities = @(
        @{ Name = "mipmap-mdpi";    Launcher = 48;  Fg = 108 },
        @{ Name = "mipmap-hdpi";    Launcher = 72;  Fg = 162 },
        @{ Name = "mipmap-xhdpi";   Launcher = 96;  Fg = 216 },
        @{ Name = "mipmap-xxhdpi";  Launcher = 144; Fg = 324 },
        @{ Name = "mipmap-xxxhdpi"; Launcher = 192; Fg = 432 }
    )

    foreach ($d in $densities) {
        $dir = Join-Path $OverlayResDir $d.Name
        Render-BetaIcon $srcImg $d.Launcher $false (Join-Path $dir "ic_launcher.png")
        Render-BetaIcon $srcImg $d.Launcher $false (Join-Path $dir "ic_launcher_round.png")
        Render-BetaIcon $srcImg $d.Fg $true (Join-Path $dir "ic_launcher_foreground.png")
    }
} finally {
    $srcImg.Dispose()
}

Write-Host "Generated Beta Android icons in $OverlayResDir and $OutBetaIcon"
