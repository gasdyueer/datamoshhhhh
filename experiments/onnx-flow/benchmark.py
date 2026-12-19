"""Benchmark PyTorch IFNet vs ONNX Runtime IFNet single-forward latency.

Shapes match flow_dmosh FlowModel padding (multiple of 64):
  480x270  -> 512x320
  1280x720 -> 1280x768
Warmup runs are excluded; reported numbers are mean / median / min / max over
the measured runs (no model-loading time).
"""
from __future__ import annotations

import argparse
import json
import statistics
import time
from pathlib import Path

import numpy as np
import torch

from common import (
    HERE,
    load_frames,
    load_torch_flow_model,
    make_input_tensor,
    make_ort_session,
    pad_to_multiple,
)

SIZES = [(480, 270), (1280, 720)]


def timeit(fn, runs: int, warmup: int, sync=None):
    for _ in range(warmup):
        fn()
    if sync:
        sync()
    times = []
    for _ in range(runs):
        t0 = time.perf_counter()
        fn()
        if sync:
            sync()
        times.append((time.perf_counter() - t0) * 1000.0)  # ms
    return {
        "runs": runs,
        "mean_ms": statistics.mean(times),
        "median_ms": statistics.median(times),
        "min_ms": min(times),
        "max_ms": max(times),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="ifnet_dynamic.onnx")
    ap.add_argument("--video", default=str(HERE.parent.parent / "s3" / "cover.mp4"))
    ap.add_argument("--frame-index", type=int, default=10)
    ap.add_argument("--runs-gpu", type=int, default=100)
    ap.add_argument("--runs-cpu", type=int, default=20)
    ap.add_argument("--ort-cpu-threads", type=int, default=5,
                    help="ORT intra_op_num_threads for CPU EP (5 was fastest in sweep; 0 = ORT default)")
    ap.add_argument("--warmup", type=int, default=10)
    ap.add_argument("--sizes", default="480x270,1280x720")
    ap.add_argument("--json-out", default="benchmark.json")
    args = ap.parse_args()

    sizes = [tuple(int(v) for v in s.lower().split("x")) for s in args.sizes.split(",")]

    model_path = str((HERE / args.model).resolve()) if not Path(args.model).is_absolute() else args.model

    tm_cuda = load_torch_flow_model("cuda")
    tm_cpu = load_torch_flow_model("cpu")
    T = tm_cuda.torch
    sync_cuda = torch.cuda.synchronize

    ort_sess = {
        "cuda": make_ort_session(model_path, "cuda"),
        "cpu": make_ort_session(model_path, "cpu", cpu_threads=args.ort_cpu_threads or None),
    }

    results = {}
    for (w, h) in sizes:
        f0, f1 = load_frames(args.video, w, h, args.frame_index)
        tensor, h, w = make_input_tensor(f0, f1)
        ph, pw = int(tensor.shape[2]), int(tensor.shape[3])
        x_np = np.ascontiguousarray(tensor.numpy())
        x_cuda = tensor.to("cuda")
        x_cpu = tensor.to("cpu")

        def torch_fwd(tm, dev_tensor):
            def fn():
                with T.no_grad():
                    fl, _, _ = tm.model.flownet(dev_tensor, 0.5, [16, 8, 4, 2, 1])
                    return fl[-1]
            return fn

        def ort_fwd(sess):
            def fn():
                return sess.run(None, {"x": x_np})[0]
            return fn

        cases = [
            ("pytorch", "cuda", torch_fwd(tm_cuda, x_cuda), sync_cuda, args.runs_gpu),
            ("onnxruntime", "cuda", ort_fwd(ort_sess["cuda"]), sync_cuda, args.runs_gpu),
            ("pytorch", "cpu", torch_fwd(tm_cpu, x_cpu), None, args.runs_cpu),
            ("onnxruntime", "cpu", ort_fwd(ort_sess["cpu"]), None, args.runs_cpu),
        ]
        for impl, prov, fn, sync, runs in cases:
            key = f"{impl}|{prov}|{w}x{h}|padded_{pw}x{ph}"
            r = timeit(fn, runs, args.warmup, sync)
            r["padded_shape"] = [1, 6, ph, pw]
            results[key] = r
            print(f"{key}: mean={r['mean_ms']:.3f}ms median={r['median_ms']:.3f}ms "
                  f"min={r['min_ms']:.3f}ms max={r['max_ms']:.3f}ms runs={runs}")

    if args.json_out:
        (HERE / args.json_out).write_text(json.dumps(results, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
