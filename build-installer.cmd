@echo off
rem Builds Gaia Desktop (release) with the installers (MSI and NSIS setup).
rem A running Gaia is closed first: the linker cannot overwrite a locked gaia.exe.
rem Without TAURI_SIGNING_PRIVATE_KEY the updater artifacts are skipped, so the
rem installers build on a machine that does not hold the release key.
setlocal
cd /d "%~dp0"

tasklist /fi "imagename eq gaia.exe" 2>nul | find /i "gaia.exe" >nul
if not errorlevel 1 (
  echo Gaia is running - closing it...
  taskkill /im gaia.exe >nul 2>&1
  timeout /t 3 /nobreak >nul
  taskkill /f /im gaia.exe >nul 2>&1
  timeout /t 1 /nobreak >nul
)

echo Building Gaia Desktop with installers...
if defined TAURI_SIGNING_PRIVATE_KEY (
  call npm run build:desktop
) else (
  echo No signing key: building without updater artifacts.
  call npm run build:desktop -- --config src-tauri/tauri.nosign.conf.json
)
if errorlevel 1 (
  echo.
  echo Build failed.
  pause
  exit /b 1
)

echo.
echo Installers: %~dp0src-tauri\target\release\bundle
pause
