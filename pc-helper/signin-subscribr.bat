@echo off
rem Double-click once to sign in to Subscribr in the helper's own Chrome profile.
cd /d "%~dp0"
python subscribr_helper.py signin
pause
