param([string]$BlendFile)

$ErrorActionPreference = 'Stop'
$blender = $env:P3C_BLENDER
if (-not $blender) {
    $blender = Join-Path $env:ProgramFiles 'Blender Foundation/Blender 5.0/blender.exe'
}
if (-not (Test-Path -LiteralPath $blender -PathType Leaf)) {
    throw 'Blender was not found. Set P3C_BLENDER to the path of blender.exe.'
}

$userResources = Join-Path $PSScriptRoot 'data/blender-mcp/blender-user'
$addon = Join-Path $userResources 'scripts/addons/blender_mcp.py'
if (-not (Test-Path -LiteralPath $addon -PathType Leaf)) {
    throw 'The project Blender MCP add-on is missing. See README.md for setup.'
}
if (Get-NetTCPConnection -State Listen -LocalPort 9876 -ErrorAction SilentlyContinue) {
    throw 'Port 9876 is already in use. Use the Blender MCP session that is already open.'
}

$arguments = @('--factory-startup', '--addons', 'blender_mcp')
if ($BlendFile) {
    $scene = Get-Item -LiteralPath $BlendFile
    if ($scene.PSIsContainer -or $scene.Extension -ne '.blend') {
        throw 'Pass the path to a .blend scene.'
    }
    $arguments += '"' + $scene.FullName + '"'
}

Start-Process -FilePath $blender -ArgumentList $arguments -WorkingDirectory $PSScriptRoot -WindowStyle Normal -Environment @{
    BLENDER_USER_RESOURCES = $userResources
    BLENDER_USER_ADDONS = $null
    BLENDER_USER_CONFIG = $null
    BLENDER_USER_SCRIPTS = $null
    BLENDER_USER_EXTENSIONS = $null
}
