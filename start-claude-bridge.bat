@echo off
setlocal
chcp 65001 >nul

set "TARGET_DIR=%~1"
if "%TARGET_DIR%"=="" (
    echo ============================================================
    echo   ag-claude-bridge One-Click Safe Launcher
    echo   Tip: You can also drag-and-drop a project folder onto this .bat
    echo ============================================================
    set /p "TARGET_DIR=Enter target project folder path (or leave empty for current dir): "
)

if "%TARGET_DIR%"=="" (
    set "TARGET_DIR=%CD%"
)

:: Strip surrounding quotes if pasted
set "TARGET_DIR=%TARGET_DIR:"=%"

powershell.exe -NoLogo -NoExit -ExecutionPolicy Bypass -File "%~dp0scripts\start-claude-bridge.ps1" -ProjectDir "%TARGET_DIR%"
endlocal
