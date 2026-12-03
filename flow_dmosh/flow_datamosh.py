"""Supermosh 光流 datamosh 引擎。

算法来自 Careaga, Reddy & Aksoy, "Datamoshing with Optical Flow",
SIGGRAPH Asia 2023 Posters.  https://yaksoy.github.io/papers/SIGa23p-Datamosh.pdf

核心三步（论文式 2-5）：

    r_i = remap(d_{i-1}, flow(v_i, v_{i+1}))
    m_i = remap(m_{i-1}, flow(v_i, v_{i+1}))
    d_i = m_i * r_i + (1 - m_i) * v_{i+1}

即：把上一帧的结果按视频的运动矢量推移，推移后空出来的洞用视频当前帧补上。
m 是配套的可用区域掩码，会跟着一起被推移。

和压缩域 datamosh 的区别：这里用的是稠密光流而不是 MPEG 运动矢量，
所以不会出现块状伪影，运动也更平滑。
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import warnings
from pathlib import Path

import numpy as np

warnings.filterwarnings("ignore")


# --------------------------------------------------------------------------
# 依赖定位
# --------------------------------------------------------------------------

DEFAULT_RIFE_DIRS = [
    Path(__file__).resolve().parent.parent / "Practical-RIFE",
    Path.cwd() / "Practical-RIFE",
    Path.home() / "Practical-RIFE",
]


def find_rife_root(explicit: str | None = None) -> Path:
    """找到含 train_log/flownet.pkl 的 Practical-RIFE 目录。"""
    cands = [Path(explicit)] if explicit else []
    env = os.environ.get("SUPERMOSH_RIFE_DIR")
    if env:
        cands.append(Path(env))
    cands += DEFAULT_RIFE_DIRS
    for c in cands:
        if (c / "train_log" / "flownet.pkl").is_file():
            return c
    raise FileNotFoundError(
        "未找到 RIFE 权重（train_log/flownet.pkl）。"
        "设置环境变量 SUPERMOSH_RIFE_DIR 指向 Practical-RIFE 目录。"
    )


def find_ffmpeg() -> str:
    env = os.environ.get("SUPERMOSH_FFMPEG")
    if env and Path(env).is_file():
        return env
    for c in ("ffmpeg", r"C:\Program Files\FFmpeg\bin\ffmpeg.exe"):
        try:
            subprocess.run([c, "-version"], capture_output=True, check=True)
            return c
        except (OSError, subprocess.CalledProcessError):
            continue
    raise FileNotFoundError("未找到 ffmpeg")


# --------------------------------------------------------------------------
# 光流
# --------------------------------------------------------------------------


class FlowModel:
    """Practical-RIFE 4.x 的 IFNet，直接取光流而不是插帧结果。

    RIFE 的 ``flow`` 是 backward warp 用的采样偏移：
    ``out(y, x) = img(y + f_y, x + f_x)``。
    t=0.5 时返回的是半程位移（因为它算的是到中间时刻的运动），
    所以帧间完整位移是 ``2 * flow``；
    两路流（0→1 和 1→0）符号相反，取 ``flow01 - flow10`` 等于两者平均，噪声更小。
    """

    def __init__(self, rife_root: Path | None = None, fp16: bool = True):
        import torch

        self.torch = torch
        self.root = find_rife_root(str(rife_root) if rife_root else None)
        # 用 device_count 而不是 is_available：后者在「装了驱动但看不到卡」
        # （如 CUDA_VISIBLE_DEVICES 为空）时仍返回 True，会导致后面往 cuda 上搬
        self.device = torch.device("cuda" if torch.cuda.device_count() > 0 else "cpu")
        torch.set_grad_enabled(False)

        # torch>=2.6 默认 weights_only=True，加载不了这份旧 checkpoint；
        # 权重存在 CUDA 上，CPU 机器不给 map_location 会直接抛错
        orig = torch.load

        def _patched_load(*a, **k):
            k.setdefault("weights_only", False)
            k.setdefault("map_location", self.device)
            return orig(*a, **k)

        torch.load = _patched_load
        try:
            sys.path.insert(0, str(self.root))
            from train_log.RIFE_HDv3 import Model  # noqa: E402

            self.model = Model()
            self.model.load_model(str(self.root / "train_log"), -1)
        finally:
            torch.load = orig

        self.model.eval()
        # 不用 model.device()：它按 torch.cuda.is_available() 判断，可能搬错
        self.model.flownet.to(self.device)
        self.fp16 = fp16 and self.device.type == "cuda"

    # ---------------- 基础张量操作 ----------------

    def _to_tensor(self, rgb: np.ndarray):
        t = self.torch.from_numpy(rgb.transpose(2, 0, 1).copy()).float().unsqueeze(0)
        return t.to(self.device)

    def _pad_to(self, t, mult: int = 64):
        _, _, h, w = t.shape
        ph = ((h - 1) // mult + 1) * mult
        pw = ((w - 1) // mult + 1) * mult
        return self.torch.nn.functional.pad(t, (0, pw - w, 0, ph - h)), h, w

    def flow_between(self, f0: np.ndarray, f1: np.ndarray) -> np.ndarray:
        """返回 HxWx2 的帧间完整位移（float32）。

        f0 / f1: HxWx3 float32, 0..1
        """
        T = self.torch
        a = self._to_tensor(f0)
        b = self._to_tensor(f1)
        a, h, w = self._pad_to(a)
        b, _, _ = self._pad_to(b)

        cat = T.cat((a, b), 1)
        with T.no_grad():
            flow_list, _, _ = self.model.flownet(cat, 0.5, [16, 8, 4, 2, 1])
        fl = flow_list[-1]
        # flow01 是 0→1 的半程流，flow10 是 1→0 的半程流（符号相反）
        full = fl[:, :2] - fl[:, 2:4]
        out = full[0, :, :h, :w].permute(1, 2, 0).float().cpu().numpy()
        return np.ascontiguousarray(out, dtype=np.float32)


# --------------------------------------------------------------------------
# 重映射
# --------------------------------------------------------------------------


def warp(img: np.ndarray, flow: np.ndarray, torch_mod, device, mode: str = "zeros"):
    """按光流推移图像。img: HxWxC, flow: HxWx2 -> 采样偏移 (dy, dx 顺序内部处理)。"""
    T = torch_mod
    h, w = img.shape[:2]
    t = T.from_numpy(np.ascontiguousarray(img)).float().to(device)
    if t.ndim == 2:
        t = t[:, :, None]
    t = t.permute(2, 0, 1).unsqueeze(0)  # 1xCxHxW

    f = T.from_numpy(np.ascontiguousarray(flow)).float().to(device).unsqueeze(0)  # 1xHxWx2
    fx = f[..., 0]
    fy = f[..., 1]

    yy, xx = T.meshgrid(
        T.arange(h, device=device, dtype=T.float32),
        T.arange(w, device=device, dtype=T.float32),
        indexing="ij",
    )
    gx = (xx + fx) / (w - 1) * 2 - 1
    gy = (yy + fy) / (h - 1) * 2 - 1
    grid = T.stack((gx, gy), -1).to(T.float32)

    out = T.nn.functional.grid_sample(
        t.to(T.float32), grid, mode="bilinear", padding_mode=mode, align_corners=True
    )
    return out[0].permute(1, 2, 0).cpu().numpy()


# --------------------------------------------------------------------------
# 视频 IO
# --------------------------------------------------------------------------


def probe_size(path: str) -> tuple[int, int]:
    ff = find_ffmpeg()
    p = subprocess.run(
        [ff, "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", path],
        capture_output=True, text=True, check=True,
    )
    w, h = p.stdout.strip().split("x")[:2]
    return int(w), int(h)


def read_frames(path: str, width: int, height: int, skip: int = 0, count: int | None = None):
    """按目标分辨率读帧，yield HxWx3 float32 (0..1)。"""
    ff = find_ffmpeg()
    vf = f"scale={width}:{height}:flags=bicubic,format=rgb24"
    cmd = [ff, "-v", "error", "-i", path, "-vf", vf, "-f", "rawvideo", "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, bufsize=width * height * 3 * 4)
    frame_bytes = width * height * 3
    idx = 0
    try:
        while True:
            buf = proc.stdout.read(frame_bytes)
            if not buf or len(buf) < frame_bytes:
                break
            if idx >= skip:
                yield np.frombuffer(buf, dtype=np.uint8).reshape(height, width, 3).astype(np.float32) / 255.0
                if count is not None and idx - skip + 1 >= count:
                    break
            idx += 1
    finally:
        proc.stdout.close()
        proc.kill()
        proc.wait()


class FFmpegWriter:
    """把 float 帧写进 ffmpeg，得到 h264 mp4。

    必须输出 baseline profile + level 4.2 (avc1.42c02a)：
    前端把它当作普通素材重新封装进时间线，用的是 Supermosh 转换阶段
    统一的 decoderConfig。如果这里输出 High profile，SPS 对不上，
    播放器按 baseline 解码就会得到满屏彩色条纹。
    """

    def __init__(self, path: str, width: int, height: int, fps: float, crf: int = 16):
        ff = find_ffmpeg()
        self.width, self.height = width, height
        self.proc = subprocess.Popen(
            [ff, "-v", "error", "-y",
             "-f", "rawvideo", "-pix_fmt", "rgb24",
             "-s", f"{width}x{height}", "-r", f"{fps}",
             "-i", "-",
             "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf),
             "-profile:v", "baseline", "-level:v", "4.2",
             "-x264-params", "keyint=30:min-keyint=30:scenecut=0",
             "-pix_fmt", "yuv420p", "-movflags", "+faststart",
             path],
            stdin=subprocess.PIPE,
        )

    def write(self, frame: np.ndarray):
        arr = np.clip(frame * 255.0 + 0.5, 0, 255).astype(np.uint8)
        self.proc.stdin.write(np.ascontiguousarray(arr).tobytes())

    def close(self):
        self.proc.stdin.close()
        self.proc.wait()


# --------------------------------------------------------------------------
# 论文算法
# --------------------------------------------------------------------------
#
# 论文式 (2)-(5) 是**转场**工具，不是无限循环：
#
#   r_i = remap(d_{i-1}, flow(v_i, v_{i+1}))
#   m_i = remap(m_{i-1}, flow(v_i, v_{i+1}))
#   d_i = m_i * r_i + (1 - m_i) * v_{i+1}
#
# d 是「从 c 一路推过来的画面」，m 是它的可用性掩码。c 的内容在推移中
# 不断出界/撕裂，m 单调不增，最终完全由 v 接管 —— 这就是转场结束。
# 所以下面两个模式的区别只是 d 的作用域：
#
#   * compose_window：每个输出帧都重置为 c，只推移 1..N 次。
#     c 的信息永远刚出界就被重新引入，视觉上永远不会被磨损，
#     同时每一帧都在被真实光流撕裂 —— 反复可用的故障质感。
#   * transition：严格照论文，d 一路累积到底，用于 c -> V 的转场。
#
# 早先直接对整段视频跑 transition 式，实测 10 帧内 m 就掉到 0.16、
# 30 帧归零，画面退化成竖直糊条。那不是实现错，是这段手持素材
# 位移太大（~15px/帧），内容立刻整块飘出画面。


def _normalize_flow(flow: np.ndarray, anchor: float) -> np.ndarray:
    """扣掉全局运动，只留局部相对运动。anchor=1 完全扣掉，0 保留原样。"""
    if anchor <= 0:
        return flow
    gx = float(np.median(flow[..., 0]))
    gy = float(np.median(flow[..., 1]))
    return flow - np.array([gx, gy], dtype=np.float32) * float(anchor)


def datamosh_compose(
    content: np.ndarray,
    frames,
    model: FlowModel,
    window: int = 2,
    warp_scale: float = 0.65,
    edge_mode: str = "border",
    anchor: float = 1.0,
    fill: float = 1.0,
    keep_content: float = 1.0,
    out_writer: FFmpegWriter | None = None,
    progress=None,
    total: int | None = None,
):
    """时窗合成：第 i 个输出帧 = content 被 frames[i..i+window] 的运动推移后合成。

    关键点是 frames 必须是**连续的原始帧序列**，不再复用同一小段。
    早先版本把 window+1 帧循环塞进来当源，结果光流对永远是同样那几对，
    输出就成了「三帧一循环、还带着一次倒跳」—— 肉眼看到的就是抽搐。
    推移用的运动必须随输出时间滑动，画面才会持续演化。

    Parameters
    ----------
    window : int        时窗深度（帧）。1 = 只推一次（最干净的拖尾），
                        越大内容被连续撕得越碎。输出帧数 = len(frames) - window。
    anchor : float      扣掉镜头整体位移的强度。手持素材建议 1.0，
                        否则内容会被镜头带着整块飘出画面。
    fill   : float      洞穴填充强度 0..1。1 = 用同时刻的视频帧填充，
                        0 = 保留推移后残留的内容（会出现拉伸痕迹）。
    keep_content : float 稍微压低掩码可以让视频更多地渗进来。
    """
    T = model.torch
    dev = model.device

    frames = list(frames)
    window = max(1, int(window))
    if len(frames) <= window:
        raise ValueError("帧数不够：需要至少 window+1 帧才能推出 1 帧")

    ones = np.ones(content.shape[:2], dtype=np.float32)
    n_out = len(frames) - window
    flow_cache: dict[int, np.ndarray] = {}
    n = 0

    def flow_at(j: int) -> np.ndarray:
        """第 j 帧到第 j+1 帧的帧间位移（已扣全局运动、乘倍率）。"""
        hit = flow_cache.get(j)
        if hit is not None:
            return hit
        flow = _normalize_flow(
            model.flow_between(frames[j], frames[j + 1]), anchor
        ) * float(warp_scale)
        flow_cache[j] = flow
        # 滚动淘汰：i 只增不减，旧的光流后面用不到
        for k in [k for k in flow_cache if k < j - window]:
            del flow_cache[k]
        return flow

    for i in range(n_out):
        # 从 content 出发，连续推 window 次；每次都用当前时刻的光流
        d = content
        m = ones
        for k in range(window):
            flow = flow_at(i + k)
            d = warp(d, flow, T, dev, mode=edge_mode)
            m = warp(m, flow, T, dev, mode=edge_mode)[..., 0]

        mw = np.clip(m * float(keep_content), 0.0, 1.0)[..., None]
        # 空洞用同时刻的视频帧补，保证视频层和输出时间对齐
        frame = frames[i]
        d = mw * d + (1.0 - mw) * (frame * float(fill) + (1.0 - float(fill)) * d)
        d = np.clip(d, 0.0, 1.0)

        if out_writer is not None:
            out_writer.write(d)
        n += 1
        if progress and total:
            progress(min(n / total, 1.0))

    return n


def datamosh_transition(
    content: np.ndarray,
    frames,
    model: FlowModel,
    warp_scale: float = 1.0,
    edge_mode: str = "zeros",
    anchor: float = 0.0,
    out_writer: FFmpegWriter | None = None,
    progress=None,
    total: int | None = None,
):
    """严格按论文式 (5)：d 从 c 一路累积推移，用于 c -> V 的转场。

    结束时 d 已经完全由 frames 接管，这是论文描述的正常收尾，
    所以这个模式适合放在时间线末尾当转场，而不是循环。
    """
    T = model.torch
    dev = model.device

    d = content.copy()
    m = np.ones(content.shape[:2], dtype=np.float32)
    prev = None
    n = 0

    for frame in frames:
        if prev is None:
            prev = frame
            n += 1
            if out_writer is not None:
                out_writer.write(d)
            continue

        flow = _normalize_flow(model.flow_between(prev, frame), anchor) * float(warp_scale)

        r = warp(d, flow, T, dev, mode=edge_mode)
        mw = warp(m, flow, T, dev, mode=edge_mode)[..., 0]
        mw = np.clip(mw, 0.0, 1.0)[..., None]

        d = np.clip(mw * r + (1.0 - mw) * frame, 0.0, 1.0)
        m = np.clip(mw[..., 0], 0.0, 1.0)

        if out_writer is not None:
            out_writer.write(d)
        n += 1
        if progress and total:
            progress(min(n / total, 1.0))

        prev = frame

    return n
