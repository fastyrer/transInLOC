@echo off
setlocal

cd /d "%~dp0\.."

set /p TRANSINLOC_URL=Transfer URL: 
set /p TRANSINLOC_OUT=Output folder (blank = current folder): 

if "%TRANSINLOC_OUT%"=="" set TRANSINLOC_OUT=.

node .\src\cli.js receive "%TRANSINLOC_URL%" --out "%TRANSINLOC_OUT%" --parallel 8
pause
