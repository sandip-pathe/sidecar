Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

function Draw-Mark($g, [float]$x, [float]$y, [float]$size, [bool]$rounded, [bool]$fillBackground) {
  $s = $size / 64.0
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $dark = [System.Drawing.ColorTranslator]::FromHtml('#0b1220')
  $cyanColor = [System.Drawing.ColorTranslator]::FromHtml('#38bdf8')
  $greenColor = [System.Drawing.ColorTranslator]::FromHtml('#22c55e')
  $orangeColor = [System.Drawing.ColorTranslator]::FromHtml('#f59e0b')

  if ($fillBackground) {
    $bgBrush = New-Object System.Drawing.SolidBrush $dark
    if ($rounded) {
      $bgPath = New-RoundedRectPath $x $y $size $size (14 * $s)
      $g.FillPath($bgBrush, $bgPath)
      $bgPath.Dispose()
    } else {
      $g.FillRectangle($bgBrush, $x, $y, $size, $size)
    }
    $bgBrush.Dispose()
  }

  $cyanBrush = New-Object System.Drawing.SolidBrush $cyanColor
  $cyanPen = New-Object System.Drawing.Pen $cyanColor, (5.5 * $s)
  $cyanPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $cyanPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $cyanPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

  $arch = New-Object System.Drawing.Drawing2D.GraphicsPath
  $arch.StartFigure()
  $arch.AddLine($x + 15 * $s, $y + 45 * $s, $x + 15 * $s, $y + 30 * $s)
  $arch.AddArc($x + 15 * $s, $y + 20 * $s, 20 * $s, 20 * $s, 180, 90)
  $arch.AddLine($x + 25 * $s, $y + 20 * $s, $x + 39 * $s, $y + 20 * $s)
  $arch.AddArc($x + 29 * $s, $y + 20 * $s, 20 * $s, 20 * $s, 270, 90)
  $arch.AddLine($x + 49 * $s, $y + 30 * $s, $x + 49 * $s, $y + 45 * $s)
  $g.DrawPath($cyanPen, $arch)
  $arch.Dispose()

  $g.FillEllipse($cyanBrush, $x + 16.5 * $s, $y + 40.5 * $s, 12 * $s, 12 * $s)
  $g.FillEllipse($cyanBrush, $x + 35.5 * $s, $y + 40.5 * $s, 12 * $s, 12 * $s)

  $greenPen = New-Object System.Drawing.Pen $greenColor, (5 * $s)
  $greenPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $greenPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawLine($greenPen, $x + 25 * $s, $y + 30.5 * $s, $x + 39 * $s, $y + 30.5 * $s)

  $orangePen = New-Object System.Drawing.Pen $orangeColor, (4.5 * $s)
  $orangePen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $orangePen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawLine($orangePen, $x + 27.5 * $s, $y + 38 * $s, $x + 36.5 * $s, $y + 38 * $s)

  $cyanBrush.Dispose(); $cyanPen.Dispose(); $greenPen.Dispose(); $orangePen.Dispose()
}

function New-IconBitmap([int]$size, [bool]$rounded, [bool]$transparent) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  if ($transparent) { $g.Clear([System.Drawing.Color]::Transparent) }
  else { $g.Clear([System.Drawing.ColorTranslator]::FromHtml('#0b1220')) }
  Draw-Mark $g 0 0 $size $rounded (-not $transparent)
  $g.Dispose()
  return $bmp
}

$root = Join-Path $PSScriptRoot '..\docs'

# Standard favicons
$bmp32 = New-IconBitmap 32 $true $true
$bmp32.Save((Join-Path $root 'assets\favicon-32x32.png'), [System.Drawing.Imaging.ImageFormat]::Png)

$bmp192 = New-IconBitmap 192 $true $true
$bmp192.Save((Join-Path $root 'assets\favicon-192x192.png'), [System.Drawing.Imaging.ImageFormat]::Png)

$bmp180 = New-IconBitmap 180 $false $false
$bmp180.Save((Join-Path $root 'assets\apple-touch-icon.png'), [System.Drawing.Imaging.ImageFormat]::Png)

# favicon.ico with an embedded 32x32 PNG
$ms = New-Object System.IO.MemoryStream
$bmp32.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = $ms.ToArray()
$ico = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ico)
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
$bw.Dispose(); $ico.Dispose(); $ms.Dispose(); $bmp32.Dispose(); $bmp192.Dispose(); $bmp180.Dispose()

# Open Graph image 1200x630
function Get-FittedFont($g, [string]$text, [string]$family, $style, [float]$maxSize, [float]$maxWidth) {
  $size = $maxSize
  while ($size -gt 10) {
    $font = New-Object System.Drawing.Font($family, $size, $style, [System.Drawing.GraphicsUnit]::Pixel)
    $w = $g.MeasureString($text, $font).Width
    if ($w -le $maxWidth) { return $font }
    $font.Dispose()
    $size -= 2
  }
  return New-Object System.Drawing.Font($family, 10, $style, [System.Drawing.GraphicsUnit]::Pixel)
}

$og = New-Object System.Drawing.Bitmap 1200, 630
$g = [System.Drawing.Graphics]::FromImage($og)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$paper = [System.Drawing.ColorTranslator]::FromHtml('#f4f1e8')
$ink = [System.Drawing.ColorTranslator]::FromHtml('#0b0b0c')
$blue = [System.Drawing.ColorTranslator]::FromHtml('#1b4dff')
$lime = [System.Drawing.ColorTranslator]::FromHtml('#c9f27b')
$muted = [System.Drawing.ColorTranslator]::FromHtml('#55554f')
$white = [System.Drawing.Color]::White
$g.Clear($paper)

$inkBrush = New-Object System.Drawing.SolidBrush $ink
$blueBrush = New-Object System.Drawing.SolidBrush $blue
$limeBrush = New-Object System.Drawing.SolidBrush $lime
$mutedBrush = New-Object System.Drawing.SolidBrush $muted
$whiteBrush = New-Object System.Drawing.SolidBrush $white

# Frame
$framePen = New-Object System.Drawing.Pen $ink, 4
$g.DrawRectangle($framePen, 24, 24, 1152, 582)

# Eyebrow label
$g.FillRectangle($inkBrush, 60, 58, 340, 44)
$labelFont = New-Object System.Drawing.Font('Segoe UI', 17, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$labelText = 'OPEN SOURCE  ' + [char]0x00B7 + '  MIT LICENSE'
$g.DrawString($labelText, $labelFont, $limeBrush, 78, 69)

# Headline
$line1 = 'VERIFY AI CODE'
$line2 = 'BEFORE IT HITS MAIN.'
$font1 = Get-FittedFont $g $line1 'Segoe UI' ([System.Drawing.FontStyle]::Bold) 108 1070
$y1 = 148
$g.DrawString($line1, $font1, $inkBrush, 58, $y1)
$m1 = $g.MeasureString($line1, $font1)

$font2 = Get-FittedFont $g $line2 'Segoe UI' ([System.Drawing.FontStyle]::Bold) 108 1000
$m2 = $g.MeasureString($line2, $font2)
$y2 = $y1 + $m1.Height - 18
$g.FillRectangle($blueBrush, 52, $y2 + 10, $m2.Width + 20, $m2.Height - 8)
$g.DrawString($line2, $font2, $whiteBrush, 64, $y2)

# Subtitle
$subtitle = 'Five deterministic oracles. Real tests. AST slop checks. Zero guesswork.'
$subFont = Get-FittedFont $g $subtitle 'Segoe UI' ([System.Drawing.FontStyle]::Regular) 28 1070
$y3 = $y2 + $m2.Height + 30
$g.DrawString($subtitle, $subFont, $mutedBrush, 60, $y3)

# Divider
$dividerPen = New-Object System.Drawing.Pen $ink, 2
$g.DrawLine($dividerPen, 60, 486, 1140, 486)

# Brand lockup
Draw-Mark $g 60 510 76 $true $true
$brandFont = New-Object System.Drawing.Font('Segoe UI', 36, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$g.DrawString('SIDECAR', $brandFont, $inkBrush, 156, 512)
$taglineFont = New-Object System.Drawing.Font('Segoe UI', 19, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$g.DrawString('AI proposes. Oracles decide.', $taglineFont, $mutedBrush, 158, 556)

# URL
$urlFont = New-Object System.Drawing.Font('Consolas', 20, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$url = 'sandip-pathe.github.io/sidecar'
$sf = New-Object System.Drawing.StringFormat
$sf.Alignment = [System.Drawing.StringAlignment]::Far
$g.DrawString($url, $urlFont, $inkBrush, (New-Object System.Drawing.RectangleF 600, 540, 540, 40), $sf)

$og.Save((Join-Path $root 'assets\og-image.png'), [System.Drawing.Imaging.ImageFormat]::Png)

# Cleanup
$sf.Dispose(); $urlFont.Dispose(); $taglineFont.Dispose(); $brandFont.Dispose(); $dividerPen.Dispose()
$subFont.Dispose(); $font1.Dispose(); $font2.Dispose(); $labelFont.Dispose(); $framePen.Dispose()
$inkBrush.Dispose(); $blueBrush.Dispose(); $limeBrush.Dispose(); $mutedBrush.Dispose(); $whiteBrush.Dispose()
$g.Dispose(); $og.Dispose()

Get-ChildItem -LiteralPath (Join-Path $root 'assets') | Select-Object Name, Length
Get-Item -LiteralPath (Join-Path $root 'favicon.ico') | Select-Object Name, Length
