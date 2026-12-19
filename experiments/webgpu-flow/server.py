"""Local static HTTP server with COOP/COEP headers for the WebGPU experiment.

Routes:
  /                    -> experiments/webgpu-flow/index.html
  /ort/*               -> node_modules/onnxruntime-web/dist/*
  /model/ifnet_dynamic.onnx -> experiments/onnx-flow/ifnet_dynamic.onnx (read-only reuse)
  /testdata/*          -> experiments/webgpu-flow/testdata/*
  /*                   -> experiments/webgpu-flow/*
"""
from __future__ import annotations

import argparse
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(HERE), **kw)

    def translate_path(self, path: str) -> str:
        clean = path.split("?", 1)[0].split("#", 1)[0]
        if clean.startswith("/ort/"):
            return str(HERE / "node_modules" / "onnxruntime-web" / "dist" / clean[len("/ort/"):])
        if clean == "/model/ifnet_dynamic.onnx":
            return str(HERE.parent / "onnx-flow" / "ifnet_dynamic.onnx")
        if clean.startswith("/testdata/"):
            return str(HERE / "testdata" / clean[len("/testdata/"):])
        if clean == "/":
            return str(HERE / "index.html")
        return str(HERE / clean.lstrip("/"))

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def guess_type(self, path):
        p = str(path).lower()
        if p.endswith(".mjs") or p.endswith(".js"):
            return "text/javascript"
        if p.endswith(".wasm"):
            return "application/wasm"
        if p.endswith(".onnx") or p.endswith(".f32") or p.endswith(".u8"):
            return "application/octet-stream"
        return super().guess_type(path)

    def do_POST(self):
        u = urlparse(self.path)
        if u.path != "/_save":
            self.send_error(404)
            return
        name = parse_qs(u.query).get("name", [""])[0]
        if not name or "/" in name or "\\" in name or ".." in name:
            self.send_error(400)
            return
        length = int(self.headers.get("Content-Length", "0"))
        data = self.rfile.read(length)
        out_dir = HERE / "testdata"
        out_dir.mkdir(exist_ok=True)
        (out_dir / name).write_bytes(data)
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, fmt, *args):
        # keep console quiet except errors
        code = args[1] if len(args) > 1 else ""
        if str(code).startswith("4") or str(code).startswith("5"):
            super().log_message(fmt, *args)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"serving http://localhost:{args.port}/  (COOP/COEP enabled)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
