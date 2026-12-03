param(
    [ValidateSet('preview', 'apply', 'restore')]
    [string]$Action = 'preview',
    [string]$Config = (Join-Path $PSScriptRoot '..\config\gateway.local.yaml')
)
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
Push-Location -LiteralPath $root
try {
    uv run --locked lmo --config $Config codex $Action --project $root
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
