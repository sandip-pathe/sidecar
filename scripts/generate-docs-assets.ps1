Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'

$root = Join-Path $PSScriptRoot '..\docs'
$assets = Join-Path $root 'assets'
$sourcePath = Join-Path $assets 'sidecar-logo.jpg'
if (-not (Test-Path -LiteralPath $sourcePath)) {
  throw "Missing brand source: $sourcePath"
}
$source = [System.Drawing.Image]::FromFile($sourcePath)

function Save-ResizedPng([System.Drawing.Image]$src, [int]$size, [string]$outPath) {
  $bmp = [System.Drawing.Bitmap]::new($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.Clear([System.Drawing.ColorTranslator]::FromHtml('#0B0B0C'))
  $g.DrawImage($src, 0, 0, $size, $size)
  $g.Dispose()
  $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  return $bmp
}

# Brand lockup and standard favicons
$bmp512 = Save-ResizedPng $source 512 (Join-Path $assets 'sidecar-logo.png')
$bmp32 = Save-ResizedPng $source 32 (Join-Path $assets 'favicon-32x32.png')
$bmp192 = Save-ResizedPng $source 192 (Join-Path $assets 'favicon-192x192.png')
$bmp180 = Save-ResizedPng $source 180 (Join-Path $assets 'apple-touch-icon.png')

# favicon.ico with an embedded 32x32 PNG
$ms = [System.IO.MemoryStream]::new()
$bmp32.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = $ms.ToArray()
$ico = [System.IO.MemoryStream]::new()
$bw = [System.IO.BinaryWriter]::new($ico)
$bw.Write([uint16]0)
$bw.Write([uint16]1)
$bw.Write([uint16]1)
$bw.Write([byte]32)
$bw.Write([byte]32)
$bw.Write([byte]0)
$bw.Write([byte]0)
$bw.Write([uint16]1)
$bw.Write([uint16]32)
$bw.Write([uint32]$pngBytes.Length)
$bw.Write([uint32]22)
$bw.Write($pngBytes)
$bw.Flush()
[System.IO.File]::WriteAllBytes((Join-Path $root 'favicon.ico'), $ico.ToArray())
$bw.Dispose(); $ico.Dispose(); $ms.Dispose()

# Open Graph image 1200x630
$og = [System.Drawing.Bitmap]::new(1200, 630)
$g = [System.Drawing.Graphics]::FromImage($og)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

$paper = [System.Drawing.ColorTranslator]::FromHtml('#F4F1E8')
$ink = [System.Drawing.ColorTranslator]::FromHtml('#0B0B0C')
$blue = [System.Drawing.ColorTranslator]::FromHtml('#1B4DFF')
$lime = [System.Drawing.ColorTranslator]::FromHtml('#C9F27B')
$white = [System.Drawing.Color]::White

$g.Clear($paper)
$inkBrush = [System.Drawing.SolidBrush]::new($ink)
$blueBrush = [System.Drawing.SolidBrush]::new($blue)
$limeBrush = [System.Drawing.SolidBrush]::new($lime)
$whiteBrush = [System.Drawing.SolidBrush]::new($white)

# Outer frame
$framePen = [System.Drawing.Pen]::new($ink, 6)
$g.DrawRectangle($framePen, 22, 22, 1156, 586)

# Logo square with offset shadow
$g.FillRectangle($inkBrush, 72, 176, 250, 250)
$g.DrawImage($source, 62, 166, 250, 250)

# Top lime label
$labelFont = [System.Drawing.Font]::new('Segoe UI', 19, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$label = 'OPEN SOURCE  ' + [char]0x00B7 + '  MIT  ' + [char]0x00B7 + '  5 DETERMINISTIC ORACLES'
$labelSize = $g.MeasureString($label, $labelFont)
$g.FillRectangle($inkBrush, 346, 112, $labelSize.Width + 26, 38)
$g.FillRectangle($limeBrush, 342, 108, $labelSize.Width + 26, 38)
$g.DrawString($label, $labelFont, $inkBrush, 355, 115)

# Title
$titleFont = [System.Drawing.Font]::new('Segoe UI', 92, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$g.DrawString('SIDECAR', $titleFont, $inkBrush, 336, 146)

# Blue tagline block
$g.FillRectangle($inkBrush, 354, 290, 470, 158)
$g.FillRectangle($blueBrush, 346, 282, 470, 158)
$tagFont = [System.Drawing.Font]::new('Segoe UI', 42, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$g.DrawString('VERIFY AI CODE', $tagFont, $whiteBrush, 366, 302)
$g.DrawString('BEFORE IT HITS MAIN.', $tagFont, $whiteBrush, 366, 356)

# Live CI-fix card on the right
$g.FillRectangle($inkBrush, 870, 126, 292, 388)
$paperBrush = [System.Drawing.SolidBrush]::new($paper)
$g.FillRectangle($paperBrush, 862, 118, 292, 388)
$cardPen = [System.Drawing.Pen]::new($ink, 4)
$thinPen = [System.Drawing.Pen]::new($ink, 1)
$g.DrawRectangle($cardPen, 862, 118, 292, 388)

$cardTitleFont = [System.Drawing.Font]::new('Consolas', 18, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$cardMono = [System.Drawing.Font]::new('Consolas', 16, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$passFont = [System.Drawing.Font]::new('Consolas', 13, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$g.DrawString('LIVE CI-FIX RUN', $cardTitleFont, $inkBrush, 884, 142)
$g.DrawString('0109F85', $cardTitleFont, $inkBrush, 1044, 142)
$g.DrawLine($cardPen, 884, 174, 1132, 174)

$rows = @(
  @('01', 'blast_radius'),
  @('02', 'lint'),
  @('03', 'typecheck'),
  @('04', 'tests'),
  @('05', 'slop_detector')
)
$y = 194
foreach ($row in $rows) {
  $g.DrawString($row[0], $cardMono, $inkBrush, 884, $y)
  $g.DrawString($row[1], $cardMono, $inkBrush, 928, $y)
  $g.FillRectangle($limeBrush, 1064, $y - 2, 68, 24)
  $g.DrawRectangle($cardPen, 1064, $y - 2, 68, 24)
  $g.DrawString('PASS', $passFont, $inkBrush, 1082, $y + 1)
  $g.DrawLine($thinPen, 884, $y + 32, 1132, $y + 32)
  $y += 50
}
$g.DrawString([char]0x2192 + ' sidecar: fix CI failure', $cardMono, $inkBrush, 884, 462)
$g.DrawString('1 file, 1 line changed', $cardMono, $inkBrush, 884, 484)

# Footer URL
$urlFont = [System.Drawing.Font]::new('Consolas', 18, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$g.DrawString('sandip-pathe.github.io/sidecar-night-shift-hackathon', $urlFont, $inkBrush, 346, 536)

$og.Save((Join-Path $assets 'og-image.png'), [System.Drawing.Imaging.ImageFormat]::Png)

$urlFont.Dispose(); $passFont.Dispose(); $cardMono.Dispose(); $cardTitleFont.Dispose()
$cardPen.Dispose(); $thinPen.Dispose(); $paperBrush.Dispose(); $tagFont.Dispose(); $titleFont.Dispose(); $labelFont.Dispose()
$framePen.Dispose(); $whiteBrush.Dispose(); $limeBrush.Dispose(); $blueBrush.Dispose(); $inkBrush.Dispose()
$g.Dispose(); $og.Dispose(); $bmp512.Dispose(); $bmp32.Dispose(); $bmp192.Dispose(); $bmp180.Dispose(); $source.Dispose()

Get-ChildItem -LiteralPath $assets | Select-Object Name, Length
Get-Item -LiteralPath (Join-Path $root 'favicon.ico') | Select-Object Name, Length
