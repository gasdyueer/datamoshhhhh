"""Prepare test inputs + Python ONNX Runtime reference outputs for the WebGPU experiment.

Reuses the preprocessing from experiments/onnx-flow/common.py exactly:
  - real frames: s3/cover.mp4 frame 10/11, BGR->RGB, cv2.resize INTER_CUBIC to (w,h), /255
  - random frames: deterministic xorshift32 (same algorithm implemented in app.js)
  - pad-to-64 with zeros, NCHW [1,6,ph,pw], f0 channels 0..2, f1 channels 3..5
  - output flow4 [1,4,ph,pw] -> full flow = flow4[:2] - flow4[2:4], cropped to [h,w,2]

Saves only compact files:
  testdata/real_<size>_f{0,1}.u8   raw uint8 RGB frames (exact pixels fed to model)
  testdata/ref_<case>.f32          cropped float32 [h,w,2] reference flow
  testdata/manifest.json
"""
from __future__ import annotations

import json
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
MODEL = HERE.parent / "onnx-flow" / "ifnet_dynamic.onnx"
VIDEO = REPO / "s3" / "cover.mp4"
OUT = HERE / "testdata"

SIZES = [(480, 270), (1280, 720)]
FRAME_INDEX = 10


def load_frames(video: Path, width: int, height: int, idx0: int = 0):
    cap = cv2.VideoCapture(str(video))
    frames = []
    i = 0
    while len(frames) < idx0 + 2:
        ok, frame = cap.read()
        if not ok:
            break
        if i >= idx0:
            frame = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            frame = cv2.resize(frame, (width, height), interpolation=cv2.INTER_CUBIC)
            frames.append(frame.astype(np.float32) / 255.0)
        i += 1
    cap.release()
    if len(frames) < 2:
        raise RuntimeError(f"could not read 2 frames from {video}")
    return frames[0], frames[1]


def xorshift_float32(n: int, seed: int) -> np.ndarray:
    """Deterministic noise in [0,1), mirrored bit-exactly in app.js.

    s ^= (s << 13); s ^= (s >>> 17); s ^= (s << 5); (uint32)
    value = (s >>> 8) / 2^24
    """
    out = np.empty(n, dtype=np.float32)
    s = seed & 0xFFFFFFFF
    for i in range(n):
        s ^= (s << 13) & 0xFFFFFFFF
        s ^= s >> 17
        s ^= (s << 5) & 0xFFFFFFFF
        s &= 0xFFFFFFFF
        out[i] = (s >> 8) / 16777216.0
    return out


def pad_input(f0: np.ndarray, f1: np.ndarray):
    h, w = f0.shape[:2]
    ph = ((h - 1) // 64 + 1) * 64
    pw = ((w - 1) // 64 + 1) * 64
    x = np.zeros((1, 6, ph, pw), dtype=np.float32)
    x[0, 0:3, :h, :w] = f0.transpose(2, 0, 1)
    x[0, 3:6, :h, :w] = f1.transpose(2, 0, 1)
    return x, ph, pw


def flow_full(flow4: np.ndarray, h: int, w: int) -> np.ndarray:
    f = flow4[0, :, :h, :w]
    return np.ascontiguousarray((f[:2] - f[2:4]).transpose(1, 2, 0), dtype=np.float32)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    so = ort.SessionOptions()
    so.intra_op_num_threads = 5
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    sess = ort.InferenceSession(str(MODEL), sess_options=so, providers=["CPUExecutionProvider"])
    print("reference ORT", ort.__version__, sess.get_providers(), "threads=5")

    manifest = {"model": "experiments/onnx-flow/ifnet_dynamic.onnx", "cases": []}

    for (w, h) in SIZES:
        # --- real frames ---
        f0, f1 = load_frames(VIDEO, w, h, FRAME_INDEX)
        size = f"{w}x{h}"
        for name, fr in ((f"real_{size}_f0.u8", f0), (f"real_{size}_f1.u8", f1)):
            u8 = np.rint(fr * 255.0).astype(np.uint8)
            # sanity: converting back reproduces the float frame used for the reference
            assert np.array_equal(u8.astype(np.float32) / 255.0, fr), "uint8 round trip mismatch"
            (OUT / name).write_bytes(u8.tobytes())
        x, ph, pw = pad_input(f0, f1)
        out = sess.run(None, {"x": x})[0]
        ref = flow_full(out, h, w)
        ref_name = f"ref_real_{size}.f32"
        (OUT / ref_name).write_bytes(ref.tobytes())
        manifest["cases"].append({
            "id": f"real_{size}", "kind": "real", "w": w, "h": h, "ph": ph, "pw": pw,
            "frames": [f"real_{size}_f0.u8", f"real_{size}_f1.u8"],
            "ref": ref_name,
            "input_sum": float(x.astype(np.float64).sum()),
            "input_sumsq": float((x.astype(np.float64) ** 2).sum()),
            "ref_abs_max": float(np.abs(ref).max()),
            "ref_abs_mean": float(np.abs(ref).mean()),
        })
        print(f"real {size}: padded {pw}x{ph} ref max={np.abs(ref).max():.4f} px mean={np.abs(ref).mean():.4f} px")

        # --- deterministic random noise frames ---
        n = h * w * 3
        a = xorshift_float32(n, 12345).reshape(h, w, 3)
        b = xorshift_float32(n, 67890).reshape(h, w, 3)
        x, ph, pw = pad_input(a, b)
        out = sess.run(None, {"x": x})[0]
        ref = flow_full(out, h, w)
        ref_name = f"ref_random_{size}.f32"
        (OUT / ref_name).write_bytes(ref.tobytes())
        manifest["cases"].append({
            "id": f"random_{size}", "kind": "random", "w": w, "h": h, "ph": ph, "pw": pw,
            "seeds": [12345, 67890],
            "ref": ref_name,
            "input_sum": float(x.astype(np.float64).sum()),
            "input_sumsq": float((x.astype(np.float64) ** 2).sum()),
            "ref_abs_max": float(np.abs(ref).max()),
            "ref_abs_mean": float(np.abs(ref).mean()),
        })
        print(f"random {size}: padded {pw}x{ph} ref max={np.abs(ref).max():.4f} px mean={np.abs(ref).mean():.4f} px")

    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    total = sum(p.stat().st_size for p in OUT.iterdir())
    print(f"wrote {OUT} ({total/1e6:.2f} MB)")


if __name__ == "__main__":
    main()
