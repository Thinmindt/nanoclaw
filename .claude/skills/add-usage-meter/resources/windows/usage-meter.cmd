@echo off
rem The usage meter's hourly reading (add-usage-meter skill), run by the task in usage-meter-task.xml.
rem Claude Code's /usage reply goes straight from claude into the meter in WSL: no file holds it on the
rem way. cmd.exe pipes bytes as they are, so the reply reaches node unchanged. Set the four values below
rem for this machine.
set "DISTRO=nanoclaw"
set "LINUX_USER=nanoclaw"
set "CHECKOUT=/home/nanoclaw/nanoclaw"
set "OUT_DIR=/home/nanoclaw/exports/usage-meter"

claude -p "/usage" --output-format stream-json --verbose --no-session-persistence | wsl.exe -d %DISTRO% -u %LINUX_USER% -e node %CHECKOUT%/dist/usage-meter/usage-report-main.js %OUT_DIR%
