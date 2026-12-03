"""Supermosh 光流 datamosh 本地服务。

只依赖 Python 标准库 + numpy + torch/PIL，不引 FastAPI，
免得为了一个效果又往项目里塞一堆依赖。

启动：
    python flow_dmosh/server.py --port 5198

接口（全部是本机回环，浏览器通过 vite 代理访问）：

    GET  /health                          -> 模型状态
    POST /datamosh  {source, content_time, in_time, out_time,
                     mode, warp_scale, anchor, fill, width, fps}
                                          -> 返回生成的 mp4（二进制）

source 必须是本机绝对路径（浏览器本地上传的文件没法直接给后端读，
所以前端会把它上传到临时目录再传路径过来）。
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))

from flow_datamosh import (  # noqa: E402
    FFmpegWriter,
    FlowModel,
    datamosh_compose,
    datamosh_transition,
    find_ffmpeg,
    read_frames,
)

_MODEL: FlowModel | None = None
_TMP = Path(tempfile.mkdtemp(prefix="supermosh-flow-"))


def get_model() -> FlowModel:
    global _MODEL
    if _MODEL is None:
        _MODEL = FlowModel()
    return _MODEL


def probe_fps(path: str, default: float = 30.0) -> float:
    ff = find_ffmpeg()
    try:
        p = subprocess.run(
            [ff, "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0:s=x", path],
            capture_output=True, text=True, check=True,
        )
        num, _, den = p.stdout.strip().partition("/")
        return float(num) / float(den or 1) if float(num) else default
    except Exception:
        return default


def grab_frame(path: str, t: float, width: int, height: int) -> np.ndarray:
    """按时间点抓一帧作为 content。"""
    ff = find_ffmpeg()
    out = _TMP / "content.png"
    subprocess.run(
        [ff, "-v", "error", "-y", "-ss", f"{t:.4f}", "-i", path,
         "-frames:v", "1", "-vf", f"scale={width}:{height}:flags=bicubic",
         str(out)],
        check=True,
    )
    from PIL import Image
    return np.asarray(Image.open(out).convert("RGB")).astype(np.float32) / 255.0


def fpos(path: str, t: float) -> int:
    return max(0, int(round(t * probe_fps(path))))


def handle_datamosh(body: dict) -> Path:
    src = body["source"]
    width = int(body.get("width", 480))
    height = int(body.get("height", 270))
    fps = float(body.get("fps") or probe_fps(src))
    mode = body.get("mode", "compose")
    warp_scale = float(body.get("warp_scale", 0.65))
    anchor = float(body.get("anchor", 1.0))
    fill = float(body.get("fill", 1.0))

    model = get_model()

    out = _TMP / f"flown-{abs(hash(json.dumps(body, sort_keys=True))) & 0xFFFFFFF}.mp4"
    if out.exists():
        return out

    if mode == "transition":
        # c = 起始点画面，V = in..out 之间的运动
        content = grab_frame(src, float(body["content_time"]), width, height)
        frames = read_frames(src, width, height,
                             skip=fpos(src, float(body["in_time"])),
                             count=int(body["out_frame"]) - int(body["in_frame"]) + 1)
        writer = FFmpegWriter(str(out), width, height, fps)
        datamosh_transition(content, frames, model, warp_scale=warp_scale,
                            edge_mode="zeros", anchor=float(body.get("anchor", 0.0)),
                            out_writer=writer)
        writer.close()
        return out

    # compose：第 i 个输出帧 = content 被 frames[i..i+window] 的运动推移后合成
    window = max(1, int(body.get("window", 2)))
    in_frame = int(body["in_frame"])
    out_frame = int(body["out_frame"])
    total = max(1, out_frame - in_frame)

    # 必须读连续的真实帧：输出 total 帧需要 total + window 帧的原始素材，
    # 否则光流对会被复用成周期性循环，画面就会周期性抽搐
    frames = list(read_frames(src, width, height,
                             skip=in_frame, count=total + window))
    if len(frames) <= window:
        raise ValueError(
            f"帧数不够：需要至少 {window + 1} 帧，实际只读到 {len(frames)} 帧。"
            f"把片段往前挪一点，或把时窗调小。"
        )
    # 片段贴近素材结尾时会少读几帧，按实际长度出片，末端少几帧总比直接失败好
    if len(frames) < total + window:
        print(f"[flow] 素材末尾帧数不足，输出 {len(frames) - window} 帧"
              f"（原计划 {total} 帧）", file=sys.stderr)

    content = grab_frame(src, in_frame / fps, width, height)

    writer = FFmpegWriter(str(out), width, height, fps)
    datamosh_compose(content, frames, model, window=window,
                     warp_scale=warp_scale, edge_mode="border",
                     anchor=anchor, fill=fill, out_writer=writer)
    writer.close()
    return out


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("[flow] " + (fmt % args) + "\n")

    def _json(self, code: int, payload: dict):
        raw = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.path.startswith("/health"):
            try:
                m = get_model()
                self._json(200, {
                    "ok": True,
                    "device": str(m.device),
                    "rife": str(m.root),
                })
            except Exception as e:
                self._json(500, {"ok": False, "error": str(e)})
            return
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path.startswith("/upload"):
            n = int(self.headers.get("Content-Length", 0))
            name = self.headers.get("X-Filename", "clip.mp4")
            dst = _TMP / f"upload-{abs(hash(name)) & 0xFFFFF}-{name}"
            with open(dst, "wb") as f:
                remaining = n
                while remaining > 0:
                    chunk = self.rfile.read(min(1 << 20, remaining))
                    if not chunk:
                        break
                    f.write(chunk)
                    remaining -= len(chunk)
            self._json(200, {"path": str(dst)})
            return

        if self.path.startswith("/datamosh"):
            try:
                n = int(self.headers.get("Content-Length", 0))
                body = json.loads(self.rfile.read(n) or b"{}")
                out = handle_datamosh(body)
                data = out.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except Exception as e:
                traceback.print_exc()
                self._json(500, {"error": str(e)})
            return

        self._json(404, {"error": "not found"})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=5198)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()

    print(f"[flow] 临时目录 {_TMP}")
    print("[flow] 预热 RIFE ...")
    try:
        m = get_model()
        print(f"[flow] 就绪 device={m.device} rife={m.root}")
    except Exception as e:
        print(f"[flow] 预热失败（仍会启动，请求时再报错）: {e}")

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"[flow] http://{args.host}:{args.port}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        shutil.rmtree(_TMP, ignore_errors=True)


if __name__ == "__main__":
    main()
