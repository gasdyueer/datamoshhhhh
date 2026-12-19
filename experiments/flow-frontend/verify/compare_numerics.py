# -*- coding: utf-8 -*-
"""Compare frontend WebGPU flow pipeline with Python flow_dmosh on the same clip.

Usage (dev server must be running on 5199):
  D:/Python/python.exe experiments/flow-frontend/verify/compare_numerics.py
"""
from __future__ import annotations
import base64, json, math, os, sys, time
from pathlib import Path
import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(ROOT / "flow_dmosh"))
os.environ.setdefault("SUPERMOSH_RIFE_DIR", r"E:\path\to\Practical-RIFE")

import flow_datamosh as fd  # noqa: E402

CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
URL = "http://127.0.0.1:5199/v3"
VIDEO = ROOT / "s3" / "cover.mp4"


class RawWriter:
    def __init__(self):
        self.frames = []
    def write(self, frame):
        self.frames.append(np.clip(frame * 255.0 + 0.5, 0, 255).astype(np.uint8))


def grab_frame(path, t, width, height):
    import subprocess
    ff = fd.find_ffmpeg()
    p = subprocess.run(
        [ff, "-v", "error", "-ss", f"{t:.4f}", "-i", path, "-frames:v", "1",
         "-vf", f"scale={width}:{height}:flags=bicubic", "-f", "rawvideo",
         "-pix_fmt", "rgb24", "-"],
        capture_output=True, check=True,
    )
    return np.frombuffer(p.stdout, dtype=np.uint8).reshape(height, width, 3).astype(np.float32) / 255.0


_MODEL = None


def get_model():
    global _MODEL
    if _MODEL is None:
        _MODEL = fd.FlowModel()
    return _MODEL


def py_compose_on_frames(in_frames, out_frame, in_frame, window, warp_scale, anchor):
    total = max(1, out_frame - in_frame)
    writer = RawWriter()
    fd.datamosh_compose(in_frames[0], in_frames, get_model(), window=window,
                        warp_scale=warp_scale, edge_mode="border",
                        anchor=anchor, fill=1.0, out_writer=writer, total=total)
    return writer.frames


def run_python(w, h, in_frame, out_frame, window, warp_scale, anchor):
    model = get_model()
    total = max(1, out_frame - in_frame)
    frames = list(fd.read_frames(str(VIDEO), w, h, skip=in_frame, count=total + window))
    content = grab_frame(str(VIDEO), in_frame / 30.0, w, h)
    writer = RawWriter()
    fd.datamosh_compose(content, frames, model, window=window,
                        warp_scale=warp_scale, edge_mode="border",
                        anchor=anchor, fill=1.0, out_writer=writer)
    return writer.frames


def run_frontend(w, h, in_frame, out_frame, window, warp_scale, anchor, capture_inputs=False):
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=CHROME, headless=False,
            args=["--enable-unsafe-webgpu", "--ignore-gpu-blocklist",
                  "--disable-background-timer-throttling",
                  "--disable-renderer-backgrounding",
                  "--disable-backgrounding-occluded-windows",
                  "--window-position=0,0"])
        page = browser.new_page(viewport={"width": 900, "height": 700})
        logs = []
        page.on("console", lambda m: logs.append(f"[{m.type}] {m.text}"))
        page.on("pageerror", lambda e: logs.append(f"[pageerror] {e}"))
        page.route("**/__verify/cover.mp4",
                   lambda route: route.fulfill(status=200, content_type="video/mp4",
                                               body=VIDEO.read_bytes()))
        page.goto(URL, wait_until="networkidle")
        res = page.evaluate("""async (p) => {
          const t0 = performance.now();
          const mod = await import('/src/v3/flow/engine.ts');
          const health = await mod.checkFlowHealth();
          const buf = await fetch('/__verify/cover.mp4').then(r => r.arrayBuffer());
          const file = new File([buf], 'cover.mp4', {type: 'video/mp4'});
          const frames = [];
          const prog = [];
          let inputs = [];
          let blob = null;
          try {
            blob = await mod.runFlowDatamoshLocal({
              file, inFrame: p.inFrame, outFrame: p.outFrame, width: p.w, height: p.h,
              fps: 30, warpScale: p.warpScale, anchor: p.anchor, window: p.window,
            }, {
              onProgress: q => { if (prog.length < 80) prog.push([q.stage, q.label, +q.fraction.toFixed(3)]); },
              onRawFrame: (i, rgba, w, h) => {
                const bytes = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
                let bin = '';
                const chunk = 0x8000;
                for (let o = 0; o < bytes.length; o += chunk) {
                  bin += String.fromCharCode.apply(null, bytes.subarray(o, o + chunk));
                }
                frames.push({i, w, h, b64: btoa(bin)});
              },
            });
          } catch (e) {
            return {error: String(e), stack: e?.stack, health, prog, elapsed: performance.now() - t0, logs: []};
          }
          if (p.captureInputs) {
            const {ALL_FORMATS, BlobSource, Input, VideoSampleSink} = await import('/node_modules/.vite/deps/mediabunny.js');
            const inp = new Input({formats: ALL_FORMATS, source: new BlobSource(file)});
            const tr = await inp.getPrimaryVideoTrack();
            const sink = new VideoSampleSink(tr);
            const canvas = new OffscreenCanvas(p.w, p.h);
            const ctx = canvas.getContext('2d', {willReadFrequently: true});
            ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
            let idx = 0;
            const end = p.inFrame + (p.outFrame - p.inFrame) + p.window;
            for await (const s of sink.samples()) {
              if (idx >= p.inFrame && idx < end) {
                ctx.clearRect(0, 0, p.w, p.h);
                s.draw(ctx, 0, 0, p.w, p.h);
                const d = ctx.getImageData(0, 0, p.w, p.h).data;
                const bb = new Uint8Array(d.buffer, d.byteOffset, d.length);
                let bin = '';
                const ch = 0x8000;
                for (let o = 0; o < bb.length; o += ch) bin += String.fromCharCode.apply(null, bb.subarray(o, o + ch));
                inputs.push(btoa(bin));
              }
              s.close();
              idx++;
              if (idx >= end) break;
            }
          }
          const blobBytes = new Uint8Array(await blob.arrayBuffer());
          let bin = '';
          const chunk = 0x8000;
          for (let o = 0; o < blobBytes.length; o += chunk) {
            bin += String.fromCharCode.apply(null, blobBytes.subarray(o, o + chunk));
          }
          return {
            health, health2: mod.getFlowHealth(), frames, inputs, prog,
            size: blob.size, mp4b64: btoa(bin), elapsed: performance.now() - t0,
          };
        }""", {"w": w, "h": h, "inFrame": in_frame, "outFrame": out_frame,
               "window": window, "warpScale": warp_scale, "anchor": anchor,
               "captureInputs": capture_inputs})
        browser.close()
        if "error" in res:
            print("FRONTEND ERROR:", res["error"], res.get("stack"))
            for l in logs[-30:]:
                print(l)
            raise SystemExit(1)
        frames = []
        for f in res["frames"]:
            raw = np.frombuffer(base64.b64decode(f["b64"]), dtype=np.uint8)
            arr = raw.reshape(f["h"], f["w"], 4)[:, :, :3].copy()
            frames.append(arr)
        mp4 = base64.b64decode(res["mp4b64"]) if res.get("mp4b64") else None
        in_frames = []
        for b64 in res.get("inputs", []):
            raw = np.frombuffer(base64.b64decode(b64), dtype=np.uint8)
            in_frames.append(raw.reshape(h, w, 4)[:, :, :3].copy())
        return frames, mp4, res, logs, in_frames


def stats(a, b):
    a = a.astype(np.float32); b = b.astype(np.float32)
    d = np.abs(a - b)
    mse = float(np.mean((a - b) ** 2))
    psnr = float("inf") if mse == 0 else 10 * math.log10(255.0 * 255.0 / mse)
    return {"max": float(d.max()), "mean": float(d.mean()), "psnr": psnr}


def main():
    cases = [
        {"w": 480, "h": 270, "in_frame": 10, "out_frame": 15, "window": 2, "warp_scale": 0.65, "anchor": 1.0},
        {"w": 1280, "h": 720, "in_frame": 10, "out_frame": 13, "window": 2, "warp_scale": 0.65, "anchor": 1.0},
    ]
    report = {"cases": []}
    for c in cases:
        t0 = time.time()
        py_frames = run_python(c["w"], c["h"], c["in_frame"], c["out_frame"], c["window"], c["warp_scale"], c["anchor"])
        t_py = time.time() - t0
        capture_inputs = c is cases[0]
        fe_frames, fe_mp4, fe_res, logs, fe_inputs = run_frontend(c["w"], c["h"], c["in_frame"], c["out_frame"], c["window"], c["warp_scale"], c["anchor"], capture_inputs)
        per = []
        for i in range(min(len(py_frames), len(fe_frames))):
            s = stats(py_frames[i], fe_frames[i])
            per.append(s)
        case_rep = {
            "params": c,
            "python_frames": len(py_frames),
            "frontend_frames": len(fe_frames),
            "frontend_health": fe_res.get("health"),
            "frontend_elapsed_ms": round(fe_res.get("elapsed", 0), 1),
            "frontend_mp4_bytes": fe_res.get("size"),
            "python_seconds": round(t_py, 2),
            "per_frame": per,
            "max": max((x["max"] for x in per), default=None),
            "mean": float(np.mean([x["mean"] for x in per])) if per else None,
            "min_psnr": min((x["psnr"] for x in per), default=None),
        }
        # Isolate algorithm consistency: run Python compose on the exact frames decoded by the browser.
        if fe_inputs:
            fe_float = [f.astype(np.float32) / 255.0 for f in fe_inputs]
            iso_py = py_compose_on_frames(fe_float, c["out_frame"], c["in_frame"], c["window"], c["warp_scale"], c["anchor"])
            iso = [stats(iso_py[i], fe_frames[i]) for i in range(min(len(iso_py), len(fe_frames)))]
            case_rep["python_on_browser_frames"] = {
                "per_frame": iso,
                "max": max((x["max"] for x in iso), default=None),
                "mean": float(np.mean([x["mean"] for x in iso])) if iso else None,
                "min_psnr": min((x["psnr"] for x in iso), default=None),
            }
            case_rep["notes"] = ("per_frame compares Python flow_dmosh (ffmpeg-decoded frames) vs frontend "
                                 "(browser WebCodecs-decoded/scaled frames); python_on_browser_frames isolates "
                                 "inference+warp+compose using identical input frames.")
        # decode frontend mp4 and compare frame-by-frame against raw outputs / python output
        if fe_mp4 is not None:
            outmp4 = HERE / f"frontend_{c['w']}x{c['h']}.mp4"
            outmp4.write_bytes(fe_mp4)
            case_rep["frontend_mp4"] = str(outmp4.relative_to(ROOT))
            import cv2
            cap = cv2.VideoCapture(str(outmp4))
            dec = []
            while True:
                ok, f = cap.read()
                if not ok:
                    break
                dec.append(cv2.cvtColor(f, cv2.COLOR_BGR2RGB))
            cap.release()
            if dec:
                enc = [stats(dec[i], fe_frames[i]) for i in range(min(len(dec), len(fe_frames)))]
                case_rep["frontend_mp4_vs_raw"] = {
                    "decoded_frames": len(dec),
                    "per_frame": enc,
                    "min_psnr": min((x["psnr"] for x in enc), default=None),
                    "mean": float(np.mean([x["mean"] for x in enc])),
                }
        # save diff image for first frame
        if py_frames and fe_frames:
            diff = np.abs(py_frames[0].astype(np.int16) - fe_frames[0].astype(np.int16)).astype(np.uint8)
            import cv2
            cv2.imwrite(str(HERE / f"diff_{c['w']}x{c['h']}_f0.png"), diff * 3)
            cv2.imwrite(str(HERE / f"python_{c['w']}x{c['h']}_f0.png"), py_frames[0][:, :, ::-1])
            cv2.imwrite(str(HERE / f"frontend_{c['w']}x{c['h']}_f0.png"), fe_frames[0][:, :, ::-1])
        report["cases"].append(case_rep)
        print(json.dumps(case_rep, ensure_ascii=False, indent=2), flush=True)
    (HERE / "numerics_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
