param(
    [string]$Config = (Join-Path $PSScriptRoot '..\config\gateway.local.yaml'),
    [switch]$Doctor
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
Push-Location -LiteralPath $root
try {
    uv sync --locked --python 3.12
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if ($Doctor) { uv run --locked lmo --config $Config doctor }
    else { uv run --locked lmo --config $Config serve }
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
