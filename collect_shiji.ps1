[CmdletBinding()]
param(
    [string] $SourceDirectory
)

$ErrorActionPreference = 'Stop'
$sourceUrl = [uri] 'https://ds-revolution.com/japan-road-signs-list/'
$categories = [ordered] @{
    regulation = @{ Name = '規制標識'; Prefix = 'kisei' }
    indication = @{ Name = '指示標識'; Prefix = 'shiji' }
    warning = @{ Name = '警戒標識'; Prefix = 'keikai' }
    guide = @{ Name = '案内標識'; Prefix = 'annai' }
}

if ($SourceDirectory) {
    $html = [IO.File]::ReadAllText((Join-Path $SourceDirectory 'page.html'))
    $atlasBytes = [IO.File]::ReadAllBytes((Join-Path $SourceDirectory 'atlas.webp'))
} else {
    $html = (Invoke-WebRequest -Uri $sourceUrl -UseBasicParsing -TimeoutSec 30).Content
    $atlasLink = [regex]::Match($html, '--dsr-sign-atlas\s*:\s*url\(\s*["'']?([^"''\s)]+)')
    if (-not $atlasLink.Success) {
        throw 'スプライトのURLが見つかりません。'
    }
    $atlasUrl = [uri]::new($sourceUrl, $atlasLink.Groups[1].Value)
    $atlasBytes = [byte[]] (Invoke-WebRequest -Uri $atlasUrl -UseBasicParsing -TimeoutSec 30).Content
}

Add-Type -AssemblyName PresentationCore
$atlasStream = [IO.MemoryStream]::new($atlasBytes)
try {
    $sourceImage = [Windows.Media.Imaging.BitmapDecoder]::Create(
        $atlasStream, [Windows.Media.Imaging.BitmapCreateOptions]::PreservePixelFormat,
        [Windows.Media.Imaging.BitmapCacheOption]::OnLoad).Frames[0]
} finally {
    $atlasStream.Dispose()
}

function Get-SignTile {
    param([string] $Summary)

    $css = [regex]::Match($Summary, 'background-size:\s*(\d+)%\s+(\d+)%;\s*background-position:\s*([\d.]+)%\s+([\d.]+)%')
    if (-not $css.Success) {
        throw 'スプライトの表示座標が見つかりません。'
    }

    $columns = [int] $css.Groups[1].Value / 100
    $rows = [int] $css.Groups[2].Value / 100
    if ($columns -lt 1 -or $rows -lt 1 -or
        $sourceImage.PixelWidth % $columns -ne 0 -or $sourceImage.PixelHeight % $rows -ne 0) {
        throw 'スプライトの寸法とグリッドが一致しません。'
    }

    $width = [int] ($sourceImage.PixelWidth / $columns)
    $height = [int] ($sourceImage.PixelHeight / $rows)
    $culture = [Globalization.CultureInfo]::InvariantCulture
    $xPercent = [double]::Parse($css.Groups[3].Value, $culture)
    $yPercent = [double]::Parse($css.Groups[4].Value, $culture)
    $column = [int] [Math]::Round($xPercent * ($columns - 1) / 100)
    $row = [int] [Math]::Round($yPercent * ($rows - 1) / 100)
    $rectangle = [Windows.Int32Rect]::new($column * $width, $row * $height, $width, $height)
    [Windows.Media.Imaging.CroppedBitmap]::new($sourceImage, $rectangle)
}

function Get-SignPng {
    param([Windows.Media.Imaging.BitmapSource] $Tile)

    $encoder = [Windows.Media.Imaging.PngBitmapEncoder]::new()
    $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($Tile))
    $buffer = [IO.MemoryStream]::new()
    try {
        $encoder.Save($buffer)
        return ,$buffer.ToArray()
    } finally {
        $buffer.Dispose()
    }
}

$failures = [Collections.Generic.List[string]]::new()
$images = [ordered] @{}
$counts = [ordered] @{}
$id = 0
$items = foreach ($key in $categories.Keys) {
    $category = $categories[$key]
    $pattern = '<details\b[^>]*\bdata-category="' + $key + '"[^>]*>\s*<summary>(.*?)</summary>'
    $cards = [regex]::Matches($html, $pattern, 'Singleline')
    if ($cards.Count -eq 0) {
        throw "$($category.Name) の項目が見つかりません。"
    }

    $counts[$key] = $cards.Count
    $categoryIndex = 0
    foreach ($card in $cards) {
        $id++
        $categoryIndex++
        $summary = $card.Groups[1].Value
        $title = [regex]::Match($summary, '<strong>(.*?)</strong>', 'Singleline')
        if (-not $title.Success) {
            throw "$($category.Name) の項目 $categoryIndex のタイトルが見つかりません。"
        }

        $name = [Net.WebUtility]::HtmlDecode($title.Groups[1].Value).Trim()
        $filename = '{0}_{1:D2}.png' -f $category.Prefix, $categoryIndex
        try {
            $images[$filename] = Get-SignPng -Tile (Get-SignTile -Summary $summary)
        } catch {
            $failures.Add("$($category.Name) $name ($filename) - $($_.Exception.Message)")
        }

        [pscustomobject] [ordered] @{
            id = $id
            category = $category.Name
            name = $name
            image_path = "icons/$filename"
        }
    }
}

if ($failures.Count -gt 0) {
    throw ('生成できなかった画像:' + [Environment]::NewLine + ($failures -join [Environment]::NewLine))
}

$iconsDir = Join-Path $PSScriptRoot 'icons'
[void] [IO.Directory]::CreateDirectory($iconsDir)
foreach ($filename in $images.Keys) {
    $path = Join-Path $iconsDir $filename
    try {
        [IO.File]::WriteAllBytes($path, $images[$filename])
    } catch {
        $failures.Add("$filename - $($_.Exception.Message)")
    }
}
if ($failures.Count -gt 0) {
    throw ('保存できなかった画像:' + [Environment]::NewLine + ($failures -join [Environment]::NewLine))
}

$csv = $items | ConvertTo-Csv -NoTypeInformation
[IO.File]::WriteAllLines((Join-Path $PSScriptRoot 'items.csv'), [string[]] $csv, [Text.UTF8Encoding]::new($false))
foreach ($key in $categories.Keys) {
    Write-Output "$($categories[$key].Name) $($counts[$key]) 件"
}
Write-Output "CSV $($items.Count) 件、画像 $($images.Count) 件"