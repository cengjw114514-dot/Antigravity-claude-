<#
.SYNOPSIS
  One-click Fail-Closed launcher for Claude Code + ag-claude-bridge (Plan A).
.DESCRIPTION
  1. Auto-initializes target project (.mcp.json, .claude/settings.local.json, CLAUDE.md, .git/info/exclude) if not configured yet.
  2. Checks Git branch safety (warns/offers to create a feature branch if on main/master).
  3. Launches Claude Code STRICTLY through C:\Users\Admin\.claude-official\claude-safe.ps1 (Fail-Closed anti-ban check),
     passing `--dangerously-load-development-channels server:antigravity-bridge` without altering proxy/IP/isolation checks.
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$ProjectDir = '',

    [string[]]$Gate = @(),

    [string]$Branch = '',

    [int]$MaxRounds = 3,

    [int]$Cooldown = 20,

    [int]$TaskTimeoutSec = 1800,

    [ValidateSet('low', 'medium', 'high', 'xhigh', 'max', 'default')]
    [string]$Effort = 'high',

    [string]$SafeLauncher = '',

    [switch]$Reinit,

    [switch]$CheckOnly,

    [switch]$AllowMain,

    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraClaudeArgs = @()
)

$ErrorActionPreference = 'Stop'

# Resolve bridge root relative to this script
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$bridgeRoot = Split-Path -Parent $scriptDir
$initScript = Join-Path $bridgeRoot 'src\init-project.mjs'
$bridgeServer = Join-Path $bridgeRoot 'src\bridge-server.mjs'

if (-not (Test-Path $initScript) -or -not (Test-Path $bridgeServer)) {
    Write-Host "[ERROR] Bridge files not found under: $bridgeRoot" -ForegroundColor Red
    exit 1
}

# 1. Resolve target project directory
if ([string]::IsNullOrWhiteSpace($ProjectDir)) {
    $ProjectDir = (Get-Location).Path
}
if (-not (Test-Path $ProjectDir -PathType Container)) {
    Write-Host "[ERROR] Target project directory does not exist: $ProjectDir" -ForegroundColor Red
    exit 1
}
$ProjectDir = (Resolve-Path $ProjectDir).Path

# 2. Enforce Fail-Closed anti-ban launcher (NEVER bypass claude-safe.ps1)
if ([string]::IsNullOrWhiteSpace($SafeLauncher)) {
    $SafeLauncher = Join-Path $env:USERPROFILE '.claude-official\claude-safe.ps1'
}
if (-not (Test-Path $SafeLauncher -PathType Leaf)) {
    Write-Host "[BLOCKED] Anti-ban safe launcher not found: $SafeLauncher" -ForegroundColor Red
    Write-Host "[BLOCKED] Refusing to fall back to raw claude.exe to protect your account." -ForegroundColor Red
    exit 1
}

# 3. Verify Node.js is available
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Host "[ERROR] Node.js (v18+) not found in PATH." -ForegroundColor Red
    exit 1
}

Write-Host "============================================================" -ForegroundColor DarkCyan
Write-Host "  ag-claude-bridge One-Click Safe Launcher (Plan A)" -ForegroundColor Cyan
Write-Host "  Project : $ProjectDir" -ForegroundColor Gray
Write-Host "  Effort  : $Effort (override with -Effort medium|high|xhigh|default)" -ForegroundColor Gray
Write-Host "  Guard   : $SafeLauncher" -ForegroundColor Gray
Write-Host "============================================================" -ForegroundColor DarkCyan

# 4. Auto-initialize project if .mcp.json does not register antigravity-bridge yet
$mcpPath = Join-Path $ProjectDir '.mcp.json'
$needsInit = $Reinit.IsPresent
if (-not $needsInit) {
    if (-not (Test-Path $mcpPath)) {
        $needsInit = $true
    } else {
        try {
            $mcpObj = Get-Content -Path $mcpPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if (-not $mcpObj.mcpServers -or -not ($mcpObj.mcpServers.PSObject.Properties.Name -contains 'antigravity-bridge')) {
                $needsInit = $true
            }
        } catch {
            $needsInit = $true
        }
    }
}

if ($needsInit) {
    Write-Host "[INIT] Configuring ag-claude-bridge in target project..." -ForegroundColor Cyan
    $initArgs = @(
        $initScript,
        $ProjectDir,
        '--max-rounds', ([string]$MaxRounds),
        '--cooldown', ([string]$Cooldown),
        '--task-timeout-sec', ([string]$TaskTimeoutSec)
    )
    foreach ($g in $Gate) {
        if (-not [string]::IsNullOrWhiteSpace($g)) {
            $initArgs += '--gate'
            $initArgs += $g
        }
    }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & $nodeCmd.Source @initArgs
    $initExit = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($initExit -ne 0) {
        Write-Host "[ERROR] Project initialization failed (exit $initExit)." -ForegroundColor Red
        exit $initExit
    }
    Write-Host "[OK] Project bridge config ready (.mcp.json, .claude/, .git/info/exclude)." -ForegroundColor Green
} else {
    Write-Host "[OK] Existing antigravity-bridge config detected in .mcp.json." -ForegroundColor Green
}

# 5. Git branch safety check
$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if ($gitCmd) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $isRepo = (& $gitCmd.Source -C $ProjectDir rev-parse --is-inside-work-tree 2>$null)
    $ErrorActionPreference = $prevEap

    if ($isRepo -eq 'true') {
        if (-not [string]::IsNullOrWhiteSpace($Branch)) {
            Write-Host "[GIT] Switching to branch: $Branch" -ForegroundColor Cyan
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            & $gitCmd.Source -C $ProjectDir checkout -B $Branch
            $gitExit = $LASTEXITCODE
            $ErrorActionPreference = $prevEap
            if ($gitExit -ne 0) {
                Write-Host "[ERROR] Failed to switch to branch '$Branch'." -ForegroundColor Red
                exit $gitExit
            }
        }

        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        $currentBranch = (& $gitCmd.Source -C $ProjectDir branch --show-current 2>$null)
        $ErrorActionPreference = $prevEap

        if (($currentBranch -eq 'main' -or $currentBranch -eq 'master') -and (-not $AllowMain) -and (-not $CheckOnly)) {
            Write-Host "[WARN] Current Git branch is '$currentBranch'. Antigravity dispatcher blocks edits on main/master." -ForegroundColor Yellow
            $newBranch = Read-Host "Enter a feature branch name to create/switch now (e.g. feat/claude-work), or press Enter to stay"
            if (-not [string]::IsNullOrWhiteSpace($newBranch)) {
                $prevEap = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                & $gitCmd.Source -C $ProjectDir checkout -B $newBranch.Trim()
                $gitExit = $LASTEXITCODE
                $ErrorActionPreference = $prevEap
                if ($gitExit -ne 0) {
                    Write-Host "[ERROR] Failed to create/switch branch '$newBranch'." -ForegroundColor Red
                    exit $gitExit
                }
                $currentBranch = $newBranch.Trim()
            }
        }
        if ($currentBranch) {
            Write-Host "[OK] Git branch: $currentBranch" -ForegroundColor Green
        }
    }
}

# 6. Pre-flight check or full launch strictly via claude-safe.ps1
Push-Location $ProjectDir
try {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    if ($CheckOnly) {
        Write-Host "[CHECK] Running claude-safe.ps1 --check-only ..." -ForegroundColor Cyan
        & $SafeLauncher --check-only
        $code = $LASTEXITCODE
        $ErrorActionPreference = $prevEap
        exit $code
    }

    Write-Host "[LAUNCH] Starting Claude Code via claude-safe.ps1 with antigravity-bridge channel..." -ForegroundColor Cyan
    Write-Host "[TIP] First launch in a project: accept Folder Trust -> Use MCP server -> Local dev channel." -ForegroundColor DarkGray
    $claudeArgs = @(
        '--dangerously-load-development-channels',
        'server:antigravity-bridge'
    )
    if ($Effort -ne 'default') {
        $claudeArgs += '--effort'
        $claudeArgs += $Effort
    }
    if ($ExtraClaudeArgs.Count -gt 0) {
        $claudeArgs += $ExtraClaudeArgs
    }

    & $SafeLauncher @claudeArgs
    $code = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    exit $code
} finally {
    Pop-Location
}
