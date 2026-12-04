Add-Type -AssemblyName System.Drawing

function Set-IconPixel($bmp, $x, $y, $color) {
  if ($x -ge 0 -and $x -lt 64 -and $y -ge 0 -and $y -lt 64) {
    $bmp.SetPixel([int]$x, [int]$y, $color)
  }
}

function Draw-IconLine($bmp, $x1, $y1, $x2, $y2, $radius, $color) {
  $steps = [Math]::Max([Math]::Abs($x2 - $x1), [Math]::Abs($y2 - $y1))
  if ($steps -eq 0) {
    Set-IconPixel $bmp $x1 $y1 $color
    return
  }
  for ($i = 0; $i -le $steps; $i++) {
    $t = $i / $steps
    $cx = [Math]::Round($x1 + ($x2 - $x1) * $t)
    $cy = [Math]::Round($y1 + ($y2 - $y1) * $t)
    for ($dx = -$radius; $dx -le $radius; $dx++) {
      for ($dy = -$radius; $dy -le $radius; $dy++) {
        if (($dx * $dx + $dy * $dy) -le ($radius * $radius)) {
          Set-IconPixel $bmp ($cx + $dx) ($cy + $dy) $color
        }
      }
    }
  }
}

function New-RelayIcon([string]$Path, [int]$cr, [int]$cg, [int]$cb) {
  $bmp = New-Object System.Drawing.Bitmap(64, 64)
  $color = [System.Drawing.Color]::FromArgb(255, $cr, $cg, $cb)
  $radius = 1

  # Right arrow outline
  Draw-IconLine $bmp 8 16 44 16 $radius $color
  Draw-IconLine $bmp 8 24 44 24 $radius $color
  Draw-IconLine $bmp 8 16 8 24 $radius $color
  Draw-IconLine $bmp 44 16 44 10 $radius $color
  Draw-IconLine $bmp 44 10 58 20 $radius $color
  Draw-IconLine $bmp 58 20 44 30 $radius $color
  Draw-IconLine $bmp 44 30 44 24 $radius $color

  # Left arrow outline
  Draw-IconLine $bmp 56 40 20 40 $radius $color
  Draw-IconLine $bmp 56 48 20 48 $radius $color
  Draw-IconLine $bmp 56 40 56 48 $radius $color
  Draw-IconLine $bmp 20 40 20 34 $radius $color
  Draw-IconLine $bmp 20 34 6 44 $radius $color
  Draw-IconLine $bmp 6 44 20 54 $radius $color
  Draw-IconLine $bmp 20 54 20 48 $radius $color

  $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

$dir = Join-Path $PSScriptRoot '..\assets'
$dir = [System.IO.Path]::GetFullPath($dir)
New-Item -ItemType Directory -Force -Path $dir | Out-Null
New-RelayIcon (Join-Path $dir 'icon.png') 64 72 66
Get-ChildItem $dir | Select-Object Name, Length
