"""Compare ONNX Runtime IFNet flow against PyTorch FlowModel on real/random frames.

Reports max / mean absolute difference in pixels for the final full-frame flow
(flow01 - flow10), for CUDAExecutionProvider and CPUExecutionProvider.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import torch

from common import (
    HERE,
    flow_full_from_4ch,
    load_frames,
    load_torch_flow_model,
    make_input_tensor,
    make_ort_session,
)

def run_case(model_path: str, provider: str, f0, f1, torch_model):
    T = torch_model.torch
    dev = torch_model.device
    tensor, h, w = make_input_tensor(f0, f1)

    with T.no_grad():
        inp = tensor.to(dev)
        fl, _, _ = torch_model.model.flownet(inp, 0.5, [16, 8, 4, 2, 1])
        ref4 = fl[-1][0, :, :h, :w].float().cpu().numpy()
    ref = flow_full_from_4ch(ref4)

    sess = make_ort_session(model_path, provider)
    inp_np = tensor.numpy()
    out = sess.run(None, {"x": inp_np})[0]
    onnx4 = out[0, :, :h, :w]
    got = flow_full_from_4ch(onnx4)

    diff = np.abs(got - ref)
    return {
        "max_abs_diff_px": float(diff.max()),
        "mean_abs_diff_px": float(diff.mean()),
        "ref_abs_max_px": float(np.abs(ref).max()),
        "ref_abs_mean_px": float(np.abs(ref).mean()),
        "shape": [int(h), int(w)],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", nargs="+", default=["ifnet_dynamic.onnx"])
    ap.add_argument("--video", default=str(HERE.parent.parent / "s3" / "cover.mp4"))
    ap.add_argument("--frame-index", type=int, default=10)
    ap.add_argument("--sizes", default="480x270,1280x720")
    ap.add_argument("--torch-device", default="cuda")
    ap.add_argument("--providers", nargs="+", default=["cuda", "cpu"])
    ap.add_argument("--frames", choices=["real", "random", "both"], default="both")
    ap.add_argument("--json-out", default="")
    args = ap.parse_args()

    sizes = [tuple(int(v) for v in s.lower().split("x")) for s in args.sizes.split(",")]
    torch_model = load_torch_flow_model(args.torch_device)
    results = {}
    for model in args.models:
        model_path = str((HERE / model).resolve()) if not Path(model).is_absolute() else model
        for (w, h) in sizes:
            kinds = []
            if args.frames in ("real", "both"):
                kinds.append(("real", *load_frames(args.video, w, h, args.frame_index)))
            if args.frames in ("random", "both"):
                rng = np.random.default_rng(1234)
                kinds.append(("random", rng.random((h, w, 3), dtype=np.float32),
                              rng.random((h, w, 3), dtype=np.float32)))
            for kind, f0, f1 in kinds:
                for provider in args.providers:
                    key = f"{Path(model).name}|{w}x{h}|{kind}|{provider}|torch-{args.torch_device}"
                    try:
                        r = run_case(model_path, provider, f0, f1, torch_model)
                    except Exception as e:  # noqa: BLE001
                        r = {"error": f"{type(e).__name__}: {e}"}
                    results[key] = r
                    print(key, json.dumps(r, ensure_ascii=False))
    if args.json_out:
        (HERE / args.json_out).write_text(json.dumps(results, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
