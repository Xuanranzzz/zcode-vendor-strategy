# run-apply.ps1 - SessionStart hook launcher: prefer node, fall back to ZCode's bundled Electron runtime.
#
# Why: the hook originally hardcoded "command": "node", which silently fails on machines without node
#      (no error, no auto-reapply). ZCode desktop is Electron itself, so setting ELECTRON_RUN_AS_NODE=1
#      makes ZCode.exe act as node (verified: runs .mjs ESM, behaves like node). Order:
#        1) node on PATH            -> use node
#        2) else ZCode.exe          -> ELECTRON_RUN_AS_NODE=1 + ZCode.exe
#      If neither is available, exit 0 silently - never block ZCode startup.
#
# Called by hooks.json as:
#   powershell -NoProfile -ExecutionPolicy Bypass -File <this file> -ScriptDir "<plugin scripts dir>"

param(
  [Parameter(Mandatory = $true)][string]$ScriptDir
)

$ErrorActionPreference = 'SilentlyContinue'
$apply = Join-Path $ScriptDir 'apply-retry.mjs'

function Invoke-NodeLike {
  param([string]$Exe, [bool]$AsElectron)
  if ($AsElectron) { $env:ELECTRON_RUN_AS_NODE = '1' }
  & $Exe $apply auto
  $code = $LASTEXITCODE
  if ($AsElectron) { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
  exit $code
}

# 1) node on PATH
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if ($node) { Invoke-NodeLike -Exe $node -AsElectron $false }

# 2) Fallback: locate ZCode.exe (Electron runtime) from the config's zcode.cjs path
$cfg = Join-Path $env:USERPROFILE '.zcode\retry-strategy-config.json'
if (Test-Path $cfg) {
  try {
    $json = Get-Content $cfg -Raw | ConvertFrom-Json
    # zcodeCjs = <install>\resources\glm\zcode.cjs -> up 3 levels to install dir
    $install = Split-Path (Split-Path (Split-Path $json.zcodeCjs) -Parent) -Parent
    $zcodeExe = Join-Path $install 'ZCode.exe'
    if (Test-Path $zcodeExe) { Invoke-NodeLike -Exe $zcodeExe -AsElectron $true }
  } catch { }
}

# 3) Explicit Electron via env var (custom install location)
if ($env:ZCODE_ELECTRON -and (Test-Path $env:ZCODE_ELECTRON)) {
  Invoke-NodeLike -Exe $env:ZCODE_ELECTRON -AsElectron $true
}

# No runtime found: exit 0 silently, never block ZCode startup (same contract as auto mode)
exit 0
