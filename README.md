# datamoshhhhh

浏览器里的 datamosh（数据摩西）视频编辑器。导入视频，用节点式时间线加故障效果，导出成片。

纯前端运行，视频不上传服务器——所有解码、光流计算、处理、编码都在你的浏览器里完成（光流走前端 WebGPU，不再需要 Python 后端），也提供 Windows 桌面版（nsh + WebView2）。

> **This is a modified fork of [Supermosh](https://github.com/supermosh/supermosh.github.io)
> by [Nino Filiu](https://ninofiliu.com), licensed under GPL-3.0.**
> See [ATTRIBUTION.md](./ATTRIBUTION.md) for the list of modifications.

当前版本：**v0.1**（[Windows 桌面版下载](https://github.com/gasdyueer/datamoshhhhh/releases/tag/v0.1)）

---

## 功能

### 节点式编辑器（`src/v3/`）

- 素材节点 → 片段节点链 → 输出节点的工作流，效果和参数内嵌在节点卡片里
- 空态引导、节点删除保护、分阶段渲染进度、取消渲染并保留上一次成片
- 草稿自动恢复（`localStorage` 双槽原子草稿），刷新/重开不丢工程
- 工程文件 JSON 保存与加载（`.dmproj.json`，`format: "datamoshhhhh-project"`，`schemaVersion: 1`，带迁移管线；支持 File System Access API 原子写入，不可用时降级为下载 / 文件选择器）

### 四种效果

| 效果 | 原理 | 观感 |
| --- | --- | --- |
| 复制帧 | 重复 I 帧、丢弃 P 帧 | 画面冻结，然后突然跳变 |
| 滞留帧 | 保留运动矢量但丢弃新帧 | 主体拖出长长的鬼影 |
| 变速拉伸 | 拉长 P 帧的播放间隔 | 慢动作 + 抖动 |
| 光流推移 | 前端 WebGPU 稠密光流重映射像素 | 内容被推着走，边缘干净 |

- 前三个改的是 MPEG 包的顺序；第四个在像素上用 IFNet 光流推理 + WebGPU warp/compose 重映射并重新编码
- 片段节点支持**倒放**开关（逆向时间渲染，源区间仍为半开区间 `[from, to)`；旧工程文件默认正向，兼容加载）
- 光流完全在前端运行：`onnxruntime-web`（WebGPU EP）+ `public/models/ifnet_dynamic.onnx` + `public/ort/` + `public/ffmpeg-core.*`，首次渲染时懒加载模型，**不需要 Python 进程**

![效果演示](./show.gif)

### Windows 桌面版

`desktop/` 是 [nsh](https://nsh.dev) 框架下的 Windows 桌面壳（WebView2）：

- Rust 侧 `desktop/ext/datamoshhhhh-native` 在 `127.0.0.1` 随机端口起只读静态服务器，所有响应带 COOP/COEP，保证 `SharedArrayBuffer` 可用
- 已实测 WebGPU 光流渲染、视频导入、FSA 工程保存/加载与下载降级

从 [Releases](https://github.com/gasdyueer/datamoshhhhh/releases/tag/v0.1) 下载 `datamoshhhhh.zip`：

1. 解压整个 zip（保持 `datamoshhhhh.exe`、`nsh/`、`dxcompiler.dll`、`dist/` 在同一目录）
2. 双击 `datamoshhhhh.exe`
3. 需要 Windows 10/11 x64，并已安装 WebView2 Runtime（Win11 自带；Win10 可从微软官网安装）

暂无安装器（`desktop/build-windows.ps1` 会生成 Inno Setup 脚本 `datamoshhhhh.iss`，本机安装 Inno Setup 6 后可自行编译）。

## 开发与构建

需要 Node.js 20+、pnpm（或 npm）。

```bash
pnpm install                 # 或 npm install
npm run dev                  # http://localhost:5199
npm run build                # 产物在 dist/
```

Windows 用户也可以直接双击 `一键启动.bat`，首次运行会自动装依赖并打开浏览器。

> **不能直接双击 `index.html`。** 编辑器需要 `SharedArrayBuffer`（ffmpeg.wasm 多线程），
> 浏览器要求页面带 `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` 响应头。
> `vite.config.ts` 已为开发服务器配好；部署 `dist/` 时服务器也必须返回
> `Cross-Origin-Opener-Policy: same-origin` 和 `Cross-Origin-Embedder-Policy: require-corp`。

打包 Windows 桌面版：

```powershell
powershell -ExecutionPolicy Bypass -File desktop\build-windows.ps1
```

脚本会构建前端、调用 `nsh package --target windows`、同步 `dist/` 并重压 zip，默认输出到
`E:/nsh-builds/datamoshhhhh/windows/`（可通过 `-OutDir` 修改）。详见 [desktop/README.md](./desktop/README.md)。

### 运行要求

- 现代 Chromium / Edge 浏览器；「光流推移」需要 WebGPU（Windows 上建议最新版 Edge / Chrome，或桌面版的 WebView2）
- 其它三种效果不依赖 WebGPU，但整个编辑器仍需要 `SharedArrayBuffer`（COOP/COEP）

## 旧版与历史代码

- `src/v2/`：上游的旧版时间线编辑器，仍可通过界面上的「旧版」页面访问，仅作参考
- `flow_dmosh/`：早期「光流推移」的 Python + Practical-RIFE 后端，现已被前端 WebGPU 实现取代，仅作为算法参考与历史保留，运行编辑器不再需要它
- `experiments/`：开发过程中的设计文档、验证脚本与报告（大体积截图/测试数据/模型副本不入库）

## 技术栈

React 19 + TypeScript + Vite + WebCodecs + mediabunny + mp4box + ffmpeg.wasm + ONNX Runtime Web（WebGPU）+ WebGPU 计算 + nsh/Rust/WebView2

## 许可证

[GNU General Public License v3.0](./LICENSE) —— 和上游 Supermosh 一致。

你可以自由使用、修改、分发，甚至商用，但如果分发修改后的版本，必须同样以 GPL-3.0 开源，并保留原作者的版权声明。

- 原项目：https://github.com/supermosh/supermosh.github.io
- 原作者：[Nino Filiu](https://ninofiliu.com)
- 本 fork：https://github.com/gasdyueer/datamoshhhhh
