param(
    [ValidateRange(1024,65535)][int]$Port = 8019,
    [switch]$OpenBrowser
)
$ErrorActionPreference = 'Stop'
$env:P3C_PORT = [string]$Port
if (-not $env:P3C_CODEX) {
    $env:P3C_CODEX = Get-Process -Name 'codex' -ErrorAction SilentlyContinue | Where-Object Path | Select-Object -First 1 -ExpandProperty Path
    if (-not $env:P3C_CODEX) {
        $taskCandidates = Get-AppxPackage '*Codex*' | Where-Object {$_.Name -eq 'OpenAI.Codex'}
        foreach ($taskPackage in $taskCandidates) {
            $taskCandidate = Join-Path $taskPackage.InstallLocation 'app/resources/codex.exe'
            if (Test-Path -LiteralPath $taskCandidate -PathType Leaf) { $env:P3C_CODEX=$taskCandidate; break }
        }
    }
}
$taskNode = $null
$projectNode = Join-Path $PSScriptRoot 'data/node-env/node.exe'
if (Test-Path -LiteralPath $projectNode -PathType Leaf) {
    $taskNode = [pscustomobject]@{ Source = $projectNode }
} else {
    $taskNode = Get-Command node -ErrorAction SilentlyContinue
}
if (-not $taskNode) {
    $taskNodePath = Get-AppxPackage 'OpenAI.CodexPrimaryRuntime*' |
        Sort-Object Version -Descending |
        ForEach-Object { Join-Path $_.InstallLocation 'dependencies/node/bin/node.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Select-Object -First 1
    if (-not $taskNodePath) { throw 'Node.js 24 was not found.' }
} else {
    $taskNodePath = $taskNode.Source
}
$taskVersion = & $taskNodePath -p "process.versions.node.split('.')[0]"
if ([int]$taskVersion -lt 24) { throw 'Node.js 24 or later is required.' }
if ($OpenBrowser) { Start-Process ('http://127.0.0.1:'+$Port) }
& $taskNodePath (Join-Path $PSScriptRoot 'src/server.mjs')
exit $LASTEXITCODE
