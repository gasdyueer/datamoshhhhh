# datamoshhhhh IFNet ONNX → onnxruntime-web WebGPU 可行性实验

## 结论

**可行，且无需任何绕法。** `experiments/onnx-flow/ifnet_dynamic.onnx` 可以直接在
Chrome 159 的 WebGPU 上通过 **onnxruntime-web 1.31.1 WebGPU EP** 运行：

- 仅传 `executionProviders: ['webgpu']` 的严格 session 创建成功，没有为 `GridSample`
  / `Resize` 报错或需要回退 WASM；WebGPU 侧 kernel profiling 记录到全部 16 个
  `GridSample`、14 个 `Resize`、56 个 `Conv`、7 个 `ConvTranspose`、5 个
  `DepthToSpace` 等算子均以 WebGPU kernel 执行。
- 数值与 Python ORT CPU 参考几乎一致：真实帧最大误差 **0.000067 px（480x270）/
  0.000149 px（1280x720）**，平均误差 ~1e-6~2e-6 px；随机噪声最坏情况最大
  0.027 / 0.177 px、平均 0.0002 / 0.0006 px，优于实验 1 中 ORT CUDA 对 PyTorch 的误差。
- 预热后单次前向：**480x270（pad 512x320）19.9–25.1 ms**，
  **1280x720（pad 1280x768）78.0–108.9 ms**，与实验 1 的 ORT CUDA（25.7 / 172.8 ms）
  相当甚至更快（720p 明显更快）。
- 存在 ORT 标准的 “Some nodes were not assigned to the preferred execution providers”
  告警（形状/簿记类节点由 ORT 内部 CPU 路径处理），但不影响数值和性能，量级可忽略；
  未观察到任何重计算算子回退 WASM。
- 模型仍为 fp32；Chrome/适配器支持 `shader-f16`，但本次没有做 fp16 转换/验证。
- 本机 WebView2 Runtime 为 **159.0.4402.55**（与测试用 Chrome 159 同代 Chromium），
  但仍需在 nsh 实机里最终确认 WebGPU adapter/device 可用性和性能。

## 实测环境

- Windows，RTX 4060 Laptop GPU（8 GB），20 逻辑核 CPU
- Chrome：`C:\Program Files\Google\Chrome\Application\chrome.exe`，
  版本目录 `159.0.8154.108`，UA `Chrome/159.0.0.0`，有头模式 + Playwright 1.45.0 驱动
- onnxruntime-web：**1.31.1**（装在 `experiments/webgpu-flow/node_modules`，实验后已删除，
  用 `package.json`/`package-lock.json` 重装）
- Python 参考：系统 Python 3.12，onnxruntime **1.20.1**（CPU EP，5 线程），
  numpy 2.5.5 / opencv 4.12.0；模型只读复用
  `experiments/onnx-flow/ifnet_dynamic.onnx`（22 MB，777 节点，opset 16）
- WebGPU 信息（页面实测）：
  - `adapter.info`: `vendor=nvidia`, `architecture=lovelace`（`device`/`description`
    在 Chrome 中为空；实际 GPU 为 NVIDIA GeForce RTX 4060 Laptop）
  - `shader-f16`: **true**；`isFallbackAdapter`: null
  - `maxBufferSize`: 2147483648 (2 GB)，
    `maxStorageBufferBindingSize`: 2147483644 (~2 GB)
  - `crossOriginIsolated`: true（server 带 COOP/COEP，SharedArrayBuffer 可用）
  - 注意：自行 `navigator.gpu.requestAdapter()` 创建的 `GPUDevice` 与 ORT 内部实际使用的
    device 不是同一个（`envDeviceMatchesSelfCreated=false`）；GPU-resident 测试必须用
    `await ort.env.webgpu.device` 创建 buffer，否则 WebGPU 会报
    `[Buffer] is associated with [Device], and cannot be used with [Device]`。
- 本机 WebView2 Runtime：
  `reg query "HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" /v pv`
  → `pv = 159.0.4402.55`（未在 WebView2 内实测页面，见“残留风险”）

## 1. 算子兼容性与 EP 分配

测试页面 `app.js` 用两种 provider 列表创建 session，均从同一份 22 MB ONNX 字节加载：

1. **严格 WebGPU**：`[{ name: 'webgpu', preferredLayout: 'NCHW' }]` —— **创建成功**
   （冷启动 ~1.2 s；第二次/缓存后 ~0.3 s），运行正常，无 GridSample/Resize 错误。
2. **WebGPU + WASM**：`['webgpu', 'wasm']` —— 同样成功（日志中无算子回退提示）。

ORT verbose 日志中唯一相关告警为标准的
`VerifyEachNodeIsAssignedToAnEp: Some nodes were not assigned to the preferred execution providers...`
（web 版为精简构建，不打印逐节点分配；这条告警对应形状/簿记类节点由 ORT 内部 CPU
路径处理，例如 Shape/Gather/Cast/Constant 折叠后的工作，未见 `GridSample`/`Resize`
不支持或回退信息）。为独立确认重计算算子位置，使用 `ort.all.min.mjs` 打开
`ort.env.webgpu.profiling = { mode: 'default', ondata }` 抓取 WebGPU kernel profiling
（`profile_results.json`）：

- 4 次精度推理共采集 1399 条 kernel 记录，334 个不同 kernelName；
- 出现的 kernelType / programName 包含：`Conv`(56 个节点)、`ConvTranspose`(7)、
  `GridSample`(16)、`Resize`(14)、`DepthToSpace`(5)、`LeakyRelu`、`Add`、`Mul`、
  `Div`、`Concat`、`Slice`、`Transpose`、`Expand`；
- 其中 `GridSample` 记录 64 条、`Resize` 56 条，全部为 WebGPU kernel（programName
  分别为 `GridSample` / `Resize`），**GridSample 在 WebGPU EP 原生支持**，
  不需要手写 WGSL/hijack 双线性采样。

> 说明：严格 session 创建时仅显式指定了 `webgpu`，ORT web 仍会加载 wasm 运行时作为宿主并
> 自动把形状相关节点放 CPU；这属于 ORT 的常规行为，无需也不应把重计算算子当作已回退。
> 未观察到任何慢速 CPU/WASM 计算迹象（见速度表）。

其他资源：模型 fp32，未做 fp16；adapter 具备 `shader-f16` 特性，但 WebGPU EP 是否/如何
使用 fp16 需单独验证。720p 时输入 23.6 MB、输出 15.7 MB、中间激活远小于 2 GB buffer 上限，
实测无显存/内存报错；1280x768 与 512x320 均使用同一个动态 shape session。

## 2. 数值对齐

测试数据由 `prepare_data.py` 生成，预处理与 `experiments/onnx-flow/common.py` 完全一致：
`s3/cover.mp4` 第 10/11 帧按 OpenCV `INTER_CUBIC` 缩放到目标分辨率、RGB/255、pad 到 64
倍数、拼成 `[1,6,H,W]`；另加确定性 xorshift32 随机噪声帧（同样的算法在 Python/JS 两边
逐位一致，输入校验和中真实帧完全相等，随机帧差异仅为求和顺序 ~1e-6）。参考值由 Python
onnxruntime CPU（5 线程）跑同一 ONNX 得到，按 `flow01 - flow10` 取完整光流并裁到原尺寸，
保存为 `testdata/ref_*.f32`。浏览器端算出的光流同时 POST 导出为 `webgpu_out_*.f32`，
再用 `verify_outputs.py` 独立比对（结果 `verification.json`，与浏览器内统计一致）。

参考幅值：真实帧 480x270 max 3.06 px / mean 0.13 px；1280x720 max 8.22 px / mean 0.74 px。
随机噪声 480x270 max 16.30 px；1280x720 max 26.16 px（本次噪声分布与实验 1 的 numpy
随机帧不同，但同样属于最坏情况压力测试）。

| 用例 | 分辨率 | WebGPU vs Python ORT CPU max abs diff (px) | mean abs diff (px) |
| --- | --- | --- | --- |
| 真实帧 | 480x270 (512x320) | **0.0000665** | 0.00000050 |
| 真实帧 | 1280x720 (1280x768) | **0.000149** | 0.00000186 |
| 随机噪声 | 480x270 (512x320) | 0.0268 | 0.000207 |
| 随机噪声 | 1280x720 (1280x768) | 0.1774 | 0.000620 |

对比实验 1（ORT CUDA vs PyTorch 参考）：真实帧 480p max 0.0335 / mean 0.000110，
720p max 0.00835 / mean 0.000194；随机噪声 CUDA max 0.935 / 2.494。WebGPU 对 ORT CPU
参考的误差更小（真实帧 < 0.0002 px，随机噪声平均 < 0.0007 px），完全满足 datamosh 视觉需求。

## 3. 速度对比

单次前向，预热后计时，不含模型加载；静默 session 使用 `ort.webgpu.min.mjs`（未开 profiling，
因为开启 WebGPU profiling 会让 kernel 带时间戳查询，实测会把 480p 拖慢到 ~126 ms）。
`webgpu_cpu_io`：每次新建 CPU `ort.Tensor` 上传 + `session.run` + 下载/读取输出；
`webgpu_gpu_io`：预先上传输入到 GPU buffer（`ort.Tensor.fromGpuBuffer`）+ session 的
`preferredOutputLocation: 'gpu-buffer'`，计时含 `device.queue.onSubmittedWorkDone()`，
不含上传/下载。480p 预热 10 次测 40 次，720p 预热 5 次测 20 次。

| 分辨率（pad 后） | 实现 / 设备 | mean (ms) | median (ms) | 备注 |
| --- | --- | --- | --- | --- |
| 480x270 (512x320) | PyTorch / CUDA（实验 1） | 21.72 | 21.60 | 基线 |
| 480x270 (512x320) | ORT CUDA（实验 1） | 25.72 | 25.15 | |
| 480x270 (512x320) | ORT CPU 5 线程（实验 1） | 172.66 | 171.86 | |
| 480x270 (512x320) | **WebGPU EP，含上传/下载** | **25.05** | 24.20 | min 21.8 / max 40.0 |
| 480x270 (512x320) | **WebGPU EP，GPU-resident IO** | **19.92** | 19.91 | min 17.8 / max 24.8 |
| 1280x720 (1280x768) | PyTorch / CUDA（实验 1） | 153.49 | 153.19 | 基线 |
| 1280x720 (1280x768) | ORT CUDA（实验 1） | 172.82 | 172.78 | |
| 1280x720 (1280x768) | ORT CPU 5 线程（实验 1） | 1102.92 | 1101.45 | |
| 1280x720 (1280x768) | **WebGPU EP，含上传/下载** | **108.88** | 107.06 | min 99.0 / max 125.1 |
| 1280x720 (1280x768) | **WebGPU EP，GPU-resident IO** | **78.05** | 76.47 | min 74.4 / max 88.8 |

- 首次前向会包含 shader 编译：实测冷启动首帧 480p ~0.9–1.7 s、720p ~0.2–0.6 s
  （与首次 shape 编译有关），之后预热即稳定到上表水平；生产中应做一次预热并缓存 session。
- `run_call_mean_ms`（`session.run` promise 返回但未等 GPU 完成）480p 11.2 ms / 720p
  15.3 ms，只代表异步派发，不是完整前向耗时，已按 GPU 同步后的 19.9 / 78.0 ms 为准。
- 冷启动 session 创建约 1.2 s（严格 webgpu-only 首次，包含 wasm 初始化/编译缓存建立），
  后续新 session ~0.3 s。

## 4. 残留风险 / WebView2 待确认

1. **WebView2 实机**：本机 Runtime 159.0.4402.55（Chromium 159，与测试 Chrome 159 同代），
   但尚未把实验页面跑在 nsh/WebView2 实例里。需要在目标壳确认：
   - WebView2 是否启用 WebGPU（版本、GPU 驱动、是否需启动参数/企业策略）；
   - adapter/device 与 nsh 自身（Electron/WebView2 宿主）是否冲突，显存上限与长期稳定性；
   - 页面资源加载方式（建议本地 HTTP 带 COOP/COEP，或至少正确 MIME 的 `wasm`/`.mjs`）；
   - 关闭/切换分辨率后 shader/session 缓存和内存释放。
2. **算子分配透明度**：ORT web 精简构建无法输出逐节点 EP 分配表；本次用“严格 webgpu-only
   创建成功 + WebGPU kernel profiling 覆盖所有重计算算子”证明兼容性。若未来升级
   onnxruntime-web，需要重跑 `profile_results.json` 的检查，防止新版本移除某算子 WebGPU kernel。
3. **fp16 / 性能优化未做**：模型为 fp32，WebGPU 端未做 fp16；若后续要上 fp16（`shader-f16`
   可用）需重新导出并复测数值。固定分辨率可再试静态 shape、graph capture、`preferredOutputLocation`
   与自定义 GPU warp 直连，避免每帧输出下载到 CPU。
4. **仅验证 IFNet 前向**：datamosh 的 numpy warp / 掩码合成 / ffmpeg 编码尚未移植到 WebGPU。
   本次 GPU-IO 已证明输出可留在 GPU buffer，后续可在同一 device 上继续做光流 warp。
5. 硬件相关：本机为 RTX 4060 Laptop；低端核显/集显（尤其无 `shader-f16`、小 buffer 上限）
   速度会不同，部署前需在目标机实测。

## 5. 复现步骤

所有实验文件只在 `experiments/webgpu-flow/`，未改动 `src/`、`flow_dmosh/`、
`experiments/onnx-flow/`。

```powershell
cd experiments/webgpu-flow

# 1) 安装 ORT Web（已清空 node_modules，重装即可；网络不通可走 127.0.0.1:7890）
npm install --no-audit --no-fund onnxruntime-web@1.31.1

# 2) 生成真实帧/随机帧与 Python 参考输出（已保留 testdata/，可跳过直接复跑）
D:/Python/python.exe prepare_data.py
# 生成 testdata/=real_*.u8、ref_*.f32、manifest.json（约 23 MB）

# 3) 浏览器主实验：精度 + 速度（Chrome 159，有头模式；Playwright 用本机已装 Chrome）
D:/Python/python.exe run_browser.py --out browser_results.json --query "export=1"
# 导出 testdata/webgpu_out_*.f32 并写 browser_results.json

# 4) 独立比对导出光流与 Python 参考
D:/Python/python.exe verify_outputs.py
# 写 verification.json

# 5) WebGPU kernel profiling（ort.all 含 profiling；只跑精度）
D:/Python/python.exe run_browser.py --out profile_results.json `
  --query "ort=all&profile=1&bench=0&export=0"
```

关键文件：`index.html` / `app.js`（页面与推理、benchmark、profiling）、`server.py`
（带 COOP/COEP 的本地静态服务，`/model/` 只读映射到 `../onnx-flow/ifnet_dynamic.onnx`）、
`prepare_data.py`、`verify_outputs.py`、`run_browser.py`、`browser_results.json`、
`profile_results.json`、`verification.json`、`testdata/`（manifest + 真实帧 u8 + 参考 f32）。
`node_modules/` 与导出的 `webgpu_out_*.f32`（约 17 MB）属于可再生成的临时大文件，已清理；
按上面步骤 1、3 即可重新生成。
