@echo off
setlocal
set "NOVA_HOME=%~dp0"
set "PY=%~dp0base\python-e0780912ee374960\python.exe"
if not exist "%PY%" if not exist "%~dp0third_party\vendor\python.zip" (
  echo {"nova":"bootstrap","result":"missing-sdk","exit":4,"message":"Download the Windows x64 SDK release. For a source checkout copy its third_party/vendor directory here."}
  exit /b 4
)
if not exist "%PY%" (
  "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; $r=$env:NOVA_HOME; $f=Join-Path $r 'third_party\vendor\python.zip'; $h=(Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash; if ($h -ne 'e0780912ee37496035bfc81120cc18a0d93921842012d5e83a71b42110452965'){throw 'CPython SHA256 mismatch'}; Add-Type -AssemblyName System.IO.Compression.FileSystem; $d=Split-Path -Parent $env:PY; $t=$d+'-'+[guid]::NewGuid(); try { [IO.Compression.ZipFile]::ExtractToDirectory($f,$t); Add-Content -LiteralPath (Join-Path $t 'python313._pth') -Encoding Ascii -Value @('..\..\tools','..\..\third_party\_downloads\analysis'); try { [IO.Directory]::Move($t,$d) } catch { if (!(Test-Path -LiteralPath $env:PY)) {throw} } } finally { if (Test-Path -LiteralPath $t) { [IO.Directory]::Delete($t,$true) } }"
  if errorlevel 1 (
    echo {"nova":"bootstrap","result":"error","exit":4,"message":"Cannot verify or extract bundled CPython"}
    exit /b 4
  )
)
"%PY%" -X utf8 -B "%~dp0tools\nova.py" %*
exit /b %ERRORLEVEL%
