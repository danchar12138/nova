@echo off
rem nova command line entry. Runtime commands (run, ctl, ...) arrive in later phases; see docs/PLAN.md section 8.1.
python "%~dp0tools\nova.py" %*
exit /b %ERRORLEVEL%
