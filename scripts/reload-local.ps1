#requires -Version 7.2
$ErrorActionPreference = 'Stop'
$source = (Get-Item -LiteralPath (Split-Path -Parent $PSScriptRoot)).FullName
$dshRoot = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$profile = Join-Path $dshRoot 'profiles/desktop'
$link = Get-Item -LiteralPath (Join-Path $profile 'node_modules/harness-dsh-native')
$target = $link.ResolveLinkTarget($true)
if (!$target -or ![string]::Equals($target.FullName, $source, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The DSH desktop profile does not link directly to this checkout.'
}
if (!(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)) {
    throw 'Start DSH Desktop before requesting a hot reload.'
}

# DSH compares the patch contents before reconciling. Only change a YAML comment.
$patch = Join-Path $profile 'cordis.patch.yml'
$previous = [IO.File]::ReadAllText($patch)
$marker = '# harness-dsh-native reload: ' + [guid]::NewGuid().ToString('N')
$pattern = '(?m)^# harness-dsh-native reload: [0-9a-f]{32}(?=\r?$)'
if ($previous -match $pattern) {
    $next = [regex]::Replace($previous, $pattern, $marker)
} else {
    $newline = if ($previous.Contains("`r`n")) { "`r`n" } else { "`n" }
    $next = $previous.TrimEnd("`r", "`n") + $newline + $marker + $newline
}
$temporary = $patch + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
try {
    [IO.File]::WriteAllText($temporary, $next)
    if ([IO.File]::ReadAllText($patch) -cne $previous) {
        throw 'The profile patch changed during this operation. Retry from the latest patch.'
    }
    [IO.File]::Move($temporary, $patch, $true)
} finally {
    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
}
Write-Output 'Hot reload requested. Verify the changed plugin behavior in DSH after the profile watcher applies it.'
