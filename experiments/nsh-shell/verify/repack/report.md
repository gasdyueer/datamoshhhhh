# datamoshhhhh Windows 包重新打包验证（2026-12-19 20:25–20:26）

## 打包命令与耗时

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File desktop\build-windows.ps1
```

- 结果：成功（exit 0），总耗时 **16 秒**（vite build 0.4s + nsh package 2.5s + 同步 dist + 重压 zip）。
- 脚本未修改；仍保留 `CARGO_BUILD_JOBS=4`（增量打包，不影响结果）。
- 日志：`build-windows.log`

> 第一次调用时在 Git Bash 中误写 `*>&1`，`*` 被展开成 `ATTRIBUTION.md` 当作 `-OutDir` 传入，nsh 报 os error 183（目标不是目录）；脚本与产物未受影响，修正调用方式后重跑成功。

## 产物

- 目录：`E:/nsh-builds/datamoshhhhh/windows/datamoshhhhh/`
  - `datamoshhhhh.exe`（33,193,984 B，2026-12-19 20:25:15）
  - `nsh/bundle.nshc`（4,067 B，20:25:14）、`app.json`、`capabilities.json`、`icon.ico`
  - `dxcompiler.dll` + 3 个 LICENSE
  - `dist/`（12 个文件，含新前端）
- 压缩包：`E:/nsh-builds/datamoshhhhh/windows/datamoshhhhh.zip`（62,397,877 B，20:25:27）
- 另生成 `datamoshhhhh.iss`（Inno Setup 未安装，未生成 installer，与上轮一致）

关键 SHA-256（`artifact-sha256.txt`）：

| 文件 | SHA-256 |
| --- | --- |
| `datamoshhhhh.exe` | `01fb9ef446fceefb5430ca5d4b2d3f8ea2300c446e712712291c3372330c8c2e` |
| `nsh/bundle.nshc` | `e3fd23758fe532dc5e2bf46780abcb9b009d3980192814b7bd1ec9367ba3031f` |
| `dist/index.html` | `8e0770c2f42726ebc3a3ea4d468ed592a145d25f10c3e24c754a41744728e9cb` |
| `dist/assets/index-CpfSCwwI.js` | `a6f447aba46758edbbfbf45c449505b1a3ee088b17304169ae3fa82a27288972` |
| `datamoshhhhh.zip` | `5afa56fdc34fa65e175f06bee5594e828646df53ade7e9b30dbd681253df8b4d` |

## 核验结果

### 1. dist 同步（`dist-sync-hashes.txt`）

- 仓库 `dist/` 与 exe 同目录 `dist/` 的 **12 个文件逐一 SHA-256 全部一致**，无多余/缺失文件。
- 新 JS 入口：`assets/index-CpfSCwwI.js`（旧包是 `index-CnGRq1-g.js`，已消失）。
- 其它资产：`index-D-RzfUD0.css`、`worker-BzJKLsK6.js`、`ifnet_dynamic.onnx`、`ort/*`、`ffmpeg-core.*` 一致。

### 2. zip 内容（`zip-dist-hashes.txt`、`zip-listing-head.txt`）

- 解压 `datamoshhhhh.zip` 后包含 `datamoshhhhh/dist/`（含 `assets/index-CpfSCwwI.js`）及 exe/nsh/dll。
- zip 内 dist 的 12 个文件与仓库 `dist/` 哈希全部一致。
- 在 zip 解压内容与打包目录中检索旧入口 `index-CnGRq1-g`：无任何引用/残留。

### 3. exe 冒烟（`smoke.mjs`、`smoke-result.json`、`smoke-output.log`）

以 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333` 启动打包目录内 exe：

- 页面加载成功：`http://127.0.0.1:<随机端口>/`，标题 `Supermosh — 浏览器里的 datamosh 编辑器`，`crossOriginIsolated=true`，`SharedArrayBuffer` 可用，`navigator.gpu` 存在。
- 实际加载的唯一入口 JS：`/assets/index-CpfSCwwI.js`（1216316 字符），内容包含拖拽修复标记（"松开即可打开工程文件" 与 `application/x-moz-file` 兼容判断）→ **新前端已进包**。
- 控制台：0 个 console 消息、0 个异常；仅 1 条 WebGPU 无害 warning（`powerPreference` 在 Windows 被忽略）。
- 截图：`01-packaged-home.png`（首页）、`02-packaged-editor.png`（v3 编辑器）、`03-packaged-after-drop.png`。

### 4. 拖拽修复实机验证（在打包后的 exe 内）

通过 CDP 点击「开始制作」进入 `/v3`，用真实工程文件 `packaged-saved.dmproj.json` 构造 `File`/`DataTransfer`，向 `window` 依次派发 `dragenter` / `dragover` / `drop`：

- `dragenterDefaultPrevented = true`
- `dragoverDefaultPrevented = true`，出现遮罩且文案为 **「松开即可打开工程文件」**
- `dropDefaultPrevented = true`，遮罩消失，URL 保持 `/v3` 未跳转
- 工程成功载入：页面提示「已打开工程『未命名工程』：1 个素材、1 个片段。（文件：drop-repack-check.dmproj.json）」，素材库出现 `test-small.mp4` 与 1 个片段节点（见 `03-packaged-after-drop.png`）。

结论：**拖拽导入修复已打包进 exe，并在打包后的 WebView2 中实际生效**。

## 残留进程 / 清理

- 打包前发现两个上一轮遗留的 `datamoshhhhh.exe`（PID 2452、33552，均为目标路径产物，占用 exe 文件），已 `taskkill /T /F` 结束（日志中的 PID 2452/33552 终止成功）。
- 冒烟后已结束本次启动的 exe 进程树（PID 33820 及其 WebView2 子进程）。
- 收尾检查：无 `datamoshhhhh.exe` 存活；9333（调试端口）与随机静态端口仅剩 `TimeWait`，无监听。临时解压目录 `/tmp/nsh-zip-check` 已删除。

## 未改动

- 未修改任何源代码或 `desktop/` 脚本；未执行 git commit / push。
- 唯一新增文件均在 `experiments/nsh-shell/verify/repack/`（本报告、日志、哈希清单、冒烟脚本与结果、3 张截图）。
