@echo off
chcp 65001 >nul
title Supermosh - 光流后端
cd /d "%~dp0"
setlocal

echo.
echo  ==========================================
echo    Supermosh 光流 datamosh 后端
echo  ==========================================
echo.
echo   算法: Datamoshing with Optical Flow
echo         (SIGGRAPH Asia 2023 Posters)
echo   依赖: Practical-RIFE + ffmpeg
echo.

rem 想固定用某个解释器，就取消下面这行的注释并改成你的路径
rem set PY=D:\path\to\python.exe
if not defined PY set PY=python

rem 想固定 RIFE 目录，就设这个环境变量
rem set SUPERMOSH_RIFE_DIR=D:\path\to\Practical-RIFE

"%PY%" -c "import torch" >nul 2>nul
if errorlevel 1 (
    echo  [错误] 当前 Python 没有装 torch
    echo         先执行: pip install torch numpy opencv-python
    echo.
    pause
    exit /b 1
)

echo   地址: http://127.0.0.1:5198
echo   关掉此窗口即停止服务
echo.

"%PY%" "%~dp0flow_dmosh\server.py" --port 5198

echo.
echo  服务已停止
pause
