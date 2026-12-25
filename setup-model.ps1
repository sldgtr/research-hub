$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'setup-model.mjs')
exit $LASTEXITCODE
