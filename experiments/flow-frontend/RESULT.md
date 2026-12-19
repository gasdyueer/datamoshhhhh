# datamoshhhhh 前端 WebGPU 光流后端（补齐记录）

本次把「光流推移」从 `/flow-api`（Python + RIFE + ffmpeg）整体搬到浏览器内：
ONNX Runtime Web（WebGPU EP）跑 IFNet 推理 + WebGPU compute shader 做 remap/warp/compose +
MediaBunny/WebCodecs 产出 mp4，仍作为「光流中间产物」接进 V3 时间线。`flow_dmosh/` 未改。

## 1. 改动文件

- `package.json` / `pnpm-lock.yaml`：新增 `onnxruntime-web@1.31.1`（实验验证过的版本）。
- `public/models/ifnet_dynamic.onnx`：来自 `experiments/onnx-flow/ifnet_dynamic.onnx`（22.8 MB，随 dist 分发）。
- `public/ort/`：`ort.webgpu.min.mjs`、`ort-wasm-simd-threaded.asyncify.mjs`、
  `ort-wasm-simd-threaded.asyncify.wasm`（来自 onnxruntime-web 1.31.1 dist，28.8 MB）。
- `src/v3/flow/engine.ts`（新）：WebGPU 探测/健康状态、模型懒加载 + Cache API、会话管理、
  视频解码、IFNet 推理（pad-to-64、`flow01-flow10`、中值 anchor 归一化、warp_scale）、
  流式窗口调度、进度/取消、mp4 编码、计时与测试 hook。
- `src/v3/flow/gpu.ts`（新）：WGSL compute 管线（init / warp / composite），忠实移植
  `flow_datamosh.warp` + `datamosh_compose`（bilinear `align_corners=True`、border/zeros、
  mask 与内容打包为 RGBA float、fill / keep_content / warp_scale / anchor / window）。
- `src/v3/V3.tsx`：flow 分支改为调用前端引擎；保留缓存签名/复用、分阶段进度、取消、
  旧成片保留、中间产物清理逻辑；状态胶囊/弹层改为 WebGPU + 模型状态；去掉上传到 Python 后端。
- `src/v3/ClipNodeCard.tsx` / `Inspector.tsx` / `OutputNode.tsx`：阻断/降级文案改为 WebGPU
  与本地模型语义，新增 `flowReason` 显示具体原因；保留一键降级为滞留帧。
- `src/v3/model.ts`：光流效果说明、错误详情脱敏文案更新。
- `experiments/node-editor-design/mvp-verify/verify_mvp.py`：仅适配验证脚本：
  第一页 mock 无 `navigator.gpu` 继续覆盖离线阻断/降级；第二页改用真实 WebGPU 光流路径，
  用中间产物 id 复用/替换验证缓存签名。
- `experiments/flow-frontend/verify/`：本次新增验证脚本、截图、数值/性能/E2E 报告。
- 未改 `flow_dmosh/`、`src/v2/`、已有 `experiments/` 实验内容、`flowApi.ts`（旧 Python
  调用封装保留为未使用旧代码，`vite.config.ts` 的 `/flow-api` 代理也保留未动）。

## 2. 管线结构

1. `checkFlowHealth()`：只探测 `navigator.gpu` / adapter / device 并缓存；不下载模型。
   创建 ORT 会话时把同一个 `GPUDevice` 通过 `ort.env.webgpu.device` 交给 ORT，后续
   compose 复用同一 device。
2. 首次渲染 `runFlowDatamoshLocal()`：
   - 懒加载 ORT 运行时（fetch `/public/ort/*` 后以 blob URL import，绕开 Vite dev 对
     `/public` 动态 import 追加 `?import` 的 500 问题）、模型（流式进度，Cache API +
     HTTP cache）、`InferenceSession.create(strict webgpu)`；模型/会话全局缓存。
   - `decodeFrames`：MediaBunny `VideoSampleSink` 从素材起始顺序解码，跳过 `from` 帧，
     按目标宽高拉伸绘制（对应 ffmpeg `scale=w:h:flags=bicubic`），最多读 `total + window` 帧。
   - 流式 ring 调度：只保留 `window+1` 帧与 `window` 份光流；每个输出帧
     `i = content` 连续 warp `window` 次，flow 用 `frame[i..i+window]` 帧间光流
     （`flow01-flow10` → 扣 median*anchor → 乘 warp_scale），最后合成当前 `frame[i]`。
   - 每帧 GPU compute 后回读 RGBA8，写入 OffscreenCanvas 并由 MediaBunny `CanvasSource`
     编成 H.264 mp4 blob；之后沿用 V3 原 `addMediaFromBlob` 转成 `avc1.42c02a`
     baseline 中间产物接进时间线（与旧 Python 输出同样会再经过统一 Conversion）。
   - 任意阶段检查 AbortSignal；取消抛 `AbortError`，V3 保留旧成片。进度分阶段输出：
     模型加载/读取缓存模型/初始化会话 → 解码 → 光流推理 → 推移合成 → 编码。
3. 与 Python 语义逐项对齐：
   - compose 区间 `[from, to)`，读取帧数 `max(1, to-from) + window`；素材末尾不够时按实际
     帧数少出片（`len(frames)-window`），不足 `window+1` 帧报中文错误；fps 固定 30。
   - `content = 起始帧`；`m` 初始全 1；`edge_mode=border`、`fill=1`、`keep_content=1`；
     `anchor` 为扣掉全局 median 光流强度；`window` 为连续推移次数。
   - `datamosh_transition` 目前无 UI 入口，未实现（任务范围是「光流推移」compose）。
4. Vite dev / build 资源：模型与 ORT 文件放 `public/models`、`public/ort`，路径使用
   `import.meta.env.BASE_URL`，dev 与 `npm run build` 产物（已用带 COOP/COEP 的静态服务
   实测 dist 走完整 V3 光流渲染）都能加载。首屏不请求模型（验证脚本断言 0 次请求）。

## 3. 数值/画面一致性（RTX 4060 Laptop，Chrome 159，有头模式）

脚本：`experiments/flow-frontend/verify/compare_numerics.py`，素材 `s3/cover.mp4`，
参数 `warp_scale=0.65, anchor=1.0, window=2`，480p 取 `[10,15)` 5 帧、720p 取 `[10,13)` 3 帧。
原始报告：`verify/numerics_report.json`。

| 对比 | 480×270（5 帧） | 1280×720（3 帧） |
| --- | --- | --- |
| 前端原始合成帧 vs Python `datamosh_compose`（各自解码同一素材） | max 178，mean 7.76，PSNR 24.78–25.04 dB | max 202，mean 8.48，PSNR 23.70–23.89 dB |
| **同输入帧隔离**：Python 跑前端解码出的同一组帧 vs 前端原始合成帧 | **max 1 LSB，mean 0.00042，PSNR 80.5–84 dB** | 同管线（480p 已覆盖算法） |
| 前端 mp4 编码后再解码 vs 前端原始帧 | mean 1.42，PSNR 41.4 dB | mean 1.11，PSNR 43.6 dB |

结论：

- 隔离输入帧后，**推理 + warp + compose 与 Python 版逐像素一致到最大 1 个灰阶**（mean 0.0004，
  PSNR >80 dB），`datamosh_compose` 的区间/window/warp/anchor/fill 语义一致。
- 端到端 PSNR ~24 dB 的差异不来自算法，而来自**浏览器 WebCodecs 解码 vs ffmpeg swscale 解码**：
  同帧解码后像素本身就有 mean 0.83 LSB（720p，NV12/BT.709→RGB 转换差异）到 1.8 LSB（480p，
  canvas 高质量缩放 vs ffmpeg bicubic）的差；稠密光流对输入 1 LSB 扰动很敏感，会放大成局部
  小位移，导致画面纹理处的逐像素对比 PSNR 降低。视觉上是同一套 datamosh 形态（对照
  `verify/diff_*_f0.png` 与 `python_*`/`frontend_*_f0.png`）。
- 前端 mp4 本身是 H.264 重编码帧（PSNR ~41–44 dB），且 V3 接入时还会按统一 `avc1.42c02a`
  baseline 再转码一次，因此成片帧不期望与 Python 原始 float 帧逐位相同。

## 4. 性能（30 输出帧，window=2 → 31 次光流推理）

脚本：`verify/benchmark_flow.py`，设备 RTX 4060 Laptop，Chrome 159；原始报告
`verify/perf_report.json`。模型/会话已预热，`infer` 含输入打包、ORT session.run 与输出裁剪 +
中值归一化；`compose` 含 GPU warp/composite + 回读；`encode` 含 CanvasSource H.264 编码与封装。

| 分辨率 | 总耗时（30 帧） | 解码 | 推理（含前后处理） | 单次推理 | GPU 合成 | 单帧合成 | 编码 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 480×270 (512×320 pad) | 1.47–1.52 s | 0.29–0.31 s | 1.00–1.04 s | 32.3–33.4 ms | 0.13–0.14 s | 4.3–4.5 ms | 0.045–0.050 s |
| 1280×720 (1280×768 pad) | 5.66–5.91 s | 0.31–0.37 s | 5.00–5.18 s | 161–167 ms | 0.29–0.30 s | 9.6–10.1 ms | 0.056–0.062 s |

- 冷启动预热（3 帧 480p，含 22 MB 模型下载 + ORT 运行时加载 + 会话创建）：模型阶段
  ~1.32 s，总 ~2.23 s。
- 纯 ORT WebGPU 前向在实验中为 480p ~25 ms / 720p ~109 ms（含上传下载）；这里单次推理多出的
  部分是 JS 输入 NCHW 打包、裁剪与两通道中值 quickselect 归一化（720p 约多 50 ms）。
- 30 帧 720p 整段 ~5.8 s，推理占 88%，GPU 合成仅 ~0.3 s。

## 5. 验证结果

| 项目 | 结果 |
| --- | --- |
| `npx tsc -b` | 通过 |
| `npm run build` | 通过（dist 含 `models/`、`ort/`；无重复 wasm 资源） |
| dist 静态服务（带 COOP/COEP）完整 V3 光流渲染 | 通过（v1，1920×1080，0 控制台错误） |
| `verify/verify_flow_frontend.py`（WebGPU 可用：懒加载/改参/渲染/下载/缓存/取消；不可用 mock：阻断+降级；截图） | 通过 22/22，模型请求 1 次，下载 30,672 字节 mp4 |
| `verify/compare_numerics.py` | 通过（见第 3 节） |
| `verify/benchmark_flow.py` | 通过（见第 4 节） |
| `experiments/node-editor-design/mvp-verify/verify_mvp.py`（已适配） | 通过 61/61 步 |
| `experiments/project-file/verify/verify_project_file.py` | 通过 39/39 步 |

产物：`verify/` 下 8 张 E2E 截图、`e2e_report.json`、`e2e_downloaded.mp4`、
`numerics_report.json`、`perf_report.json`、`frontend_*.mp4`、diff/对照 PNG。

## 6. 残留风险 / 未验证

1. **WebView2 / nsh 实机未测**：本机浏览器 Chrome 159 WebGPU 可用；nsh 壳加载 dist 时的
   WebGPU 开关、显存/device 生命周期仍需在目标壳确认。
2. **无 WASM 兜底**：WebGPU 不可用/适配器缺失时直接阻断并提示，不提供慢速 WASM 推理；
   符合本次路线，但低端无 WebGPU 环境无法使用光流效果。
3. **解码差异**：输入帧由浏览器 WebCodecs/canvas 解码缩放，与 Python 的 ffmpeg swscale
   存在 ~1–2 LSB 差异，经光流放大后端到端逐像素 PSNR ~24 dB；若需逐像素对齐需引入
   ffmpeg.wasm 解码（未做，避免额外 32 MB 运行时与更慢解码）。
4. **解码从素材开头顺序跳过**：`from` 帧很大时需要先解码前面所有帧，长素材/靠后区间
   准备时间会变长；后续可改为基于关键帧+时间戳 seek。
5. **内存/性能**：单会话与 device 常驻；每个光流片段临时分配 GPU state/flow buffer
   （1080p 约 130 MB）并在片段结束销毁；720p 30 帧推理中 JS 中值归一化占比明显，
   后续可移到 GPU 或与 session 输出直接集成。
6. **缓存签名**：`flowSignature` 未包含模型/引擎版本号；目前缓存产物仅存在运行时内存，
   刷新即丢，暂无旧版本产物冲突问题。
7. `flowApi.ts` 与 Vite `/flow-api` 代理作为旧代码保留未使用；README/本地版说明中仍
   提到 Python 后端的旧启动说明未改（不在本次允许修改范围内）。
