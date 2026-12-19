# -*- coding: utf-8 -*-
"""In-browser performance benchmark for the frontend WebGPU flow pipeline.

Measures ~30 output frames at 480x270 and 1280x720 on the real editor page (dev server :5199).
Reports per-phase timings: model load, decode, IFNet inference, GPU warp/compose, encode.
"""
from __future__ import annotations
import json, time
from pathlib import Path
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
URL = "http://127.0.0.1:5199/v3"
VIDEO = ROOT / "s3" / "cover.mp4"


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=CHROME, headless=False,
            args=["--enable-unsafe-webgpu", "--ignore-gpu-blocklist",
                  "--disable-background-timer-throttling",
                  "--disable-renderer-backgrounding",
                  "--disable-backgrounding-occluded-windows",
                  "--window-position=0,0"])
        page = browser.new_page(viewport={"width": 900, "height": 700})
        page.route("**/__verify/cover.mp4",
                   lambda route: route.fulfill(status=200, content_type="video/mp4",
                                               body=VIDEO.read_bytes()))
        page.goto(URL, wait_until="networkidle")
        res = page.evaluate("""async () => {
          const mod = await import('/src/v3/flow/engine.ts');
          const health = await mod.checkFlowHealth();
          const buf = await fetch('/__verify/cover.mp4').then(r => r.arrayBuffer());
          const file = new File([buf], 'cover.mp4', {type: 'video/mp4'});
          const out = {health, runs: []};
          async function run(label, w, h, inFrame, outFrame, window) {
            let timing = null;
            const t0 = performance.now();
            const blob = await mod.runFlowDatamoshLocal({
              file, inFrame, outFrame, width: w, height: h, fps: 30,
              warpScale: 0.65, anchor: 1, window,
            }, { onTiming: t => { timing = t; } });
            const wall = performance.now() - t0;
            return {label, w, h, inFrame, outFrame, window,
                    frames: outFrame - inFrame, flows: outFrame - inFrame + window - 1,
                    blobBytes: blob.size, wallMs: wall, timing};
          }
          // cold warmup + model load (3 frames)
          out.runs.push(await run('warmup-480', 480, 270, 10, 13, 2));
          out.runs.push(await run('bench-480-a', 480, 270, 10, 40, 2));
          out.runs.push(await run('bench-480-b', 480, 270, 10, 40, 2));
          out.runs.push(await run('warmup-720', 1280, 720, 10, 13, 2));
          out.runs.push(await run('bench-720-a', 1280, 720, 10, 40, 2));
          out.runs.push(await run('bench-720-b', 1280, 720, 10, 40, 2));
          out.health2 = mod.getFlowHealth();
          return out;
        }""")
        browser.close()

    rows = []
    for r in res["runs"]:
        t = r["timing"]
        row = dict(r)
        if t:
            fl = max(1, r["flows"])
            fr = max(1, r["frames"])
            row["summary"] = {
                "modelMs": round(t["modelMs"], 1),
                "decodeMs": round(t["decodeMs"], 1),
                "inferMs": round(t["inferMs"], 1),
                "inferPerFlowMs": round(t["inferMs"] / fl, 2),
                "composeMs": round(t["composeMs"], 1),
                "composePerFrameMs": round(t["composeMs"] / fr, 2),
                "encodeMs": round(t["encodeMs"], 1),
                "encodePerFrameMs": round(t["encodeMs"] / fr, 2),
                "totalMs": round(t["totalMs"], 1),
                "wallMs": round(r["wallMs"], 1),
            }
        rows.append(row)
        print(json.dumps({k: v for k, v in row.items() if k != "timing"}, ensure_ascii=False), flush=True)
    report = {
        "health": res["health"],
        "healthAfter": res["health2"],
        "runs": rows,
    }
    (HERE / "perf_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
