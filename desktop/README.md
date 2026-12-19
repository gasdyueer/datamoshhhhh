# datamoshhhhh 桌面壳（nsh / Windows）

用 [nsh](https://nsh.dev) 把 `datamoshhhhh` 的 Web 前端（`../dist`）包成 Windows 桌面应用。壳层很薄：Rust 侧（`ext/datamoshhhhh-native`）在 `127.0.0.1` 随机端口起一个只读静态文件服务器，TSX 侧（`App.tsx`）用一个全窗口 `WebView` 加载它。

## 目录

```text
desktop/
├── nsh.json                          应用清单（id: com.gasdyueer.datamoshhhhh，version 0.1.0）
├── App.tsx                           TSX 入口：Window + WebView，失败时显示中文错误与重试
├── tsconfig.json
├── icon.svg                          应用图标（nsh package / nsh run 使用）
├── build-windows.ps1                 Windows 构建 + 打包 + 同步 dist 脚本
└── ext/datamoshhhhh-native/          Rust nshm：本地静态服务器
    ├── Cargo.toml
    └── src/lib.rs
```

## 静态服务器

- 监听 `127.0.0.1` 的随机空闲端口，每个连接一个线程，不阻塞。
- 所有响应（200 / 206 / 404 / 405 / 416）都带：

  ```text
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  ```

  页面因此 `crossOriginIsolated === true`，`SharedArrayBuffer` 可用（ffmpeg.wasm 需要）。
- 支持 `Range`、`HEAD`、`GET`；`.wasm` 为 `application/wasm`，`.onnx` 为 `application/onnx`。
- 目录穿越防护（拒绝 `..`、反斜杠、盘符、NUL）；SPA fallback 只对无扩展名路径生效。
- `dist/` 定位顺序：
  1. 环境变量 `DATAMOSH_DIST`；
  2. 当前目录及其祖先下的 `dist/`、`web/`；
  3. exe 所在目录及其祖先下的 `dist/`、`web/`。

  打包后的 exe 需要 **`dist/` 与 exe 同目录**（脚本会自动同步）。

## 开发运行

先构建前端（在仓库根目录）：

```powershell
npx --no-install vite build
```

然后：

```powershell
cd desktop
nsh check      # 类型检查 + Rust 检查
nsh run        # 启动 Windows 窗口（首次编译 Rust 依赖需要几分钟）
```

`nsh run` 在 `desktop/` 下会沿祖先目录找到仓库根的 `dist/`。

要让 WebView2 打开远程调试端口（实机验证用）：

```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9333"
nsh run
```

## Windows 打包

```powershell
powershell -ExecutionPolicy Bypass -File desktop\build-windows.ps1
```

脚本做四件事：

1. 在仓库根执行 `npx --no-install vite build` 生成 `dist/`；
2. `nsh package desktop --target windows --icon icon.svg -o "E:/nsh-builds/datamoshhhhh/windows"`；
3. 把 `dist/` 递归复制到输出目录里的 exe 旁边（`datamoshhhhh/dist`）；
4. 重新生成同目录下的 `datamoshhhhh.zip`，使其也包含 `dist/`。

脚本会把 `CARGO_BUILD_JOBS` 固定为 `4`（16 GB 内存机器避免 cargo 满核并行）。首次 `nsh package` 会编译 Windows release runner（fat LTO），耗时几分钟；之后的增量打包很快。

产物位置：

```text
E:/nsh-builds/datamoshhhhh/windows/
├── datamoshhhhh/                # 目录形式分发（推荐）
│   ├── datamoshhhhh.exe
│   ├── dxcompiler.dll
│   ├── dxcompiler.LICENSE-*.txt
│   ├── nsh/                     # bundle.nshc、app.json、capabilities.json
│   └── dist/                    # 前端产物（脚本复制）
├── datamoshhhhh.iss             # nsh 生成的 Inno Setup 脚本（本机未装 Inno Setup 6 时仅生成脚本）
└── datamoshhhhh.zip             # 重新打包，含 dist（GitHub Release 资源）
```

双击 `datamoshhhhh/datamoshhhhh.exe` 即可启动；分发时保持 `exe`、`nsh/`、`dxcompiler.dll`、`dist/` 在一起。


## WebView2 行为与 Windows 适配

在本机 WebView2 159.0.4402.55 实测：

- 页面是 `crossOriginIsolated === true`，`SharedArrayBuffer` 可用；所有响应（含 404/416）都带 COOP/COEP。
- WebGPU 可用（`navigator.gpu.requestAdapter()` 返回硬件适配器），光流渲染走 ONNX Runtime WebGPU + WebGPU warp/compose。
- 视频/工程文件的 `<a download>` 与 Blob 下载默认静默落到 `%USERPROFILE%\Downloads`（不弹保存框）。
- File System Access API（`showSaveFilePicker` / `showOpenFilePicker`）在 WebView2 里可用，会弹出系统文件对话框；若不可用，现有代码会降级为下载 / 隐藏的 `<input type="file">`，同样可用。
- 需要 `--remote-debugging-port` 时设置环境变量 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 再启动（`nsh run` 或打包后的 exe 都生效）。
