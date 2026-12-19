# datamosh 光流后端 IFNet → ONNX 可行性实验

结论：**可行**。Practical-RIFE 4.25 的 IFNet 前向（`flow_list[-1]`，4 通道）可以直接用
torch.onnx 导出为 **动态 H/W、batch=1、fp32、opset 16** 的 ONNX，`grid_sample`
被保留为标准 `GridSample` 算子，在 onnxruntime 1.20.2 的 CUDA / CPU Provider 上
都能直接跑，无需手写双线性采样替代实现。数值误差在真实视频帧上 **≤ 0.034 px（最大）
/ ~0.0001 px（平均）**，对 datamosh 的视觉结果无感知影响。GPU 上 ORT 比 PyTorch
慢约 13–18%；CPU 上调好线程数后 ORT 比 PyTorch 快约 1.1–2.0×。

## 实验环境

- Windows，RTX 4060 Laptop GPU（CUDA 可用），20 逻辑核 CPU
- Python 3.12（`Python 3.12`），torch 2.7.1+cu128
- onnx 1.23.2（系统已有），onnxruntime-gpu 1.20.2（装在 `experiments/onnx-flow/.venv`，
  使用 `--system-site-packages` 复用 torch）
- RIFE 代码/权重：`E:\path\to\Practical-RIFE`
  （`train_log/flownet.pkl`，可用 `SUPERMOSH_RIFE_DIR` 覆盖）
- 真实帧来自仓库 `s3/cover.mp4` 第 10/11 帧（通过 OpenCV 按目标分辨率 bicubic
  缩放到 480x270 / 1280x720），另用固定种子的随机噪声帧测最坏情况

## 1. 导出

脚本：`export_onnx.py`。包装器 `IFNetFlowOnly` 只做一件事：

```python
flow_list, _, _ = flownet(x, 0.5, [16, 8, 4, 2, 1])
return flow_list[-1]   # [1, 4, H, W] = (flow01, flow10)
```

与 `flow_dmosh/flow_datamosh.py` 的 `FlowModel.flow_between` 完全一致：
输入是 `cat(a, b, 1)` 的 `[1,6,H,W]` 归一化 0..1 RGB 图像（H/W pad 到 64 的倍数），
输出取 `fl[-1]`，再在外部算 `flow01 - flow10` 得到完整帧间位移。导出时权重从
`flownet.pkl` 加载（沿用 RIFE `rank=-1` 的 `module.` 前缀剥离逻辑），模型置 eval，
使用 torch.onnx legacy exporter（opset 16），输入/输出动态轴 H/W。

产物：`ifnet_dynamic.onnx`（约 21.7 MiB）。图信息：

- IR 8，opset 16，777 个节点
- 算子统计：Conv×56、LeakyRelu×56、ConvTranspose×7、DepthToSpace×5、
  **GridSample×16**（`align_corners=1, mode=bilinear, padding_mode=border`）、
  **Resize×14**（`coordinate_transformation_mode=half_pixel, mode=linear`）等
- 32 位 fp32 权重/激活；**注意 `FlowModel` 的 `fp16` 标志实际从未使用**
  （`flow_between` 里没有 `.half()`），生产管线本来就是 fp32，所以本次导出 fp32，
  未做 fp16 转换
- 输入 `x` 形状 `[1, 6, H, W]`（H/W 为动态符号），输出 `flow` `[1, 4, H, W]`

先做的静态形状导出（512x320、1280x768）也成功，数值/速度与动态版基本一致；最终保留
动态版，因为一个模型同时覆盖 270p/720p 以及任意 pad 后尺寸。静态产物已清理，可用脚本
重新生成：`python export_onnx.py --mode static --height 320 --width 512 --out ifnet_static.onnx`。

## 2. 数值对比

脚本：`compare_onnx.py`。对比的是最终用于 datamosh 的 `flow01 - flow10`
（像素单位）的逐元素绝对差；参考值是 PyTorch `FlowModel`（CUDA，fp32），测试
模型 `ifnet_dynamic.onnx`。原始 JSON：`numerics_dynamic.json`、`numerics_torchcpu.json`。

### 真实帧对（`s3/cover.mp4` 第 10→11 帧）

| 分辨率 | ORT Provider | max abs diff (px) | mean abs diff (px) | 该帧 flow 最大幅值 (px) |
| --- | --- | --- | --- | --- |
| 480x270 | CUDA | 0.0335 | 0.000110 | 3.06 |
| 480x270 | CPU | 0.0103 | 0.000107 | 3.06 |
| 1280x720 | CUDA | 0.00835 | 0.000194 | 8.22 |
| 1280x720 | CPU | 0.00733 | 0.000150 | 8.22 |

参考值换成 **PyTorch CPU** 时，ORT CPU 的输出与 PyTorch CPU 几乎逐位一致：

| 分辨率 | ORT CPU vs Torch CPU max / mean (px) |
| --- | --- |
| 480x270 | 0.00045 / 0.0000030 |
| 1280x720 | 0.00073 / 0.0000109 |

即：真实帧上主要误差来自 GPU kernel（CUDA grid_sample / conv 累加顺序）与 CPU
参考实现之间的数值差异，而不是 ONNX 导出或算子降精度；ORT CPU 与 Torch CPU
的差异小到可以忽略。

### 随机噪声帧对（最坏情况压力测试）

| 分辨率 | ORT Provider | max abs diff (px) | mean abs diff (px) | 该帧 flow 最大/平均幅值 (px) |
| --- | --- | --- | --- | --- |
| 480x270 | CUDA | 0.935 | 0.0127 | 17.57 / 5.06 |
| 480x270 | CPU | 1.402 | 0.0160 | 17.57 / 5.06 |
| 1280x720 | CUDA | 2.494 | 0.0369 | 34.12 / 11.31 |
| 1280x720 | CPU | 2.756 | 0.0499 | 34.12 / 11.31 |

随机噪声会产生 17–34 px 的极端光流，此时局部最大误差可到 1–2.5 px，但平均误差
只有 0.013–0.05 px（约 flow 平均强度的 0.25–0.4%）。真实视频帧的误差更是
0.03 px 量级。对以 0.65 倍缩放推移画面、带双线性 remap 的 datamosh 来说完全够用。

## 3. 速度对比（单次前向，不含模型加载）

脚本：`benchmark.py`；预热 10 次，CUDA 测 100 次、CPU 测 10 次，取平均（同时记录
中位数/最小/最大，见 `benchmark.json`）。输入按 `FlowModel` 的 pad-to-64 形状：
480x270 → 512x320，1280x720 → 1280x768；ORT CPU 设置 `intra_op_num_threads=5`
（原因见“坑”一节）。PyTorch 为原版 IFNet 前向（CUDA fp32 / CPU 默认 14 线程）。

| 分辨率（pad 后） | 实现 | 设备 | mean (ms) | median (ms) | 相对 |
| --- | --- | --- | --- | --- | --- |
| 480x270 (512x320) | PyTorch | CUDA | 21.72 | 21.60 | 1.00× |
| 480x270 (512x320) | ONNX Runtime | CUDA | 25.72 | 25.15 | 慢 18% |
| 480x270 (512x320) | PyTorch | CPU | 337.72 | 316.49 | 1.00× |
| 480x270 (512x320) | ONNX Runtime | CPU (5 线程) | 172.66 | 171.86 | **快 1.96×** |
| 1280x720 (1280x768) | PyTorch | CUDA | 153.49 | 153.19 | 1.00× |
| 1280x720 (1280x768) | ONNX Runtime | CUDA | 172.82 | 172.78 | 慢 13% |
| 1280x720 (1280x768) | PyTorch | CPU | 1258.66 | 1249.47 | 1.00× |
| 1280x720 (1280x768) | ONNX Runtime | CPU (5 线程) | 1102.92 | 1101.45 | **快 1.14×** |

### ORT CPU 线程数扫描（`thread_sweep.py`，5 次平均）

本机 ORT 默认 `intra_op_num_threads=0`（使用全部 20 逻辑核）存在严重超线程争用，
反而比 5 线程慢 2.8×（480p）/ 1.9×（720p）：

| 线程数 | 480x270 (ms) | 1280x720 (ms) |
| --- | --- | --- |
| 1 | 546.4 | 3215.8 |
| 2 | 296.9 | 1820.8 |
| 3 | 222.6 | 1377.5 |
| 4 | 180.0 | 1128.8 |
| **5** | **173.2** | **1064.9** |
| 6 | 182.9 | 1079.4 |
| 8 | 234.6 | 1224.8 |
| 10 | 352.4 | 1506.5 |
| 14 | 491.0 | 2104.7 |
| 20（≈默认） | 806.7 | 3035.2 |

ORT 默认线程下完整 benchmark 为 `benchmark_ort_default_threads.json`：480p CPU
485.77 ms、720p CPU 2091.53 ms（即未调线程前 ORT CPU 比 PyTorch 慢约 1.3–1.5×，
调完 5 线程后反超）。PyTorch CPU 线程同样有影响，但默认 14 线程已是本机较优值
（4/8/14 线程 480p 分别 410/338/310 ms，720p 分别 1513/1332/1195 ms）。

### 静态 vs 动态形状

同一 1280x768 输入下静态导出 vs 动态导出（`benchmark_static_720.json` vs
`benchmark.json`，ORT 数值）：CUDA 169.36 vs 172.82 ms、CPU(5 线程) 1064.35 vs
1102.92 ms（不同轮次 GPU 计时本身有约 5–10% 波动）。动态轴带来的 Shape/Slice/Gather
开销很小（约 2–4%），建议直接用动态模型；如果固定分辨率追求极限，可为每个 pad 尺寸
缓存静态 session 并尝试开启 CUDA Graph。

## 4. 遇到的坑

1. **GridSample 没有报错**：torch 2.7 legacy exporter + opset 16 能原生导出
   `F.grid_sample(align_corners=True, padding_mode='border', mode='bilinear')` 为
   ONNX `GridSample`（16 个），onnxruntime 1.20.2 的 CUDA/CPU 都支持，因此**不需要**
   双线性采样替代实现。`F.interpolate(..., mode='bilinear', align_corners=False)` 导出为
   `Resize`（half_pixel），同样正常。
2. **动态轴是“真动态”，但尺寸必须是 64 的倍数**：IFNet 每个 IFBlock 内部先按
   `scale=16/8/4/2/1` 缩小再放大回原尺寸，padding 到 64 的倍数才能保证往返尺寸
   严格相等（与 `FlowModel._pad_to(..., mult=64)` 的原因一致）。实测输入
   320x512、384x640、448x448、512x320、1280x768 均正常；352x512（32 的倍数但不是
   64 的倍数）和未 pad 的 270x480 会在 `/flownet/Concat_10` 处因两边 H 尺寸不一致
   （如 352 vs 384）报错。**调用方必须继续做 pad-to-64**，不能直接喂 480x270。
3. **fp16 是名义上的**：`FlowModel.__init__` 设置 `self.fp16 = fp16 and cuda`，
   但 `flow_between` 从未把模型或输入转成 half，全程 fp32。ONNX 只导出实际执行的
   fp32 路径即可，不存在 fp16 精度损失问题。（未来若真上 fp16，需要重新做数值验证。）
4. **ORT CPU 默认线程数会严重拖慢**：必须显式设置 `intra_op_num_threads`（本机最佳
   为 5；不同 CPU 核心数/大小核机器需用 `thread_sweep.py` 重扫）。这是本次
   CPU 速度结论翻转的关键，也是 Rust 侧 `ort` 必须配置的项。
5. **ORT CUDA 略慢于 PyTorch，且有 Memcpy 警告**：ORT CUDA 加载时提示有 10 个
   `Memcpy` 节点被加入 `main_graph`（并提示可能无法启用 CUDA Graph）。虽然本模型
   GPU 单次仅 25–173 ms，但 ORT CUDA 比 PyTorch 慢 13–18%。另外 PyTorch 的
   `grid_sample` CUDA kernel 与 ORT 的 CUDA `GridSample` 在随机噪声极端流上会有
   1–2.5 px 最大差（平均 0.04 px），属于正常的 GPU 数值/kernel 实现差异。
6. **Windows 上 ORT CUDA EP 依赖 cuDNN 9 DLL**：本实验通过在进程内把
   torch 的 `Lib\site-packages\torch\lib` 加入 `PATH` / `os.add_dll_directory`
   复用 torch 自带的 cuDNN 9。未来 Rust 独立运行时应自带匹配的 CUDA/cuDNN runtime
   或改用其它 EP。

## 5. 下一步建议（Rust + ort / WebGPU）

- **Rust + onnxruntime（ort crate）**：路线可行，直接用 `ifnet_dynamic.onnx`。需要：
  - 输入侧复刻 `FlowModel._pad_to(mult=64)`：两帧归一化到 0..1 后 pad 到 64 倍数，
    拼成 NCHW `[1,6,H,W]` f32；输出 `[1,4,H,W]`，在 Rust 里做
    `flow = out[0] - out[2]`、`flow = out[1] - out[3]` 得到 HxWx2（后再按原 h/w 裁切）。
    建议把 `flow01 - flow10` 也加进导出 wrapper 作为最后两通道 subtraction 输出，
    减少 Rust 侧样板（需重新导出并复测）。
  - CPU 路径显式设 `intra_op_num_threads`（本机 5），并按目标机器做 1–N 扫描；
    预期 480p ~0.17s、720p ~1.1s，与 PyTorch CPU 同级或更快。
  - GPU 路径：优先保证 CUDA/cuDNN 9 runtime 随桌面壳分发（或评估 Windows 上的
    DirectML EP / TensorRT EP 是否支持全部算子）。如果目标分辨率固定，可对
    512x320、1280x768 等常见 bucket 使用静态 ONNX + CUDA Graph，或尝试 TensorRT
    FP16 获取比 PyTorch 更快的速度；但这属于后续优化，不影响可行性结论。
  - 光流之后还有 numpy `warp`（grid_sample）+ 掩码合成 + ffmpeg 编码；本次只验证了
    IFNet 前向。Rust 移植时 `warp` 可以直接用同一套 `GridSample` 思路（或手写
    双线性 remap），但需要再测一次端到端吞吐。
- **WebGPU**：ONNX Runtime Web 的 WebGPU EP 对 `GridSample`/`Resize` 动态形状的支持
  和性能需要单独验证（本实验未测浏览器侧）。建议用 `ifnet_dynamic.onnx` 在
  ORT Web WebGPU 上做一次最小 demo；若算子不支持或性能不足，优先导出固定 bucket
  的静态图（减少 Shape 动态算子、利于图融合），仍不行再考虑 WebGL/WebGPU 自写
  shader 实现 conv/光流（工作量大）。考虑到 720p GPU 单次 ~150–170 ms 量级，
  浏览器端若能用上 WebGPU，体验应接近桌面；纯 WASM CPU 会慢到 1s+/帧，不建议做
  交互预览的默认路径。

## 6. 复现

```powershell
cd experiments/onnx-flow
python -m venv --system-site-packages .venv
.venv/Scripts/python -m pip install -r requirements.txt

# 1) 导出动态 ONNX（默认读取 SUPERMOSH_RIFE_DIR 或脚本内默认 RIFE 路径）
.venv/Scripts/python export_onnx.py --mode dynamic --out ifnet_dynamic.onnx
# 静态版示例：
.venv/Scripts/python export_onnx.py --mode static --height 320 --width 512 --out ifnet_static.onnx

# 2) 数值对比（真实帧 + 随机帧，CUDA/CPU；也可加 --torch-device cpu）
.venv/Scripts/python compare_onnx.py --models ifnet_dynamic.onnx --frame-index 10 --json-out numerics_dynamic.json

# 3) 速度对比（ORT CPU 线程=5；默认线程可加 --ort-cpu-threads 0）
.venv/Scripts/python benchmark.py --model ifnet_dynamic.onnx --runs-gpu 100 --runs-cpu 10 --ort-cpu-threads 5 --json-out benchmark.json
.venv/Scripts/python thread_sweep.py
```

保留文件：`export_onnx.py`、`compare_onnx.py`、`benchmark.py`、`common.py`、
`thread_sweep.py`、`requirements.txt`、`ifnet_dynamic.onnx`、`RESULT.md` 以及
各次实测的 `*.json`（`numerics_dynamic.json`、`numerics_torchcpu.json`、
`numerics_static.json`、`benchmark.json`、`benchmark_dynamic.json`、
`benchmark_static_720.json`）。按约束未修改 `src/`、`flow_dmosh/`、`package.json`，
未提交 git。
