@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0" || (pause & exit /b 1)

where.exe node.exe >nul 2>&1 || goto :missingNode
where.exe npm.cmd >nul 2>&1 || goto :missingNode

rem Check before Vite starts the API and background monitors.
node -e "require('node:net').createServer().on('error', () => process.exit(1)).listen(9632, '127.0.0.1', function () { this.close() })"
if errorlevel 1 (
    echo 无法使用端口 9632。若交易工作台已在运行，请直接访问 http://127.0.0.1:9632/
    echo 如需改用本脚本启动，请先停止原来的服务。
    goto :failed
)

if not exist "node_modules\" (
    echo 首次启动，正在安装依赖...
    call npm.cmd ci
    if errorlevel 1 goto :failed
)

echo 正在启动交易工作台，请保留此窗口。按 Ctrl+C 可停止服务。
call npm.cmd run dev -- --open
if errorlevel 1 goto :failed
popd
exit /b 0

:missingNode
echo 找不到 Node.js 或 npm。请安装 Node.js 22.21 以上的 22.x 版本，或 24.5 及以上版本。
:failed
popd
pause
exit /b 1
