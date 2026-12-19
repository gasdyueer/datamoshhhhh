"""Export the flow-producing part of Practical-RIFE IFNet to ONNX.

Mirrors what flow_dmosh/flow_datamosh.py FlowModel.flow_between does:
  input  : cat(a, b, 1) -> [1, 6, H, W] padded to a multiple of 64
  forward: flownet(cat, 0.5, [16, 8, 4, 2, 1])
  output : flow_list[-1] -> [1, 4, H, W]  (flow01, flow10)
  full   : flow[:, :2] - flow[:, 2:4]      (done on numpy side)

Usage:
  python export_onnx.py --mode static  --height 320 --width 512 --out ifnet_static.onnx
  python export_onnx.py --mode dynamic --out ifnet_dynamic.onnx
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

import torch
import torch.nn as nn

DEFAULT_RIFE = r"E:\path\to\Practical-RIFE"


def find_rife_root(explicit: str | None = None) -> Path:
    cands = []
    if explicit:
        cands.append(Path(explicit))
    if os.environ.get("SUPERMOSH_RIFE_DIR"):
        cands.append(Path(os.environ["SUPERMOSH_RIFE_DIR"]))
    cands.append(Path(DEFAULT_RIFE))
    for c in cands:
        if (c / "train_log" / "flownet.pkl").is_file():
            return c
    raise FileNotFoundError("flownet.pkl not found; set SUPERMOSH_RIFE_DIR")


class IFNetFlowOnly(nn.Module):
    """Thin wrapper returning exactly flow_list[-1] from IFNet.forward."""

    def __init__(self, flownet: nn.Module):
        super().__init__()
        self.flownet = flownet

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        flow_list, _, _ = self.flownet(x, 0.5, [16, 8, 4, 2, 1])
        return flow_list[-1]


def load_flownet(device: torch.device, rife_root: str | None = None) -> IFNetFlowOnly:
    root = find_rife_root(rife_root)
    sys.path.insert(0, str(root))
    from train_log.IFNet_HDv3 import IFNet  # noqa: E402

    orig_load = torch.load

    def patched_load(*a, **k):
        k.setdefault("weights_only", False)
        k.setdefault("map_location", device)
        return orig_load(*a, **k)

    torch.load = patched_load
    try:
        net = IFNet()
        state = torch.load(str(root / "train_log" / "flownet.pkl"))
        # copied from train_log/RIFE_HDv3.py Model.load_model(rank=-1): convert() strips module.
        state = {k.replace("module.", ""): v for k, v in state.items() if "module." in k}
        net.load_state_dict(state, False)
    finally:
        torch.load = orig_load

    net.eval().to(device)
    return IFNetFlowOnly(net).eval()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["static", "dynamic"], default="dynamic")
    ap.add_argument("--height", type=int, default=320)
    ap.add_argument("--width", type=int, default=512)
    ap.add_argument("--opset", type=int, default=16)
    ap.add_argument("--out", required=True)
    ap.add_argument("--rife-root", default=None,
                    help="Practical-RIFE dir (default: $SUPERMOSH_RIFE_DIR or built-in path)")
    ap.add_argument("--dynamo", action="store_true",
                    help="use torch.export-based dynamo exporter instead of legacy")
    args = ap.parse_args()

    device = torch.device("cpu")
    model = load_flownet(device, args.rife_root)
    x = torch.rand(1, 6, args.height, args.width, device=device)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)

    kwargs = dict(
        input_names=["x"],
        output_names=["flow"],
        opset_version=args.opset,
        do_constant_folding=True,
        dynamo=args.dynamo,
    )
    if args.mode == "dynamic":
        kwargs["dynamic_axes"] = {
            "x": {2: "H", 3: "W"},
            "flow": {2: "H", 3: "W"},
        }

    with torch.no_grad():
        torch.onnx.export(model, (x,), str(out), **kwargs)

    print(f"exported {out} ({out.stat().st_size / 1e6:.2f} MB) mode={args.mode} opset={args.opset}")


if __name__ == "__main__":
    main()
