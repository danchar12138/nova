@echo off
rem Nova command line entry.
python "%~dp0tools\nova.py" %*
exit /b %ERRORLEVEL%
