param([switch]$All)
$nousRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
Push-Location -LiteralPath $nousRoot
try {
    & bun run check
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if ($All) {
        & bun run test
        exit $LASTEXITCODE
    }
} finally {
    Pop-Location
}
