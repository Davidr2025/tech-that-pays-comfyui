@echo off
rem Double-click once: lets the CEO dashboard start the helper when you ask for a script.
cd /d "%~dp0"
python subscribr_helper.py install
pause
