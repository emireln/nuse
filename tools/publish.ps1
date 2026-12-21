$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$version = $env:NUSE_VERSION
$repository = $env:GITHUB_REPOSITORY
$commit = $env:GITHUB_SHA
$tag = "v$version"
if ($version -notmatch '^\d+\.\d+\.\d+$' -or !$repository -or !$commit) { throw 'Missing release metadata' }
$bundle = Join-Path $PSScriptRoot '../src-tauri/target/release/bundle/nsis'
$installers = @(Get-ChildItem -LiteralPath $bundle -Filter "*${version}*setup.exe")
if ($installers.Count -ne 1) { throw "Expected one installer for $version" }
$installer = $installers[0]
$signature = "$($installer.FullName).sig"
$feedUrl = "https://github.com/$repository/releases/download/$tag/$($installer.Name)"
$now = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
$publicFiles = New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot '../generated/release')
$json = Join-Path $publicFiles.FullName 'latest.json'
$yaml = Join-Path $publicFiles.FullName 'latest.yml'
$sha512 = [Convert]::ToBase64String([Convert]::FromHexString((Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA512).Hash))
@{
    version = $version
    pub_date = $now
    platforms = @{
        'windows-x86_64' = @{ url = $feedUrl; signature = (Get-Content -LiteralPath $signature -Raw).Trim() }
    }
} | ConvertTo-Json -Depth 7 | Set-Content -Encoding utf8NoBOM $json
@"
version: $version
files:
  - url: $feedUrl
    sha512: $sha512
    size: $($installer.Length)
path: $($installer.Name)
sha512: $sha512
releaseDate: '$now'
"@ | Set-Content -Encoding utf8NoBOM $yaml

$PSNativeCommandUseErrorActionPreference = $false
$existing = gh release view $tag --repo $repository --json isDraft,targetCommitish,assets 2>$null
$found = $LASTEXITCODE -eq 0
$PSNativeCommandUseErrorActionPreference = $true
if ($found) {
    $existing = $existing | ConvertFrom-Json
    if (!$existing.isDraft) {
        $expected = @($installer.Name, "$($installer.Name).sig", 'latest.json', 'latest.yml')
        $missing = @($expected | Where-Object { $_ -notin $existing.assets.name })
        if ($existing.targetCommitish -ne $commit -or $missing.Count) {
            throw "$tag is already published with a different commit or incomplete assets"
        }
        Write-Output "$tag is already published from this commit."
        return
    }
}
if (!$found) {
    gh release create $tag --repo $repository --draft --title "Nuse $version" --target $commit --generate-notes
}
gh release upload $tag $installer.FullName $signature $json $yaml --repo $repository --clobber
gh release edit $tag --repo $repository --draft=false --latest
