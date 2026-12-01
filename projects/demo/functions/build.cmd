@echo off
rem Step 45 - build this project's function plugins (Windows, MinGW-w64 gcc), then functions.json for the studio.
rem   every *.c here -> <name>.dll (needs only spm_api.h); spm_rt --functions . loads them with the runtime's own
rem   loader and version check and writes the list the N02 palette and the compiler read.
rem SPM_API_DIR (folder of spm_api.h) and SPM_RT (spm_rt.exe) can point elsewhere; the defaults are this repository's.
setlocal
cd /d "%~dp0"
if not defined SPM_API_DIR set SPM_API_DIR=..\..\..\runtime\include
if not defined SPM_RT set SPM_RT=..\..\..\runtime\build-win\spm_rt.exe
where gcc >nul 2>nul
if errorlevel 1 (
  echo gcc not found - install MinGW-w64 ^(64-bit^) and put its bin folder on PATH, or copy a built .dll here.
  goto describe
)
for %%c in (*.c) do (
  gcc -shared -O2 -std=c11 -Wall -Wextra -Werror -fvisibility=hidden -static-libgcc -I"%SPM_API_DIR%" -o "%%~nc.dll" "%%c" || exit /b 1
  echo built %%~nc.dll
)
:describe
"%SPM_RT%" --functions . > functions.json.tmp || (del functions.json.tmp & exit /b 1)
move /y functions.json.tmp functions.json >nul
echo functions.json written
