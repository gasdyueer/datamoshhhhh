# datamoshhhhh nsh 桌面壳验证报告（2026-12-19）

环境：nsh 0.10.1，WebView2 159.0.4402.55，Windows，NVIDIA WebGPU（lovelace）。

## 工程与打包

- `nsh check`：通过（无 TS 类型错误，datamoshhhhh-native cargo check 通过）。
- `desktop/build-windows.ps1`（CARGO_BUILD_JOBS=4）实际跑通一次：
  - 前端 `vite build` 成功；
  - `nsh package desktop --target windows --icon icon.svg -o E:/nsh-builds/datamoshhhhh/windows` 成功（首次需编译 Windows release runner，约 6 分钟；后续秒级）；
  - `dist/` 已同步到 `E:/nsh-builds/datamoshhhhh/windows/datamoshhhhh/dist/`，与仓库 `dist/` `diff -rq` 无差异；
  - `datamoshhhhh.zip` 已重新压缩并包含 `datamoshhhhh/dist/...`（62,397,167 字节）。
- 额外产出 Inno Setup 脚本 `datamoshhhhh.iss`（本机未装 Inno Setup，未生成 installer）。

## 静态服务器（打包 exe，http-checks.txt）

- 所有响应（200/206/404/416）带 COOP `same-origin`、COEP `require-corp`、CORP `same-origin`。
- `Content-Type`：html `text/html; charset=utf-8`、wasm `application/wasm`、onnx `application/onnx`。
- Range 请求返回 206 + Content-Range；越界 Range 返回 416。
- 路径穿越 `..` 与 `%2e%2e` 返回 400。
- **修复**：SPA fallback 原先沿用无扩展名路径的 MIME（octet-stream），在 WebView2 里直接访问 `/v3` 会被当成文件下载；现 fallback 时改为按 `index.html` 取 MIME，`/v3` 正常返回 `text/html` 并渲染。
- dist 定位：以临时目录为 cwd 启动打包后的 exe，仍从 exe 同目录找到 `dist/` 并正常加载。

## 窗口与 WebView2 实测

- `nsh run`（开发宿主，CDP 9333）与打包 exe（CDP 9334，通过 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=...`）均能加载页面。
- probe（probe-result.json / probe-packaged.json）：
  - `crossOriginIsolated: true`，`SharedArrayBuffer: function`；
  - COOP `same-origin` / COEP `require-corp`；
  - `navigator.gpu` 存在，`requestAdapter()` 返回硬件适配器（vendor nvidia, architecture lovelace, fallback false），`requestDevice()` 成功；
  - `showSaveFilePicker` / `showOpenFilePicker` 均为 `function`。
- 窗口标题 `datamoshhhhh`、默认 1440×900（截图 01/04）；图标由 `icon.svg` 嵌入（打包 exe 窗口/对话框可见小图标）。
- 缺少 dist 时（把 exe + nsh/ + dxcompiler.dll 复制到临时目录启动）：显示中文错误页「datamoshhhhh 无法启动本地页面服务 / 未找到前端 dist 目录…」与「重试」按钮，不白屏（06-missing-dist.png；长错误详情在行尾有轻微裁切）。

## 功能逐项（开发宿主 + 打包 exe 均验证）

| 项目 | 结果 | 现象/证据 |
| --- | --- | --- |
| 导入测试视频 | 通过 | CDP `DOM.setFileInputFiles` 设置 `input[type=file]`，素材卡出现 `test-small.mp4`（20 帧 / 2.00s）；打包 exe 同样通过。 |
| WebGPU 光流渲染 | 通过 | 片段效果选「光流推移」→ 渲染视频：ONNX Runtime WebGPU 加载本地 22MB 模型并推理 20/21 步，WebGPU warp/compose + 编码完成，生成 1920×1080 20 帧成片（时间线界面见 05-packaged-render.png）。 |
| 导出下载 | 通过 | `<a download>` Blob 下载在 WebView2 中静默保存到 `%USERPROFILE%\Downloads`（不弹保存框），无需额外处理；`datamosh_1920x1080_*.mp4` 44,344 字节，ffprobe：h264 1920×1080 20 帧 0.667s（packaged-render.mp4 / render-flow-webgpu.mp4）。 |
| 工程保存（FSA） | 通过 | 点击「保存」弹出 WebView2 原生文件对话框（默认 Documents，文件名 `未命名工程.dmproj.json`），确认后写入 1,409 字节合法 JSON；界面状态变「已保存」（fsa-saved.dmproj.json / packaged-saved.dmproj.json）。无用户手势时调用会被浏览器以 `SecurityError` 拒绝（正常安全限制，UI 点击有手势）。 |
| 工程加载（FSA） | 通过 | 「新建」清空后点「打开」弹原生选择器，选中保存的 `.dmproj.json` 后恢复 1 素材 + 1 片段，并提示需要重新绑定源视频（符合前端设计）。 |
| FSA 不可用降级 | 通过 | 置空 `showSaveFilePicker/showOpenFilePicker` 后：「保存」降级为 Blob 下载到 `%USERPROFILE%\Downloads`（fallback-download.dmproj.json）；「打开」降级为隐藏 `<input type="file">` 选择工程文件并成功恢复（开发宿主与打包 exe 均验证）。 |
| 深链 `/v3` | 通过 | 修复后直接 `location.href='/v3'` 正常进入编辑器，不再向 Downloads 下载 `v3` 文件。 |

## 残留进程

- 测试启动的 `nsh run`、开发宿主、打包 exe、CDP 端口（9333/9334/8790）均已关闭（无监听）。
- 关闭后仍存在的 `vhs-nsh.exe` ×2 与部分 `msedgewebview2` 为验证前就存在的参考应用/其他程序进程，未触碰。
- 临时测试下载与 Documents 下的测试工程已清理；证据副本保留在本目录。
