@echo off
cd /d "%~dp0"
python -m pip install -q -r requirements.txt
tailscale serve --bg 8765
python receiver.py
pause
