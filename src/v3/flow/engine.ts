/**
 * Browser-local flow datamosh pipeline (WebGPU):
 *   ONNX Runtime Web (WebGPU EP) IFNet inference + WebGPU warp/compose + MediaBunny encode.
 *
 * This replaces the old `/flow-api` Python backend. Model/session are loaded lazily on the
 * first render so the initial page load stays light.
 */

import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  CanvasSource,
  Input,
  Mp4OutputFormat,
  Output,
  QUALITY_VERY_HIGH,
  VideoSampleSink,
} from "mediabunny";

import { GpuComposer } from "./gpu";

export type FlowHealth = {
  ok: boolean;
  gpu: boolean;
  device?: string;
  error?: string;
  detail?: string;
  modelState: "idle" | "loading" | "ready" | "error";
  modelProgress: number;
  modelError?: string;
  checked: boolean;
};

export class FlowRequestError extends Error {
  detail: string;
  constructor(message: string, detail = "") {
    super(message);
    this.name = "FlowRequestError";
    this.detail = detail;
  }
}

export const isAbortError = (e: unknown) =>
  (e instanceof DOMException && e.name === "AbortError") ||
  (e instanceof Error && e.name === "AbortError");

export type FlowStage = "model" | "decode" | "infer" | "compose" | "encode";

export type FlowProgress = {
  stage: FlowStage;
  label: string;
  /** 0..1 progress for the current clip */
  fraction: number;
};

export type FlowDatamoshRequest = {
  file: File;
  inFrame: number;
  outFrame: number;
  /** 倒放：按 outFrame-1 → inFrame 的逆序帧序列执行同一套光流算法 */
  reverse?: boolean;
  width: number;
  height: number;
  fps?: number;
  warpScale: number;
  anchor: number;
  window: number;
  /** compose defaults (match server.py): border / fill 1 / keep_content 1 */
  fill?: number;
  keepContent?: number;
  edgeMode?: "border" | "zeros";
};

export type FlowTiming = {
  modelMs: number;
  decodeMs: number;
  inferMs: number;
  composeMs: number;
  encodeMs: number;
  totalMs: number;
  frames: number;
};

export type FlowDatamoshOptions = {
  signal?: AbortSignal;
  onProgress?: (p: FlowProgress) => void;
  /** Testing / verification hook: receives each composed RGBA8 frame (packed u32). */
  onRawFrame?: (
    index: number,
    rgba: Uint32Array,
    width: number,
    height: number,
  ) => void | Promise<void>;
  /** Optional timing breakdown callback (used by the perf verification script). */
  onTiming?: (timing: FlowTiming) => void;
};

// ---------------------------------------------------------------------------
// paths / globals
// ---------------------------------------------------------------------------

const BASE = (() => {
  const b = (import.meta.env.BASE_URL as string | undefined) || "/";
  return b.endsWith("/") ? b : `${b}/`;
})();
const MODEL_URL = `${BASE}models/ifnet_dynamic.onnx`;
const ORT_WASM_DIR = `${BASE}ort/`;
const MODEL_CACHE_NAME = "datamosh-flow-model-v1";
const MODEL_APPROX_BYTES = 22_786_227;

const abortErr = () => new DOMException("已取消渲染", "AbortError");
const checkAbort = (signal?: AbortSignal) => {
  if (signal?.aborted) throw abortErr();
};

let gpuDevice: any = null;
let gpuDesc = "";
let gpuError = "";
let gpuDetail = "";
let gpuChecked = false;
let gpuProbePromise: Promise<void> | null = null;

let ortLib: any = null;
let ortLoading: Promise<any> | null = null;

let modelBytes: Uint8Array | null = null;
let modelLoading: Promise<Uint8Array> | null = null;
let modelState: FlowHealth["modelState"] = "idle";
let modelProgress = 0;
let modelError = "";
let modelErrorDetail = "";

let flowSession: any = null;
let sessionLoading: Promise<any> | null = null;
let sessionError = "";
let sessionErrorDetail = "";

function currentHealth(): FlowHealth {
  let error = "";
  let detail = "";
  if (!gpuDevice) {
    error = gpuError || "当前浏览器不支持 WebGPU 光流引擎";
    detail = gpuDetail;
  } else if (modelState === "error") {
    error = modelError || "光流模型加载失败";
    detail = modelErrorDetail;
  } else if (sessionError) {
    error = sessionError;
    detail = sessionErrorDetail;
  }
  const ok = !!gpuDevice && modelState !== "error" && !sessionError;
  return {
    ok,
    gpu: !!gpuDevice,
    device: gpuDesc || undefined,
    error: ok ? undefined : error,
    detail: ok ? undefined : detail || undefined,
    modelState,
    modelProgress,
    modelError: modelError || undefined,
    checked: gpuChecked,
  };
}

export const getFlowHealth = (): FlowHealth => currentHealth();

// ---------------------------------------------------------------------------
// WebGPU probe
// ---------------------------------------------------------------------------

async function probeGpu(signal?: AbortSignal): Promise<void> {
  if (gpuDevice) return;
  if (gpuProbePromise) {
    await gpuProbePromise;
    checkAbort(signal);
    return;
  }
  gpuProbePromise = (async () => {
    gpuChecked = true;
    const nav = navigator as any;
    if (!nav.gpu) {
      gpuError = "当前浏览器不支持 WebGPU";
      gpuDetail = "navigator.gpu 不存在；需要桌面版 Chrome / Edge 等支持 WebGPU 的浏览器。";
      return;
    }
    try {
      let adapter: any = null;
      try {
        adapter = await nav.gpu.requestAdapter({
          powerPreference: "high-performance",
        });
      } catch (e) {
        gpuDetail = e instanceof Error ? e.message : String(e);
      }
      if (!adapter) {
        try {
          adapter = await nav.gpu.requestAdapter();
        } catch (e) {
          gpuDetail = e instanceof Error ? e.message : String(e);
        }
      }
      if (!adapter) {
        gpuError = "未找到可用的 WebGPU 显卡适配器";
        gpuDetail =
          gpuDetail ||
          "requestAdapter() 返回 null；请确认浏览器已启用硬件加速 / WebGPU。";
        return;
      }
      const rawInfo =
        adapter.info ||
        (typeof adapter.requestAdapterInfo === "function"
          ? await adapter.requestAdapterInfo().catch(() => ({}))
          : {});
      const info: Record<string, unknown> = {};
      for (const k of ["vendor", "architecture", "device", "description"]) {
        try {
          if (rawInfo?.[k] !== undefined && rawInfo[k] !== "") {
            info[k] = rawInfo[k];
          }
        } catch {
          /* ignore */
        }
      }
      const parts = [
        info.vendor,
        info.architecture,
        info.device,
        info.description,
      ]
        .filter((v) => typeof v === "string" && v.trim())
        .map((v) => String(v));
      gpuDesc = parts.length ? parts.join(" · ") : "WebGPU 适配器";
      if (adapter.isFallbackAdapter) gpuDesc += "（软件回退，较慢）";
      try {
        const device = await adapter.requestDevice();
        gpuDevice = device;
        gpuError = "";
        gpuDetail = "";
        // Never resolve unless the device is lost; mark unavailable if that happens.
        device.lost
          ?.then?.((info: any) => {
            if (gpuDevice === device) {
              gpuDevice = null;
              gpuError = "WebGPU 设备已丢失";
              gpuDetail = info?.message || "GPU device lost";
            }
          })
          .catch(() => {});
      } catch (e) {
        gpuError = "无法创建 WebGPU 设备";
        gpuDetail = e instanceof Error ? e.message : String(e);
      }
    } catch (e) {
      gpuError = "WebGPU 初始化失败";
      gpuDetail = e instanceof Error ? e.message : String(e);
    }
  })();
  try {
    await gpuProbePromise;
  } finally {
    gpuProbePromise = null;
  }
  checkAbort(signal);
}

/** Probe WebGPU availability. Does NOT download the 22 MB model (lazy). */
export async function checkFlowHealth(opts?: {
  signal?: AbortSignal;
  retry?: boolean;
}): Promise<FlowHealth> {
  if (opts?.signal?.aborted) {
    return {
      ...currentHealth(),
      ok: false,
      error: "检测已取消",
      detail: "aborted",
    };
  }
  if (opts?.retry) {
    // Allow retrying after a failed model/session load; keep downloaded bytes if any.
    sessionLoading = null;
    if (sessionError) {
      flowSession = null;
    }
    sessionError = "";
    sessionErrorDetail = "";
    if (modelState === "error") {
      modelLoading = null;
      if (modelBytes) {
        modelState = "ready";
        modelProgress = 1;
      } else {
        modelState = "idle";
        modelProgress = 0;
      }
      modelError = "";
      modelErrorDetail = "";
    }
    if (!gpuDevice) {
      gpuError = "";
      gpuDetail = "";
    }
  }
  await probeGpu(opts?.signal).catch(() => {});
  return currentHealth();
}

// ---------------------------------------------------------------------------
// ORT module / model / session
// ---------------------------------------------------------------------------

async function ensureOrt(signal?: AbortSignal): Promise<any> {
  checkAbort(signal);
  if (ortLib) return ortLib;
  if (!ortLoading) {
    ortLoading = (async () => {
      try {
        // Load the ONNX Runtime Web bundle + wasm glue from /public/ort via blob URLs.
        // Vite's dev transform appends ?import to dynamic imports of /public files and
        // refuses to serve them; blob URLs bypass that and keep ORT out of the app bundle.
        const [mainRes, glueRes] = await Promise.all([
          fetch(`${ORT_WASM_DIR}ort.webgpu.min.mjs`),
          fetch(`${ORT_WASM_DIR}ort-wasm-simd-threaded.asyncify.mjs`),
        ]);
        if (!mainRes.ok) throw new Error(`ORT runtime HTTP ${mainRes.status}`);
        if (!glueRes.ok) throw new Error(`wasm glue HTTP ${glueRes.status}`);
        const [mainText, glueText] = await Promise.all([
          mainRes.text(),
          glueRes.text(),
        ]);
        const mainBlobUrl = URL.createObjectURL(
          new Blob([mainText], { type: "text/javascript" }),
        );
        const glueBlobUrl = URL.createObjectURL(
          new Blob([glueText], { type: "text/javascript" }),
        );
        const mod = await import(/* @vite-ignore */ mainBlobUrl);
        const ort: any = (mod as any).default?.env ? (mod as any).default : mod;
        ort.env.wasm.wasmPaths = {
          mjs: glueBlobUrl,
          wasm: `${ORT_WASM_DIR}ort-wasm-simd-threaded.asyncify.wasm`,
        };
        ort.env.wasm.numThreads =
          typeof SharedArrayBuffer !== "undefined"
            ? Math.min(4, Math.max(1, navigator.hardwareConcurrency || 1))
            : 1;
        ort.env.wasm.proxy = false;
        ort.env.logLevel = "fatal";
        ortLib = ort;
        return ort;
      } catch (e) {
        ortLoading = null;
        throw new FlowRequestError(
          "光流推理运行时加载失败，请刷新页面或检查静态资源是否完整。",
          e instanceof Error ? e.message : String(e),
        );
      }
    })();
  }
  return ortLoading;
}

async function ensureModel(
  onProgress: (p: number, cached: boolean) => void,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  checkAbort(signal);
  if (modelBytes) {
    modelState = "ready";
    modelProgress = 1;
    onProgress(1, true);
    return modelBytes;
  }
  if (modelLoading) {
    const bytes = await modelLoading;
    checkAbort(signal);
    onProgress(1, true);
    return bytes;
  }
  modelState = "loading";
  modelProgress = 0;
  modelError = "";
  modelErrorDetail = "";
  const load = (async (): Promise<Uint8Array> => {
    const absUrl = new URL(MODEL_URL, location.href).href;
    let response: Response | null = null;
    let fromCache = false;
    try {
      if (typeof caches !== "undefined") {
        const cache = await caches.open(MODEL_CACHE_NAME);
        const hit = await cache.match(absUrl);
        if (hit) {
          response = hit;
          fromCache = true;
        }
      }
    } catch {
      /* Cache API unavailable / blocked; fall through to HTTP cache */
    }
    if (!response) {
      response = await fetch(absUrl, { cache: "force-cache", signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      if (typeof caches !== "undefined" && response.body) {
        // Populate Cache Storage in the background; failure is non-fatal.
        try {
          const cache = await caches.open(MODEL_CACHE_NAME);
          const clone = response.clone();
          void cache.put(absUrl, clone).catch(() => {});
        } catch {
          /* ignore */
        }
      }
    }
    const total =
      Number(response.headers.get("content-length") || 0) ||
      MODEL_APPROX_BYTES;
    let bytes: Uint8Array;
    let lastReported = -1;
    if (response.body && !fromCache) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let loaded = 0;
      try {
        for (;;) {
          checkAbort(signal);
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            loaded += value.byteLength;
            const p = Math.min(0.99, loaded / total);
            modelProgress = p;
            if (p - lastReported >= 0.005 || p >= 0.99) {
              lastReported = p;
              onProgress(p, false);
            }
          }
        }
      } catch (e) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
        throw e;
      }
      bytes = new Uint8Array(loaded);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
    } else {
      const buf = await response.arrayBuffer();
      bytes = new Uint8Array(buf);
    }
    if (bytes.byteLength < 1024 * 1024) {
      throw new Error(`模型文件异常（${bytes.byteLength} 字节）`);
    }
    modelBytes = bytes;
    modelState = "ready";
    modelProgress = 1;
    onProgress(1, fromCache);
    return bytes;
  })();

  modelLoading = load;
  try {
    return await load;
  } catch (e) {
    modelLoading = null;
    if (isAbortError(e) || signal?.aborted) {
      modelState = "idle";
      modelProgress = 0;
      throw abortErr();
    }
    modelState = "error";
    modelError = "光流模型加载失败";
    const detail = e instanceof Error ? e.message : String(e);
    modelErrorDetail = detail;
    throw new FlowRequestError(
      "光流模型加载失败，请检查网络后重试。",
      detail,
    );
  }
}

async function ensureSession(
  ort: any,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<any> {
  checkAbort(signal);
  if (!gpuDevice) await probeGpu(signal);
  if (!gpuDevice) {
    throw new FlowRequestError(
      gpuError || "当前浏览器不支持 WebGPU 光流引擎",
      gpuDetail,
    );
  }
  ort.env.webgpu.device = gpuDevice;
  if (flowSession) return flowSession;
  if (sessionLoading) {
    const s = await sessionLoading;
    checkAbort(signal);
    return s;
  }
  sessionError = "";
  sessionErrorDetail = "";
  // ORT prints a benign "Some nodes were not assigned..." warning via console.error
  // during session creation (shape/bookkeeping nodes run on its internal CPU host).
  // Keep the dev console clean while still passing through real errors.
  const origConsoleError = console.error;
  const filteredConsoleError = (...args: unknown[]) => {
    const text = args
      .map((a) => (typeof a === "string" ? a : String(a)))
      .join(" ");
    if (text.includes("VerifyEachNodeIsAssignedToAnEp")) return;
    origConsoleError.apply(console, args);
  };
  console.error = filteredConsoleError;
  sessionLoading = ort.InferenceSession.create(bytes, {
    executionProviders: [{ name: "webgpu", preferredLayout: "NCHW" }],
    graphOptimizationLevel: "all",
  });
  try {
    const s = await sessionLoading;
    flowSession = s;
    sessionLoading = null;
    return s;
  } catch (e) {
    sessionLoading = null;
    sessionError = "无法初始化 WebGPU 光流推理会话";
    sessionErrorDetail = e instanceof Error ? e.message : String(e);
    throw new FlowRequestError(
      "无法初始化 WebGPU 光流推理（模型与当前显卡不兼容）。",
      sessionErrorDetail,
    );
  } finally {
    console.error = origConsoleError;
  }
}

// ---------------------------------------------------------------------------
// Inference
// ---------------------------------------------------------------------------

const padTo64 = (v: number) => Math.floor((v - 1) / 64 + 1) * 64;

function buildFlowInput(
  frameA: Uint32Array,
  frameB: Uint32Array,
  w: number,
  h: number,
  ph: number,
  pw: number,
): Float32Array {
  const plane = ph * pw;
  const x = new Float32Array(6 * plane);
  const a8 = new Uint8Array(
    frameA.buffer,
    frameA.byteOffset,
    frameA.byteLength,
  );
  const b8 = new Uint8Array(
    frameB.buffer,
    frameB.byteOffset,
    frameB.byteLength,
  );
  const inv = 1 / 255;
  for (let y = 0; y < h; y++) {
    const srow = y * w * 4;
    const drow = y * pw;
    for (let xx = 0; xx < w; xx++) {
      const si = srow + xx * 4;
      const di = drow + xx;
      x[di] = a8[si] * inv;
      x[plane + di] = a8[si + 1] * inv;
      x[2 * plane + di] = a8[si + 2] * inv;
      x[3 * plane + di] = b8[si] * inv;
      x[4 * plane + di] = b8[si + 1] * inv;
      x[5 * plane + di] = b8[si + 2] * inv;
    }
  }
  return x;
}

/** Quickselect k-th smallest (0-based) on a Float32Array. */
function selectKth(arr: Float32Array, k: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    // median-of-three pivot selection
    let pivot: number;
    const a = arr[lo];
    const b = arr[mid];
    const c = arr[hi];
    if (a < b) {
      if (b < c) pivot = b;
      else pivot = a < c ? c : a;
    } else {
      if (a < c) pivot = a;
      else pivot = b < c ? c : b;
    }
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (arr[i] < pivot) i++;
      while (arr[j] > pivot) j--;
      if (i <= j) {
        const t = arr[i];
        arr[i] = arr[j];
        arr[j] = t;
        i++;
        j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return arr[k];
  }
  return arr[lo];
}

function medianOf(arr: Float32Array): number {
  const n = arr.length;
  if (n === 0) return 0;
  if (n % 2 === 1) return selectKth(arr, n >> 1);
  const a = selectKth(arr, (n >> 1) - 1);
  const b = selectKth(arr, n >> 1);
  return (a + b) * 0.5;
}

async function inferFlow(
  ort: any,
  sess: any,
  frameA: Uint32Array,
  frameB: Uint32Array,
  w: number,
  h: number,
  anchor: number,
  warpScale: number,
  signal?: AbortSignal,
): Promise<Float32Array> {
  checkAbort(signal);
  const ph = padTo64(h);
  const pw = padTo64(w);
  const x = buildFlowInput(frameA, frameB, w, h, ph, pw);
  const plane = ph * pw;
  const input = new ort.Tensor("float32", x, [1, 6, ph, pw]);
  let outT: any = null;
  let raw: Float32Array;
  try {
    const out = await sess.run({ x: input });
    outT = out.flow;
    if (!outT) throw new Error("模型没有返回 flow 输出");
    const data =
      outT.location === "cpu" ? outT.data : await outT.getData();
    raw = data as Float32Array;
    // crop from padded output to HxWx2 full flow = flow01 - flow10
    const flow = new Float32Array(w * h * 2);
    for (let y = 0; y < h; y++) {
      const srow = y * pw;
      const drow = y * w * 2;
      for (let xx = 0; xx < w; xx++) {
        const si = srow + xx;
        const oi = drow + xx * 2;
        flow[oi] = raw[si] - raw[2 * plane + si];
        flow[oi + 1] = raw[plane + si] - raw[3 * plane + si];
      }
    }
    checkAbort(signal);

    // _normalize_flow(flow, anchor) * warp_scale
    const scale = warpScale;
    if (anchor > 0) {
      const n = w * h;
      const cx = new Float32Array(n);
      const cy = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        cx[i] = flow[i * 2];
        cy[i] = flow[i * 2 + 1];
      }
      const mx = medianOf(cx) * anchor;
      const my = medianOf(cy) * anchor;
      for (let i = 0; i < n; i++) {
        flow[i * 2] = (flow[i * 2] - mx) * scale;
        flow[i * 2 + 1] = (flow[i * 2 + 1] - my) * scale;
      }
    } else if (scale !== 1) {
      for (let i = 0; i < flow.length; i++) flow[i] *= scale;
    }
    return flow;
  } finally {
    try {
      input.dispose?.();
    } catch {
      /* ignore */
    }
    try {
      outT?.dispose?.();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

async function* decodeFrames(
  file: File,
  w: number,
  h: number,
  startIndex: number,
  maxCount: number,
  signal?: AbortSignal,
): AsyncGenerator<Uint32Array, void, unknown> {
  checkAbort(signal);
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file),
  });
  const track = await input.getPrimaryVideoTrack();
  if (!track) {
    throw new FlowRequestError("素材里没有视频轨道，无法计算光流。");
  }
  const decodable = await track.canDecode();
  if (!decodable) {
    throw new FlowRequestError(
      "浏览器无法解码这个素材，无法计算光流。",
      (await track.getCodec().catch(() => "")) ?? "",
    );
  }
  const sink = new VideoSampleSink(track);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d", {
    willReadFrequently: true,
  } as any) as any;
  if (!ctx) throw new FlowRequestError("无法创建帧解码画布。");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  let idx = 0;
  let emitted = 0;
  for await (const sample of sink.samples()) {
    if (signal?.aborted) {
      sample.close();
      throw abortErr();
    }
    let packed: Uint32Array | null = null;
    if (idx >= startIndex) {
      ctx.clearRect(0, 0, w, h);
      sample.draw(ctx, 0, 0, w, h);
      const img = ctx.getImageData(0, 0, w, h);
      packed = new Uint32Array(img.data.buffer);
      emitted++;
    }
    sample.close();
    idx++;
    if (packed) {
      yield packed;
      if (emitted >= maxCount) return;
    }
    if (idx > startIndex + maxCount + 1) return;
  }
}

/**
 * 倒序解码：先按正向解出需要的源帧区间，再逆序 yield。
 * 调用方会取序列前 window+1 帧，因此这里只缓冲所属区间（最多 total+window 帧）。
 */
async function* decodeFramesReverse(
  file: File,
  w: number,
  h: number,
  startIndex: number,
  maxCount: number,
  signal?: AbortSignal,
): AsyncGenerator<Uint32Array, void, unknown> {
  const frames: Uint32Array[] = [];
  for await (const frame of decodeFrames(
    file,
    w,
    h,
    startIndex,
    maxCount,
    signal,
  )) {
    frames.push(frame);
  }
  for (let i = frames.length - 1; i >= 0; i--) {
    yield frames[i];
  }
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

export async function runFlowDatamoshLocal(
  req: FlowDatamoshRequest,
  opts: FlowDatamoshOptions = {},
): Promise<Blob> {
  const {
    file,
    inFrame,
    outFrame,
    width: w,
    height: h,
    fps = 30,
    warpScale,
    anchor,
    fill = 1,
    keepContent = 1,
    edgeMode = "border",
  } = req;
  const reverse = req.reverse === true;
  const window = Math.max(1, Math.round(req.window));
  const total = Math.max(1, Math.round(outFrame - inFrame));
  const signal = opts.signal;
  const emit = (stage: FlowStage, label: string, fraction: number) => {
    opts.onProgress?.({
      stage,
      label,
      fraction: Math.max(0, Math.min(1, fraction)),
    });
  };
  const tRunStart = performance.now();
  const timings: FlowTiming = {
    modelMs: 0,
    decodeMs: 0,
    inferMs: 0,
    composeMs: 0,
    encodeMs: 0,
    totalMs: 0,
    frames: 0,
  };

  checkAbort(signal);

  // 1) lazy model + session
  const needInit = !flowSession;
  const modelWeight = needInit ? 0.18 : 0;
  let ort: any;
  const tModel = performance.now();
  if (needInit) {
    emit("model", "准备光流引擎…", 0);
    ort = await ensureOrt(signal);
    checkAbort(signal);
    emit("model", "加载光流模型…", 0);
    const bytes = await ensureModel((p, cached) => {
      emit(
        "model",
        cached
          ? "读取已缓存的光流模型…"
          : `加载光流模型 ${Math.round(p * 100)}%`,
        modelWeight * p,
      );
    }, signal);
    checkAbort(signal);
    emit("model", "初始化 WebGPU 光流会话…", modelWeight);
    await ensureSession(ort, bytes, signal);
    checkAbort(signal);
    emit("model", "光流模型已就绪", modelWeight);
  } else {
    ort = ortLib;
    checkAbort(signal);
  }
  timings.modelMs += performance.now() - tModel;
  if (!ort) ort = await ensureOrt(signal);
  const sess = flowSession;
  if (!sess) {
    throw new FlowRequestError("光流推理会话尚未就绪。");
  }

  const mainStart = modelWeight;
  const mainSpan = 1 - modelWeight;
  const flowEstimate = total + window - 1;
  const totalUnits = Math.max(1, flowEstimate + total);
  let doneUnits = 0;
  const mainFrac = () =>
    mainStart + mainSpan * Math.min(0.99, doneUnits / totalUnits);

  // 2) streaming decode + inference + compose
  // 倒放：逆序序列从源 outFrame-1 开始向前取 total+window 帧；
  // 与正向一样，时窗需要额外 window 帧作为“序列末尾的未来帧”。
  const outIdx = Math.max(0, Math.round(outFrame));
  const inIdx = Math.max(0, Math.round(inFrame));
  const reverseStart = Math.max(0, outIdx - (total + window));
  const it = reverse
    ? decodeFramesReverse(
        file,
        w,
        h,
        reverseStart,
        outIdx - reverseStart,
        signal,
      )
    : decodeFrames(file, w, h, inIdx, total + window, signal);
  const pull = async (): Promise<Uint32Array | null> => {
    checkAbort(signal);
    const t = performance.now();
    const r = await it.next();
    timings.decodeMs += performance.now() - t;
    checkAbort(signal);
    return r.done ? null : (r.value as Uint32Array);
  };

  const ring: Uint32Array[] = [];
  try {
    emit("decode", "读取素材帧…", mainFrac());
    for (let n = 0; n < window + 1; n++) {
      const f = await pull();
      if (!f) break;
      ring.push(f);
    }
    if (ring.length <= window) {
      throw new FlowRequestError(
        `帧数不够：需要至少 ${window + 1} 帧，实际只读到 ${ring.length} 帧。把片段往前挪一点，或把时窗调小。`,
      );
    }
    const content = ring[0];

    const composer = await GpuComposer.create(
      gpuDevice,
      w,
      h,
      window,
      edgeMode,
    );
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d") as any;
    if (!ctx) {
      composer.destroy();
      throw new FlowRequestError("无法创建光流输出画布。");
    }
    const out = new Output({
      format: new Mp4OutputFormat(),
      target: new BufferTarget(),
    });
    const videoSource = new CanvasSource(canvas, {
      codec: "avc",
      bitrate: QUALITY_VERY_HIGH,
    });
    out.addVideoTrack(videoSource);
    let outputStarted = false;
    let outFrames = 0;
    try {
      composer.setContent(content);
      // initial window flows
      for (let j = 0; j < window; j++) {
        emit(
          "infer",
          `光流推理 ${j + 1}/${flowEstimate}`,
          mainFrac(),
        );
        const tInfer = performance.now();
        const flow = await inferFlow(
          ort,
          sess,
          ring[j],
          ring[j + 1],
          w,
          h,
          anchor,
          warpScale,
          signal,
        );
        composer.uploadFlow(j % window, flow);
        timings.inferMs += performance.now() - tInfer;
        doneUnits++;
      }

      await out.start();
      outputStarted = true;

      for (let i = 0; ; i++) {
        checkAbort(signal);
        emit(
          "compose",
          `光流推移合成第 ${i + 1}/${total} 帧`,
          mainFrac(),
        );
        const tCompose = performance.now();
        const rgba = await composer.compose(
          ring[0],
          i % window,
          keepContent,
          fill,
        );
        timings.composeMs += performance.now() - tCompose;
        checkAbort(signal);
        if (opts.onRawFrame) {
          await opts.onRawFrame(i, rgba, w, h);
        }
        const tEncode = performance.now();
        const imageData = new ImageData(
          new Uint8ClampedArray(
            rgba.buffer as ArrayBuffer,
            rgba.byteOffset,
            rgba.byteLength,
          ),
          w,
          h,
        );
        ctx.putImageData(imageData, 0, 0);
        emit(
          "encode",
          `编码光流片段第 ${i + 1}/${total} 帧`,
          mainFrac(),
        );
        try {
          await videoSource.add(i / fps, 1 / fps);
        } catch (e) {
          throw new FlowRequestError(
            "光流片段编码失败，请换一个素材或缩短区间后重试。",
            e instanceof Error ? e.message : String(e),
          );
        }
        timings.encodeMs += performance.now() - tEncode;
        outFrames++;
        doneUnits++;
        if (i + 1 >= total) break;
        const pulled = await pull();
        // 到达素材端点时复用最后一帧（零光流）补齐剩余输出帧，
        // 保证正向贴近片尾 / 倒放贴近片头时帧数仍等于 total。
        const next = pulled ?? ring[ring.length - 1];
        const flowIndex = i + window;
        const flowEstimateIdx = flowIndex + 1;
        emit(
          "infer",
          `光流推理 ${flowEstimateIdx}/${flowEstimate}`,
          mainFrac(),
        );
        const tInfer = performance.now();
        const flow = await inferFlow(
          ort,
          sess,
          ring[window],
          next,
          w,
          h,
          anchor,
          warpScale,
          signal,
        );
        composer.uploadFlow(flowIndex % window, flow);
        timings.inferMs += performance.now() - tInfer;
        ring.shift();
        ring.push(next);
        doneUnits++;
      }

      const tFinalize = performance.now();
      try {
        await out.finalize();
      } catch (e) {
        throw new FlowRequestError(
          "光流片段封装失败，请换一个素材或缩短区间后重试。",
          e instanceof Error ? e.message : String(e),
        );
      }
      timings.encodeMs += performance.now() - tFinalize;
      if (outFrames === 0) {
        throw new FlowRequestError("光流没有生成任何输出帧，请检查片段区间。");
      }
      emit("encode", "光流片段编码完成", 1);
      const blob = new Blob([(out.target as any).buffer], {
        type: "video/mp4",
      });
      timings.frames = outFrames;
      timings.totalMs = performance.now() - tRunStart;
      opts.onTiming?.({ ...timings });
      return blob;
    } catch (e) {
      if (outputStarted && (out as any).state === "started") {
        try {
          await out.cancel();
        } catch {
          /* ignore */
        }
      }
      throw e;
    } finally {
      composer.destroy();
      try {
        await it.return?.(undefined);
      } catch {
        /* ignore */
      }
    }
  } catch (e) {
    try {
      await it.return?.(undefined);
    } catch {
      /* ignore */
    }
    if (isAbortError(e) || signal?.aborted) throw abortErr();
    if (e instanceof FlowRequestError) throw e;
    throw new FlowRequestError(
      "光流计算失败，请换一个素材或缩短区间后重试。",
      e instanceof Error ? e.message : String(e),
    );
  }
}
