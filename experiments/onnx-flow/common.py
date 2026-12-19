"""Shared helpers for the IFNet ONNX experiment."""
from __future__ import annotations

import os
from pathlib import Path

import numpy as np
import torch

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent


def setup_ort_dlls() -> None:
    """ORT's CUDA EP needs cuDNN 9 DLLs; reuse the ones bundled with torch."""
    torch_lib = Path(torch.__file__).resolve().parent / "lib"
    if str(torch_lib) not in os.environ.get("PATH", ""):
        os.environ["PATH"] = str(torch_lib) + os.pathsep + os.environ.get("PATH", "")
    try:
        os.add_dll_directory(str(torch_lib))
    except AttributeError:
        pass


def pad_to_multiple(img: np.ndarray, mult: int = 64):
    h, w = img.shape[:2]
    ph = ((h - 1) // mult + 1) * mult
    pw = ((w - 1) // mult + 1) * mult
    padded = np.zeros((ph, pw) + img.shape[2:], dtype=np.float32)
    padded[:h, :w] = img
    return padded, h, w


def make_input_tensor(f0: np.ndarray, f1: np.ndarray) -> torch.Tensor:
    """f0/f1 HxWx3 float32 0..1 -> padded 1x6xHxW tensor, same as FlowModel."""
    p0, h, w = pad_to_multiple(f0)
    p1, _, _ = pad_to_multiple(f1)
    t0 = torch.from_numpy(p0.transpose(2, 0, 1).copy()).float().unsqueeze(0)
    t1 = torch.from_numpy(p1.transpose(2, 0, 1).copy()).float().unsqueeze(0)
    return torch.cat((t0, t1), 1), h, w


def load_frames(video: str, width: int, height: int, idx0: int = 0):
    """Read two real consecutive frames from a video with OpenCV, 0..1 RGB."""
    import cv2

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


def flow_full_from_4ch(flow4: np.ndarray) -> np.ndarray:
    """[4, H, W] -> [H, W, 2] full-frame flow = flow01 - flow10."""
    return np.ascontiguousarray((flow4[:2] - flow4[2:4]).transpose(1, 2, 0), dtype=np.float32)


def make_ort_session(model_path: str, provider: str, cuda_device_id: int = 0,
                     cpu_threads: int | None = None):
    setup_ort_dlls()
    import onnxruntime as ort

    so = ort.SessionOptions()
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    if cpu_threads:
        so.intra_op_num_threads = cpu_threads
    providers = {
        "cuda": [("CUDAExecutionProvider", {"device_id": cuda_device_id}), "CPUExecutionProvider"],
        "cpu": ["CPUExecutionProvider"],
    }[provider]
    return ort.InferenceSession(str(model_path), sess_options=so, providers=providers)


def load_torch_flow_model(device: str = "cuda"):
    """Load the real flow_dmosh FlowModel and put it on the requested device."""
    import sys

    sys.path.insert(0, str(REPO / "flow_dmosh"))
    from flow_datamosh import FlowModel  # noqa: E402

    os.environ.setdefault("SUPERMOSH_RIFE_DIR", r"E:\path\to\Practical-RIFE")
    model = FlowModel(fp16=False)
    if device != model.device.type:
        model.device = torch.device(device)
        model.model.flownet.to(model.device)
    return model
