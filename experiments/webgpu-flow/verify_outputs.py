"""Independently verify flows exported by the browser against Python references.

Reads testdata/ref_*.f32 (Python ORT CPU reference) and
testdata/webgpu_out_*.f32 (written by app.js?export=1 via POST /_save),
computes max/mean abs diff in pixels, and cross-checks browser_results.json.
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
TD = HERE / "testdata"


def main():
    manifest = json.loads((TD / "manifest.json").read_text(encoding="utf-8"))
    browser = json.loads((HERE / "browser_results.json").read_text(encoding="utf-8"))
    out = {}
    for tc in manifest["cases"]:
        ref = np.fromfile(TD / tc["ref"], dtype=np.float32)
        wg_path = TD / f"webgpu_out_{tc['id']}.f32"
        if not wg_path.exists():
            out[tc["id"]] = {"error": "missing webgpu_out file"}
            continue
        wg = np.fromfile(wg_path, dtype=np.float32)
        diff = np.abs(wg - ref)
        b = browser["state"]["cases"][tc["id"]]
        out[tc["id"]] = {
            "max_abs_diff_px": float(diff.max()),
            "mean_abs_diff_px": float(diff.mean()),
            "browser_max_abs_diff_px": b["max_abs_diff_px"],
            "browser_mean_abs_diff_px": b["mean_abs_diff_px"],
            "match": abs(float(diff.max()) - b["max_abs_diff_px"]) < 1e-6,
        }
        print(tc["id"], json.dumps(out[tc["id"]]))
    (HERE / "verification.json").write_text(json.dumps(out, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
