@echo off
chcp 65001 >nul
title datamoshhhhh - 本地版
cd /d "%~dp0"
setlocal

echo.
echo  ==========================================
echo    datamoshhhhh - 浏览器里的 datamosh 编辑器
echo  ==========================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo  [错误] 没检测到 Node.js
    echo         请先安装: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

if not exist "node_modules\" (
    echo  [1/2] 首次运行，正在安装依赖（几分钟）...
    echo.
    where pnpm >nul 2>nul
    if errorlevel 1 (
        call npm install
    ) else (
        call pnpm install
    )
    if errorlevel 1 (
        echo.
        echo  [错误] 依赖安装失败，请检查网络后重试
        echo.
        pause
        exit /b 1
    )
) else (
    echo  [1/2] 依赖已就绪
)

echo  [2/2] 正在启动本地服务器...
echo.
echo   地址: http://localhost:5199
echo   关闭此窗口即停止服务
echo.

call npx --no-install vite --host --port 5199 --open

echo.
echo  服务已停止
pause
