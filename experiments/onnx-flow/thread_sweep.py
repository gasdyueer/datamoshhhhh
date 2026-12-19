"""Sweep ONNX Runtime CPU intra_op_num_threads to find the non-oversubscribed sweet spot.

On the test machine (20 logical CPUs) ORT's default (all cores) was ~2.8x slower
than 5 threads for 480p. Run this on any new machine before trusting CPU timings.
"""
from __future__ import annotations

import time

import numpy as np
import onnxruntime as ort

from common import HERE, load_frames, make_input_tensor, setup_ort_dlls

SIZES = [(480, 270), (1280, 720)]
THREADS = [1, 2, 3, 4, 5, 6, 8, 10, 14, 20]


def main():
    setup_ort_dlls()
    inputs = {}
    for (w, h) in SIZES:
        f0, f1 = load_frames(str(HERE.parent.parent / "s3" / "cover.mp4"), w, h, 10)
        t, _, _ = make_input_tensor(f0, f1)
        inputs[f"{w}x{h}"] = t.numpy()

    model = str(HERE / "ifnet_dynamic.onnx")
    print("threads | 480x270 ms | 1280x720 ms")
    for th in THREADS:
        so = ort.SessionOptions()
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        so.intra_op_num_threads = th
        sess = ort.InferenceSession(model, sess_options=so, providers=["CPUExecutionProvider"])
        row = []
        for name in ["480x270", "1280x720"]:
            x = inputs[name]
            for _ in range(3):
                sess.run(None, {"x": x})
            times = []
            for _ in range(5):
                t0 = time.perf_counter()
                sess.run(None, {"x": x})
                times.append((time.perf_counter() - t0) * 1000)
            row.append(sum(times) / len(times))
        print(f"{th:7d} | {row[0]:10.1f} | {row[1]:12.1f}")


if __name__ == "__main__":
    main()
