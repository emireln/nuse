$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$engine = Join-Path $root 'vendor/winutil'
$generated = New-Item -ItemType Directory -Force (Join-Path $root 'generated')
Push-Location $engine
try {
    & ./Compile.ps1
    $text = Get-Content -LiteralPath ./winutil.ps1 -Raw
    $tokens = $parseErrors = $null
    $null = [System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count) { throw ($parseErrors -join "`n") }
    [IO.File]::WriteAllText((Join-Path $generated.FullName 'winutil.ps1'), $text, [Text.UTF8Encoding]::new($true))
    $sections = [ordered]@{ apps = 'applications'; tweaks = 'tweaks'; features = 'feature'; appx = 'appx' }
    $catalog = @(
        foreach ($section in $sections.Keys) {
            $data = Get-Content -LiteralPath "./config/$($sections[$section]).json" -Raw | ConvertFrom-Json -AsHashtable
            foreach ($entry in $data.GetEnumerator()) {
                $value = $entry.Value
                $id = if ($section -eq 'apps') { "WPFInstall$($entry.Key)" } else { $entry.Key }
                [ordered]@{
                    id = $id
                    section = $section
                    title = $value.Content
                    category = $value.category ?? $value.Category
                    kind = if ($value.Type) { $value.Type } else { 'Selection' }
                    winget = $value.winget
                    source = $value.source ?? 'winget'
                    link = $value.link
                }
            }
        }
    )
    $presets = Get-Content -LiteralPath ./config/preset.json -Raw | ConvertFrom-Json -AsHashtable
    [ordered]@{ items = $catalog; presets = $presets } | ConvertTo-Json -Depth 12 -Compress |
        Set-Content -Encoding utf8NoBOM -LiteralPath (Join-Path $generated.FullName 'catalog.json')
} finally {
    Pop-Location
}
