# Dot-source this file: . ./dev.ps1
param([ValidateSet('env', 'init', 'status')][string]$Action = 'env')
$nousRoot = $PSScriptRoot
$nousTemp = Join-Path $nousRoot 'temp'
$nousDirectories = @{
    TEMP = 'runtime'; TMP = 'runtime'; TMPDIR = 'runtime'
    BUN_INSTALL_CACHE_DIR = 'cache/bun'
    npm_config_cache = 'cache/npm'
    UV_CACHE_DIR = 'cache/uv'
    UV_PYTHON_INSTALL_DIR = 'tools/python'
    XDG_CACHE_HOME = 'cache/xdg'
    ZVEC_GREP_HOME = 'tools/zvec-grep/runtime'
    ZVEC_GREP_MODEL_CACHE = 'tools/zvec-grep/models'
}
foreach ($nousEntry in $nousDirectories.GetEnumerator()) {
    $nousDirectory = Join-Path $nousTemp $nousEntry.Value
    New-Item -ItemType Directory -Force -Path $nousDirectory | Out-Null
    [Environment]::SetEnvironmentVariable($nousEntry.Key, $nousDirectory, 'Process')
}
foreach ($nousBin in @((Join-Path $nousTemp 'tools/zvec-grep/node_modules/@zvec/zvec-grep/bin'), (Join-Path $nousTemp 'tools/codegraph/node_modules/.bin'))) {
    if (($env:PATH -split [IO.Path]::PathSeparator) -notcontains $nousBin) {
        $env:PATH = $nousBin + [IO.Path]::PathSeparator + $env:PATH
    }
}
if ($Action -eq 'env') { return }
$nousUv = Get-Command uv -CommandType Application -ErrorAction Stop | Select-Object -First 1
Push-Location -LiteralPath $nousRoot
try {
    & $nousUv.Source run --no-project --with tomlkit python -B (Join-Path $nousRoot 'scripts/workspace.py') $Action
    if ($LASTEXITCODE -ne 0) { throw '工作区检索工具配置失败。' }
} finally {
    Pop-Location
}
