#requires -Version 7.2
[CmdletBinding()]
param(
    [string] $Archive,
    [ValidatePattern('^[0-9a-fA-F]{64}$')][string] $Sha256,
    [switch] $CheckOnly,
    [switch] $Offline,
    [switch] $MigrateOnly,
    [switch] $AllowDowngrade,
    [string] $Workspace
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
$repo = Split-Path $PSScriptRoot
$homeDir = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$profileDir = Join-Path $homeDir 'profiles/desktop'
$package = 'harness-dsh-native'
$installedDir = Join-Path $profileDir "node_modules/$package"
$patch = Join-Path $profileDir 'cordis.patch.yml'
$profileJson = Join-Path $profileDir 'package.json'
$cli = (Get-Command dsh.cmd -ErrorAction Stop).Source
if (!(Test-Path -LiteralPath $profileJson)) { throw 'Start DSH Desktop once to initialize the desktop profile.' }
$version = (& $cli --version | Out-String).Trim()
if ($LASTEXITCODE) { throw 'Cannot query the bundled DSH CLI.' }
if (!$Archive) {
    Push-Location $repo
    try {
        $dir = Join-Path $repo 'dist'
        $null = New-Item -ItemType Directory -Force -Path $dir
        $name = & npm.cmd pack --ignore-scripts --silent --pack-destination $dir
        if ($LASTEXITCODE -or $name -notmatch '^harness-dsh-native-[\d.]+\.tgz$') { throw 'Local packaging failed.' }
        $Archive = Join-Path $dir $name
        node scripts/check-package.mjs $Archive
        if ($LASTEXITCODE) { throw 'Failed archive validation.' }
    } finally { Pop-Location }
}
$Archive = (Resolve-Path -LiteralPath $Archive).Path
$hash = (Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash.ToLowerInvariant()
if ($Sha256 -and $hash -ne $Sha256) { throw 'Checksum mismatch.' }
$pkg = tar -xOf $Archive package/package.json | ConvertFrom-Json
if ($LASTEXITCODE -or $pkg.name -cne $package -or $pkg.version -notmatch '^\d+\.\d+\.\d+$' -or
    !(Test-DshVersionRange -Version $version -Range ([string]$pkg.engines.dsh)) -or $pkg.dsh.bundle.patch -cne './cordis.patch.yml') {
    throw 'Unexpected package or incompatible DSH version.'
}
$metadata = Get-Content -LiteralPath $profileJson -Raw | ConvertFrom-Json
$managed = $null -ne $metadata.dependencies.$package
$oldManifest = Join-Path $installedDir 'package.json'
if (Test-Path -LiteralPath $oldManifest) {
    $old = Get-Content -LiteralPath $oldManifest -Raw | ConvertFrom-Json
    if ($old.name -ne $package) { throw 'Other package at install location.' }
    if (!$AllowDowngrade -and [semver]$old.version -gt [semver]$pkg.version) { throw 'Use -AllowDowngrade for explicit rollback.' }
}
$prior = if (Test-Path -LiteralPath $patch) { [IO.File]::ReadAllText($patch) } else { '' }
# Only migrate the exact old inline bundle entry. Never rewrite unrelated plugin rows.
$legacy = '(?m)^- insert:\r?\n    - id: harness-dsh-native\r?\n      name: [''"]?harness-dsh-native[''"]?\r?\n      config:\r?\n        experimentRoot: ([^\r\n]+)(?=\r?$)'
$matchesOld = [regex]::Matches($prior,$legacy)
$next = $prior
if ($matchesOld.Count -eq 1) {
    $value = $matchesOld[0].Groups[1].Value
    $next = $prior.Replace($matchesOld[0].Value, "- id: harness-dsh-native" + [Environment]::NewLine + "  config:" + [Environment]::NewLine + "    experimentRoot: $value")
} elseif ($matchesOld.Count -gt 1 -or $prior -match '(?m)^[ \t]{2,}- id: harness-dsh-native[ \t]*\r?$') {
    throw 'Ambiguous manual registration. Check the desktop patch before installing.'
}
if ($Workspace) {
    if ($next -match '(?m)^- id: harness-dsh-native\s*$') { throw 'A workspace is already configured. Omit -Workspace to preserve it.' }
    $absolute = [IO.Path]::GetFullPath($Workspace)
    if ($absolute -match '[\r\n]' -or $absolute -eq [IO.Path]::GetPathRoot($absolute) -or $absolute.StartsWith('\\')) { throw 'Use a dedicated local directory.' }
    $next += [Environment]::NewLine + "- id: harness-dsh-native" + [Environment]::NewLine + "  config:" + [Environment]::NewLine + '    experimentRoot: ' + (ConvertTo-Json -Compress -InputObject $absolute) + [Environment]::NewLine
}
Write-Output "DSH $version | $package $($pkg.version) | managed=$managed | legacy=$($matchesOld.Count) | SHA256 $hash"
if ($CheckOnly) { return }
if ($MigrateOnly -and (!$managed -or $metadata.dsh.profile.bundles -notcontains $package -or $Workspace -or !$old)) {
    throw 'Migration requires an existing enabled package and preserves its workspace.'
}
if ($MigrateOnly -and $prior -ceq $next) { Write-Output 'No migration needed.'; return }
if ($Workspace) {
    foreach ($path in @($absolute, "$absolute.dsh-harness-queue")) {
        $null = New-Item -ItemType Directory -Path $path -Force
    }
}
$backup = Join-Path $homeDir ('bridge-backups/' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $backup
foreach ($file in 'package.json','cordis.patch.yml','pnpm-lock.yaml','pnpm-workspace.yaml') {
    $src = Join-Path $profileDir $file
    if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination $backup }
}
Write-Output "Profile backup: $backup"
if (!$MigrateOnly) {
    $cache = Join-Path $homeDir "bridge-releases/$($pkg.version)/$hash"
    $null = New-Item -ItemType Directory -Force -Path $cache
    $archivePath = Join-Path $cache "$package-$($pkg.version).tgz"
    if (!(Test-Path -LiteralPath $archivePath)) { Copy-Item -LiteralPath $Archive -Destination $archivePath }
    if ((Get-FileHash -LiteralPath $archivePath).Hash -ne $hash) { throw 'Cache integrity error.' }
    $arguments = @('plugin','--profile','desktop','add',$archivePath)
    if ($Offline) { $arguments += '--offline' }
    & $cli @arguments
    if ($LASTEXITCODE) { throw 'DSH install failed. Fully quit Desktop and inspect the backup before retrying.' }
    $pkgNow = Get-Content -LiteralPath $oldManifest -Raw | ConvertFrom-Json
    $after = Get-Content -LiteralPath $profileJson -Raw | ConvertFrom-Json
    if ($pkgNow.version -ne $pkg.version -or $after.dsh.profile.bundles -notcontains $package) {
        throw 'Desktop did not enable the expected package.'
    }
}
if ($prior -cne $next) {
    if ((Test-Path -LiteralPath $patch) -and [IO.File]::ReadAllText($patch) -cne $prior) { throw 'Patch changed during installation. Review the saved backup.' }
    $temp = "$patch.$([guid]::NewGuid().ToString('N')).tmp"
    [IO.File]::WriteAllText($temp,$next)
    [IO.File]::Move($temp,$patch,$true)
}
if ($MigrateOnly) { Write-Output 'Preserved existing install and migrated the workspace configuration.'; return }
Write-Output "Installed $package $($pkg.version). Start Desktop to activate it."
