const params = new URLSearchParams(location.search);
const ortBuild = params.get('ort') || 'webgpu';
const doProfile = params.get('profile') === '1';
const doBench = params.get('bench') !== '0';
const doExport = params.get('export') === '1';
const ort = await import(ortBuild === 'all' ? '/ort/ort.all.min.mjs' : '/ort/ort.webgpu.min.mjs');

ort.env.wasm.wasmPaths = '/ort/';
ort.env.wasm.numThreads = 4;
ort.env.logLevel = 'verbose';

const statusEl = document.getElementById('status');
const state = {
  done: false,
  error: null,
  browser: null,
  webgpu: null,
  ort: null,
  logs: [],
  session: {},
  cases: {},
  profile: {},
  benchmark: {},
};

// ---- capture console logs (ORT logs go through console.*) ----
const origConsole = {};
for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
  origConsole[k] = console[k].bind(console);
  console[k] = (...args) => {
    try {
      const line = args.map(a => {
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch { return String(a); }
      }).join(' ');
      if (state.logs.length < 6000) state.logs.push(`[${k}] ${line}`);
    } catch {}
    origConsole[k](...args);
  };
}
window.addEventListener('error', e => { state.error = state.error || `window.error: ${e.message}`; });
window.addEventListener('unhandledrejection', e => { state.error = state.error || `unhandledrejection: ${e.reason?.stack || e.reason}`; });

function logStatus(msg) {
  statusEl.textContent = msg;
  origConsole.log(msg);
}

function logMark() { return state.logs.length; }
function logSince(mark) { return state.logs.slice(mark); }

// ---- deterministic xorshift32 matching prepare_data.py exactly ----
function xorshiftFloat32(n, seed) {
  const out = new Float32Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (s ^ ((s << 13) >>> 0)) >>> 0;
    s = (s ^ (s >>> 17)) >>> 0;
    s = (s ^ ((s << 5) >>> 0)) >>> 0;
    out[i] = (s >>> 8) / 16777216.0;
  }
  return out;
}

function padTo64(v) { return Math.floor((v - 1) / 64 + 1) * 64; }

async function buildInput(tc) {
  const { w, h, ph, pw } = tc;
  const x = new Float32Array(6 * ph * pw);
  const plane = ph * pw;
  if (tc.kind === 'real') {
    const bufs = await Promise.all(tc.frames.map(f => fetch('/testdata/' + f).then(r => r.arrayBuffer())));
    const f0 = new Uint8Array(bufs[0]);
    const f1 = new Uint8Array(bufs[1]);
    // NCHW: [f0 R,G,B, f1 R,G,B], rows only up to h/w, rest zero padded
    for (let y = 0; y < h; y++) {
      for (let xx = 0; xx < w; xx++) {
        const si = (y * w + xx) * 3;
        const di = y * pw + xx;
        x[0 * plane + di] = f0[si] / 255.0;
        x[1 * plane + di] = f0[si + 1] / 255.0;
        x[2 * plane + di] = f0[si + 2] / 255.0;
        x[3 * plane + di] = f1[si] / 255.0;
        x[4 * plane + di] = f1[si + 1] / 255.0;
        x[5 * plane + di] = f1[si + 2] / 255.0;
      }
    }
  } else {
    const n = h * w * 3;
    const a = xorshiftFloat32(n, tc.seeds[0]);
    const b = xorshiftFloat32(n, tc.seeds[1]);
    for (let y = 0; y < h; y++) {
      for (let xx = 0; xx < w; xx++) {
        const si = (y * w + xx) * 3;
        const di = y * pw + xx;
        x[0 * plane + di] = a[si];
        x[1 * plane + di] = a[si + 1];
        x[2 * plane + di] = a[si + 2];
        x[3 * plane + di] = b[si];
        x[4 * plane + di] = b[si + 1];
        x[5 * plane + di] = b[si + 2];
      }
    }
  }
  return x;
}

function inputSums(x) {
  let sum = 0, sumsq = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    sum += v;
    sumsq += v * v;
  }
  return { sum, sumsq };
}

function summarizeNumberArray(arr) {
  let sum = 0;
  const n = arr.length;
  for (let i = 0; i < n; i++) sum += arr[i];
  return { count: n, sum_ms: sum, mean_ms: sum / n };
}

function stats(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  const median = sorted.length % 2 ? sorted[(sorted.length - 1) >> 1]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  return {
    runs: times.length,
    mean_ms: mean,
    median_ms: median,
    min_ms: sorted[0],
    max_ms: sorted[sorted.length - 1],
  };
}

async function createSessionWithLogs(modelBytes, providers, extraOpts = {}) {
  const mark = logMark();
  const opts = { executionProviders: providers, graphOptimizationLevel: 'all', ...extraOpts };
  const t0 = performance.now();
  try {
    const sess = await ort.InferenceSession.create(modelBytes, opts);
    return { ok: true, sess, ms: performance.now() - t0, logs: logSince(mark) };
  } catch (e) {
    return { ok: false, error: `${e?.name || 'Error'}: ${e?.message || e}`, ms: performance.now() - t0, logs: logSince(mark) };
  }
}

async function main() {
  // ---------- browser / WebGPU environment ----------
  const nav = navigator;
  const uad = nav.userAgentData;
  state.browser = {
    userAgent: nav.userAgent,
    brands: uad ? uad.brands : null,
    platform: uad ? uad.platform : nav.platform,
    hardwareConcurrency: nav.hardwareConcurrency,
    crossOriginIsolated: self.crossOriginIsolated,
    sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
    ortWebVersion: ort.env.versions?.web || null,
    ortCommonVersion: ort.env.versions?.common || null,
  };
  logStatus('probing WebGPU…');
  if (!nav.gpu) throw new Error('navigator.gpu is not available');
  const adapter = await nav.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('requestAdapter returned null');
  const rawInfo = adapter.info || (adapter.requestAdapterInfo ? await adapter.requestAdapterInfo() : {});
  const adapterInfo = {};
  for (const k of ['vendor', 'architecture', 'device', 'description', 'subgroupMinSize', 'subgroupMaxSize']) {
    try { if (rawInfo[k] !== undefined) adapterInfo[k] = rawInfo[k]; } catch {}
  }
  const features = adapter.features ? [...adapter.features] : [];
  const limits = {};
  if (adapter.limits) {
    for (const k of ['maxBufferSize', 'maxStorageBufferBindingSize', 'maxComputeWorkgroupStorageSize',
      'maxComputeInvocationsPerWorkgroup', 'maxComputeWorkgroupsPerDimension']) {
      if (adapter.limits[k] !== undefined) limits[k] = adapter.limits[k];
    }
  }
  const device = await adapter.requestDevice();
  ort.env.webgpu.device = device;
  const rawDevInfo = device.adapterInfo || {};
  const deviceInfo = {};
  for (const k of ['vendor', 'architecture', 'device', 'description']) {
    try { if (rawDevInfo[k] !== undefined) deviceInfo[k] = rawDevInfo[k]; } catch {}
  }
  state.webgpu = {
    adapterInfo,
    deviceAdapterInfo: deviceInfo,
    features,
    shaderF16: features.includes('shader-f16'),
    limits,
    isFallbackAdapter: adapter.isFallbackAdapter ?? null,
  };
  logStatus('loading model…');

  const modelBuf = new Uint8Array(await fetch('/model/ifnet_dynamic.onnx').then(r => r.arrayBuffer()));
  state.ort = { modelBytes: modelBuf.byteLength, build: ortBuild, profiled: doProfile };

  // Enable WebGPU EP kernel profiling only when requested (ort.all build)
  const profileData = [];
  if (doProfile) {
    ort.env.webgpu.profiling = { mode: 'default', ondata: d => { profileData.push(d); } };
  }

  // Attempt 1: strict WebGPU-only EP (no CPU/WASM fallback listed)
  logStatus('creating session (strict webgpu only)…');
  const strict = await createSessionWithLogs(modelBuf, [{ name: 'webgpu', preferredLayout: 'NCHW' }]);
  state.session.strictWebgpuOnly = {
    ok: strict.ok,
    create_ms: strict.ms,
    error: strict.error || null,
    logs: strict.logs,
  };
  // Attempt 2: webgpu + wasm fallback list
  logStatus('creating session (webgpu + wasm)…');
  const fallback = await createSessionWithLogs(
    modelBuf, [{ name: 'webgpu', preferredLayout: 'NCHW' }, 'wasm']);
  state.session.webgpuPlusWasm = {
    ok: fallback.ok,
    create_ms: fallback.ms,
    error: fallback.error || null,
    logs: fallback.logs,
  };

  const sess = strict.ok ? strict.sess : fallback.sess;
  if (!sess) throw new Error('could not create any session: ' + (strict.error || fallback.error));
  state.session.using = strict.ok ? 'strict-webgpu-only' : 'webgpu+wasm';
  origConsole.log('session ready via', state.session.using);
  const ortDevice = await ort.env.webgpu.device;
  state.webgpu.envDeviceMatchesSelfCreated = (ortDevice === device);
  try {
    const rawOrtInfo = ortDevice.adapterInfo || {};
    state.webgpu.ortDeviceAdapterInfo = { vendor: rawOrtInfo.vendor, architecture: rawOrtInfo.architecture, device: rawOrtInfo.device, description: rawOrtInfo.description };
  } catch {}

  // ---------- accuracy on prepared cases ----------
  const manifest = await fetch('/testdata/manifest.json').then(r => r.json());
  for (const tc of manifest.cases) {
    logStatus(`accuracy ${tc.id}…`);
    const x = await buildInput(tc);
    const sums = inputSums(x);
    const dims = [1, 6, tc.ph, tc.pw];
    const mark = logMark();
    const t0 = performance.now();
    const inputTensor = new ort.Tensor('float32', x, dims);
    const out = await sess.run({ x: inputTensor });
    const outT = out.flow;
    const outData = outT.location === 'cpu' ? outT.data : await outT.getData();
    const runMs = performance.now() - t0;
    inputTensor.dispose();

    const refBuf = new Float32Array(await fetch('/testdata/' + tc.ref).then(r => r.arrayBuffer()));
    const { w, h, ph, pw } = tc;
    const plane = ph * pw;
    const n = w * h * 2;
    const flow = new Float32Array(n);
    let maxDiff = 0, sumDiff = 0;
    for (let y = 0; y < h; y++) {
      for (let xx = 0; xx < w; xx++) {
        const di = y * pw + xx;
        const oi = (y * w + xx) * 2;
        const fx = outData[0 * plane + di] - outData[2 * plane + di];
        const fy = outData[1 * plane + di] - outData[3 * plane + di];
        flow[oi] = fx;
        flow[oi + 1] = fy;
        const dx = Math.abs(fx - refBuf[oi]);
        const dy = Math.abs(fy - refBuf[oi + 1]);
        if (dx > maxDiff) maxDiff = dx;
        if (dy > maxDiff) maxDiff = dy;
        sumDiff += dx + dy;
      }
    }
    state.cases[tc.id] = {
      w, h, ph, pw,
      outputLocation: outT.location,
      run_ms: runMs,
      input_sum: sums.sum,
      input_sumsq: sums.sumsq,
      input_sum_diff: sums.sum - tc.input_sum,
      input_sumsq_diff: sums.sumsq - tc.input_sumsq,
      max_abs_diff_px: maxDiff,
      mean_abs_diff_px: sumDiff / n,
      ref_abs_max_px: tc.ref_abs_max,
      ref_abs_mean_px: tc.ref_abs_mean,
      logs: logSince(mark),
    };
    outT.dispose();
    if (doExport) {
      await fetch('/_save?name=webgpu_out_' + tc.id + '.f32', { method: 'POST', body: flow.buffer });
    }
    origConsole.log(tc.id, JSON.stringify({ max: maxDiff, mean: sumDiff / n }));
  }

  // summarize WebGPU profiling data captured during accuracy runs
  if (doProfile) {
    ort.env.webgpu.profiling = { mode: 'off', ondata: () => {} };
    const kernelCounts = {};
    const programCounts = {};
    for (const d of profileData) {
      const key = `${d.kernelType || ''}|${d.kernelName || ''}`;
      kernelCounts[key] = (kernelCounts[key] || 0) + 1;
      if (d.programName) programCounts[d.programName] = (programCounts[d.programName] || 0) + 1;
    }
    state.profile = {
      entries: profileData.length,
      uniqueKernels: Object.fromEntries(Object.entries(kernelCounts).sort((a, b) => b[1] - a[1])),
      programNames: programCounts,
      sample: profileData.slice(0, 3),
    };
    profileData.length = 0;
  } else {
    state.profile = { skipped: true };
  }

  if (!doBench) {
    state.benchmark = { skipped: true };
    return;
  }

  // ---------- benchmark ----------
  // Session A (default CPU IO): fresh CPU tensor upload each run + output read on CPU.
  // Session B (gpu-buffer output + preuploaded GPU input): GPU-resident run, no upload/download.
  logStatus('creating gpu-io session…');
  const gpuIoRes = await createSessionWithLogs(
    modelBuf,
    [{ name: 'webgpu', preferredLayout: 'NCHW' }],
    { preferredOutputLocation: 'gpu-buffer' });
  state.session.gpuIo = {
    ok: gpuIoRes.ok,
    error: gpuIoRes.error || null,
    create_ms: gpuIoRes.ms,
    logs: gpuIoRes.logs,
  };

  const benchSizes = [
    { w: 480, h: 270, ph: 320, pw: 512, warmup: 10, runs: 40 },
    { w: 1280, h: 720, ph: 768, pw: 1280, warmup: 5, runs: 20 },
  ];
  for (const bs of benchSizes) {
    logStatus(`benchmark ${bs.w}x${bs.h}…`);
    const tc = manifest.cases.find(c => c.w === bs.w && c.h === bs.h && c.kind === 'real');
    const x = await buildInput(tc);
    const dims = [1, 6, bs.ph, bs.pw];
    const key = `${bs.w}x${bs.h}`;

    // A: CPU IO (upload input + run + download output)
    {
      for (let i = 0; i < bs.warmup; i++) {
        const tin = new ort.Tensor('float32', x, dims);
        const out = await sess.run({ x: tin });
        const o = out.flow;
        if (o.location !== 'cpu') await o.getData();
        o.dispose(); tin.dispose();
      }
      const times = [];
      for (let i = 0; i < bs.runs; i++) {
        const t0 = performance.now();
        const tin = new ort.Tensor('float32', x, dims);
        const out = await sess.run({ x: tin });
        const o = out.flow;
        const data = o.location === 'cpu' ? o.data : await o.getData();
        if (data.length !== 4 * bs.ph * bs.pw) throw new Error('bad output length');
        const dt = performance.now() - t0;
        times.push(dt);
        o.dispose(); tin.dispose();
      }
      const st = stats(times);
      st.times_ms = times;
      st.padded = [bs.pw, bs.ph];
      state.benchmark[`webgpu_cpu_io|${key}`] = st;
    }

    // B: GPU-resident IO (use ORT's own GPUDevice so buffers belong to the same device)
    if (gpuIoRes.ok) {
      const gpuInBuf = ortDevice.createBuffer({
        size: x.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      ortDevice.queue.writeBuffer(gpuInBuf, 0, x);
      const gpuIn = ort.Tensor.fromGpuBuffer(gpuInBuf, { dims, dataType: 'float32' });
      const gpuSess = gpuIoRes.sess;
      // warmup
      for (let i = 0; i < bs.warmup; i++) {
        const out = await gpuSess.run({ x: gpuIn });
        await ortDevice.queue.onSubmittedWorkDone();
        out.flow.dispose();
      }
      const times = [];
      const rawTimes = [];
      for (let i = 0; i < bs.runs; i++) {
        const t0 = performance.now();
        const out = await gpuSess.run({ x: gpuIn });
        const t1 = performance.now();
        await ortDevice.queue.onSubmittedWorkDone();
        const t2 = performance.now();
        rawTimes.push(t1 - t0);
        times.push(t2 - t0);
        out.flow.dispose();
      }
      const st = stats(times);
      st.times_ms = times;
      st.run_call_mean_ms = rawTimes.reduce((a, b) => a + b, 0) / rawTimes.length;
      st.padded = [bs.pw, bs.ph];
      st.outputLocation = 'gpu-buffer';
      state.benchmark[`webgpu_gpu_io|${key}`] = st;
      gpuIn.dispose();
      gpuInBuf.destroy();
    }
  }
  state.ort.profiledKernelTotal = state.profile.entries;
}

main()
  .catch(e => {
    state.error = `${e?.name || 'Error'}: ${e?.message || e}\n${e?.stack || ''}`;
    origConsole.error('FAILED', e);
  })
  .finally(() => {
    state.done = true;
    statusEl.textContent = state.error ? 'ERROR: ' + state.error : 'done';
    window.__state = state;
  });
