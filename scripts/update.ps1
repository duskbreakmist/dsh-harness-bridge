#requires -Version 7.2
[CmdletBinding()]
param(
    [ValidatePattern('^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')]
    [string] $Tag,
    [switch] $CheckOnly,
    [switch] $Reinstall,
    [switch] $AllowDowngrade
)
$ErrorActionPreference = 'Stop'
function Test-DshVersionRange {
    param([string]$Version, [string]$Range)
    if ([string]::IsNullOrWhiteSpace($Version) -or [string]::IsNullOrWhiteSpace($Range)) { return $false }
    try { $ver = [semver]$Version.Trim() } catch { return $false }
    foreach ($branch in ($Range -split '\|\|')) {
        $trimmed = $branch.Trim()
        if ([string]::IsNullOrWhiteSpace($trimmed)) { return $false }
        $matched = $true
        foreach ($token in ($trimmed -split '\s+')) {
            if ($token -eq '*') { continue }
            if ($token -notmatch '^(>=|<=|>|<|=|\^|~)?(.+)$') { $matched = $false; break }
            $op = if ($Matches[1]) { $Matches[1] } else { '=' }
            try { $target = [semver]$Matches[2] } catch { $matched = $false; break }
            $ok = switch ($op) {
                '='  { $ver -eq $target }
                '>=' { $ver -ge $target }
                '<=' { $ver -le $target }
                '>'  { $ver -gt $target }
                '<'  { $ver -lt $target }
                '^'  {
                    $upper = if ($target.Major -gt 0) { [semver]"$($target.Major + 1).0.0-0" }
                        elseif ($target.Minor -gt 0) { [semver]"0.$($target.Minor + 1).0-0" }
                        else { [semver]"0.0.$($target.Patch + 1)-0" }
                    ($ver -ge $target) -and ($ver -lt $upper)
                }
                '~'  {
                    $upper = [semver]"$($target.Major).$($target.Minor + 1).0-0"
                    ($ver -ge $target) -and ($ver -lt $upper)
                }
                default { $false }
            }
            if (!$ok) { $matched = $false; break }
        }
        if ($matched) { return $true }
    }
    return $false
}
$repo = 'duskbreakmist/dsh-harness-bridge'
$package = 'harness-dsh-native'
$homeDir = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$profileDir = Join-Path $homeDir 'profiles/desktop'
$manifest = Join-Path $profileDir "node_modules/$package/package.json"
$cli = (Get-Command dsh.cmd -ErrorAction Stop).Source
$version = (& $cli --version | Out-String).Trim()
if ($LASTEXITCODE) { throw 'Unable to determine the Desktop CLI version.' }
$installed = if (Test-Path -LiteralPath $manifest) {
    (Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json).version
}
$lookup = @('release','view','--repo',$repo,'--json','tagName,assets,isDraft,isPrerelease')
if ($Tag) { $lookup += $Tag }
$release = & gh @lookup | ConvertFrom-Json
if ($LASTEXITCODE -or !$release -or $release.isDraft -or $release.isPrerelease) { throw 'Stable GitHub Release unavailable.' }
if ($release.tagName -notmatch '^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$') { throw 'Invalid release tag.' }
if ($Tag -and $Tag -cne $release.tagName) { throw 'Unexpected release tag.' }
$Tag = $release.tagName
$target = $Tag.Substring(1)
$name = "$package-$target.tgz"
$asset = @($release.assets | Where-Object { $_.name -ceq $name })
if ($asset.Count -ne 1) { throw 'Missing or ambiguous release package.' }
Write-Output "DSH $version | installed $installed | release $Tag"
if ($CheckOnly) { return }
if (!(Test-Path -LiteralPath (Join-Path $profileDir 'package.json'))) { throw 'Initialize DSH Desktop first.' }
if ($installed -eq $target -and !$Reinstall) { Write-Output 'Already installed.'; return }
if ($installed -and ([semver]$installed -gt [semver]$target) -and !$AllowDowngrade) { throw 'Use -AllowDowngrade for an explicit rollback.' }
$linked = Get-Item -LiteralPath (Split-Path $manifest) -ErrorAction SilentlyContinue
$sourceSpec = (Get-Content -Raw -LiteralPath (Join-Path $profileDir 'package.json') | ConvertFrom-Json).dependencies.$package
if ($sourceSpec -like 'link:*') {
    if (!$linked.LinkType) { throw 'Configured source link is missing.' }
    $source = (Get-Item -LiteralPath (Split-Path $PSScriptRoot)).FullName
    if ($linked.ResolveLinkTarget($true).FullName -ne $source) { throw 'Run update.ps1 from the linked checkout.' }
    $origin = git -C $source remote get-url origin
    if ($LASTEXITCODE -or $origin -notin @("https://github.com/$repo","https://github.com/$repo.git","git@github.com:$repo.git")) { throw 'Unexpected origin.' }
    $dirty = git -C $source status --porcelain
    if ($LASTEXITCODE -or $dirty) { throw 'Commit or set aside local work first.' }
    if ($installed -and ([semver]$installed -gt [semver]$target)) { throw 'Rollback a linked installation by checking out the intended tag explicitly.' }
    git -C $source fetch origin "refs/tags/$Tag" --no-tags
    if ($LASTEXITCODE) { throw 'Cannot fetch release.' }
    $next = git -C $source show FETCH_HEAD:package.json | ConvertFrom-Json
    if ($LASTEXITCODE -or $next.version -cne $target -or $next.name -cne $package -or
        !(Test-DshVersionRange -Version $version -Range ([string]$next.engines.dsh))) { throw 'Invalid target.' }
    git -C $source merge --ff-only FETCH_HEAD
    if ($LASTEXITCODE -or (Get-Content $manifest -Raw | ConvertFrom-Json).version -ne $target) { throw 'Linked update incomplete.' }
    Write-Output "Updated linked checkout to $Tag. Run scripts/reload-local.ps1 if Desktop is open."
    return
}
$desktop = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue
if ($desktop -and !$env:DSH_HOME) { throw 'Fully quit Desktop before installing a release archive.' }
# Keep the exact tarball. pnpm may reference it again when resolving this profile.
$cache = Join-Path $homeDir "bridge-releases/$Tag"
$null = New-Item -ItemType Directory -Path $cache -Force
$staging = Join-Path $cache ([guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $staging
& gh release download $Tag --repo $repo --dir $staging --pattern $name --pattern SHA256SUMS
if ($LASTEXITCODE) { throw 'Download failed. No changes made to the profile.' }
$sum = (Get-Content -LiteralPath (Join-Path $staging 'SHA256SUMS') -Raw).Trim()
if ($sum -cnotmatch ('^([0-9a-f]{64})  '+[regex]::Escape($name)+'$')) { throw 'Malformed checksum.' }
$expected = $Matches[1]
$download = Join-Path $staging $name
if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $expected) { throw 'Checksum mismatch.' }
if ($asset[0].digest -and $asset[0].digest -ne "sha256:$expected") { throw 'GitHub digest mismatch.' }
$pkg = tar -xOf $download package/package.json | ConvertFrom-Json
if ($LASTEXITCODE -or $pkg.name -cne $package -or $pkg.version -cne $target -or
    !(Test-DshVersionRange -Version $version -Range ([string]$pkg.engines.dsh))) {
    throw 'Package identity or exact DSH version mismatch.'
}
& (Join-Path $PSScriptRoot 'install-local.ps1') -Archive $download -Sha256 $expected -AllowDowngrade:$AllowDowngrade
