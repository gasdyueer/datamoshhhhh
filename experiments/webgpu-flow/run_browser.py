"""Drive the WebGPU experiment page in the locally installed Chrome via Playwright.

Launches server.py, opens http://localhost:<port>/?export=1 in headed Chrome,
waits for window.__state.done, and writes browser_results.json.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
CHROME = r"C:\Program Files\Google\Chrome\Application\chrome.exe"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--out", default="browser_results.json")
    ap.add_argument("--headless", action="store_true")
    ap.add_argument("--query", default="export=1", help="query string appended after ?")
    args = ap.parse_args()

    server = subprocess.Popen(
        [sys.executable, str(HERE / "server.py"), "--port", str(args.port)],
        cwd=str(HERE), stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    time.sleep(0.8)
    try:
        with sync_playwright() as p:
            launch_kwargs = dict(
                executable_path=CHROME,
                headless=args.headless,
                args=[
                    "--enable-unsafe-webgpu",
                    "--ignore-gpu-blocklist",
                    "--disable-background-timer-throttling",
                    "--disable-renderer-backgrounding",
                    "--disable-backgrounding-occluded-windows",
                    "--force-device-scale-factor=1",
                ],
            )
            if not args.headless:
                launch_kwargs["args"].append("--window-position=0,0")
            browser = p.chromium.launch(**launch_kwargs)
            page = browser.new_page(viewport={"width": 900, "height": 700})
            console_lines = []
            page.on("console", lambda m: console_lines.append(f"[{m.type}] {m.text}"))
            page.on("pageerror", lambda e: console_lines.append(f"[pageerror] {e}"))
            url = f"http://localhost:{args.port}/?{args.query}"
            print("open", url)
            page.goto(url, wait_until="domcontentloaded")
            t0 = time.time()
            last_status = None
            while True:
                try:
                    st = page.evaluate("document.getElementById('status')?.textContent || ''")
                except Exception:
                    st = ""
                if st != last_status:
                    print(f"[{time.time()-t0:6.1f}s] {st}", flush=True)
                    last_status = st
                done = page.evaluate("!!(window.__state && window.__state.done)")
                if done:
                    break
                if time.time() - t0 > 600:
                    print("TIMEOUT")
                    break
                time.sleep(0.5)
            state = page.evaluate("window.__state || null")
            # collect GPU info directly from page even if earlier steps failed
            extra = page.evaluate("""async () => {
                try {
                    if (!navigator.gpu) return {gpu: false};
                    const a = await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
                    if (!a) return {gpu: true, adapter: null};
                    return {gpu: true, adapterInfo: a.info || null, features: [...a.features]};
                } catch (e) { return {error: String(e)}; }
            }""")
            browser.close()
        result = {
            "ok": bool(state and not state.get("error")),
            "state": state,
            "extra_gpu_probe": extra,
            "playwright_console_tail": console_lines[-200:],
        }
        (HERE / args.out).write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
        print("wrote", HERE / args.out)
        if state:
            print("error:", state.get("error"))
            print("browser:", json.dumps(state.get("browser"), ensure_ascii=False))
            print("webgpu:", json.dumps(state.get("webgpu"), ensure_ascii=False))
            print("session strict:", {k: v for k, v in state.get("session", {}).get("strictWebgpuOnly", {}).items() if k != "logs"})
            print("session webgpu+wasm:", {k: v for k, v in state.get("session", {}).get("webgpuPlusWasm", {}).items() if k != "logs"})
            for k, v in state.get("cases", {}).items():
                print("case", k, json.dumps({kk: vv for kk, vv in v.items() if kk != "logs"}))
            print("profile entries", state.get("profile", {}).get("entries"),
                  "unique kernels", len(state.get("profile", {}).get("uniqueKernels", {})))
            for k, v in state.get("benchmark", {}).items():
                if isinstance(v, dict):
                    print("bench", k, json.dumps({kk: vv for kk, vv in v.items() if kk != "times_ms"}))
                else:
                    print("bench", k, v)
    finally:
        server.terminate()
        try:
            server.wait(timeout=3)
        except Exception:
            server.kill()


if __name__ == "__main__":
    main()
