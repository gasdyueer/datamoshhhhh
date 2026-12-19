/**
 * WebGPU warp / compose for flow datamosh.
 *
 * Faithful port of `flow_dmosh/flow_datamosh.py`'s `warp` + `datamosh_compose`:
 *   - bilinear `grid_sample(..., align_corners=True)` with `border` / `zeros` padding
 *   - state is packed as RGBA float: RGB = drifted content d, A = availability mask m
 *   - final composite matches:
 *       mw = clip(m * keep_content, 0, 1)
 *       d  = mw * d + (1 - mw) * (frame * fill + (1 - fill) * d)
 *   - output bytes match Python's `clip(frame * 255 + 0.5)` rounding.
 */

type AnyGpu = any;

const PIPELINE_CACHE = new WeakMap<object, GpuPipelines>();

type StagePipeline = { pipeline: AnyGpu };

type GpuPipelines = {
  init: StagePipeline;
  warp: StagePipeline;
  composite: StagePipeline;
};

const INIT_WGSL = /* wgsl */ `
struct Dims { w: u32, h: u32, pad0: u32, pad1: u32 };
@group(0) @binding(0) var<storage, read> content: array<u32>;
@group(0) @binding(1) var<storage, read_write> state: array<vec4<f32>>;
@group(0) @binding(2) var<uniform> dims: Dims;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= dims.w || gid.y >= dims.h) { return; }
  let idx = gid.y * dims.w + gid.x;
  let p = content[idx];
  let r = f32(p & 255u) / 255.0;
  let g = f32((p >> 8u) & 255u) / 255.0;
  let b = f32((p >> 16u) & 255u) / 255.0;
  state[idx] = vec4<f32>(r, g, b, 1.0);
}
`;

const WARP_WGSL = /* wgsl */ `
struct WarpParams { w: u32, h: u32, mode: u32, pad: u32 };
@group(0) @binding(0) var<storage, read> src: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read> flows: array<vec2<f32>>;
@group(0) @binding(2) var<storage, read_write> dst: array<vec4<f32>>;
@group(0) @binding(3) var<uniform> params: WarpParams;

fn fetch_px(x: i32, y: i32, w: i32, h: i32) -> vec4<f32> {
  if (x < 0 || y < 0 || x >= w || y >= h) {
    return vec4<f32>(0.0);
  }
  return src[u32(y * w + x)];
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = i32(params.w);
  let h = i32(params.h);
  let x = i32(gid.x);
  let y = i32(gid.y);
  if (x >= w || y >= h) { return; }
  let idx = gid.y * params.w + gid.x;
  let f = flows[idx];
  var sx = f32(x) + f.x;
  var sy = f32(y) + f.y;
  // mode 1 = border (clamp to edge), mode 0 = zeros (out-of-bounds neighbours contribute 0)
  if (params.mode == 1u) {
    sx = clamp(sx, 0.0, f32(w - 1));
    sy = clamp(sy, 0.0, f32(h - 1));
  }
  let fx = floor(sx);
  let fy = floor(sy);
  let tx = sx - fx;
  let ty = sy - fy;
  let ix = i32(fx);
  let iy = i32(fy);
  let v00 = fetch_px(ix, iy, w, h);
  let v10 = fetch_px(ix + 1, iy, w, h);
  let v01 = fetch_px(ix, iy + 1, w, h);
  let v11 = fetch_px(ix + 1, iy + 1, w, h);
  let top = v00 + (v10 - v00) * tx;
  let bot = v01 + (v11 - v01) * tx;
  dst[idx] = top + (bot - top) * ty;
}
`;

const COMPOSITE_WGSL = /* wgsl */ `
struct CompParams { w: u32, h: u32, keep: f32, fill: f32 };
@group(0) @binding(0) var<storage, read> state: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read> frame: array<u32>;
@group(0) @binding(2) var<storage, read_write> out: array<u32>;
@group(0) @binding(3) var<uniform> params: CompParams;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.w || gid.y >= params.h) { return; }
  let idx = gid.y * params.w + gid.x;
  let s = state[idx];
  let p = frame[idx];
  let fr = vec3<f32>(
    f32(p & 255u) / 255.0,
    f32((p >> 8u) & 255u) / 255.0,
    f32((p >> 16u) & 255u) / 255.0
  );
  let mw = clamp(s.w * params.keep, 0.0, 1.0);
  let filled = fr * params.fill + s.rgb * (1.0 - params.fill);
  var d = s.rgb * mw + filled * (1.0 - mw);
  d = clamp(d, vec3<f32>(0.0), vec3<f32>(1.0));
  let r = u32(floor(d.r * 255.0 + 0.5));
  let g = u32(floor(d.g * 255.0 + 0.5));
  let b = u32(floor(d.b * 255.0 + 0.5));
  out[idx] = r | (g << 8u) | (b << 16u) | (255u << 24u);
}
`;

async function getPipelines(device: AnyGpu): Promise<GpuPipelines> {
  const cached = PIPELINE_CACHE.get(device);
  if (cached) return cached;
  const build = async (code: string): Promise<StagePipeline> => {
    const module = device.createShaderModule({ code });
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    });
    return { pipeline };
  };
  const [init, warp, composite] = await Promise.all([
    build(INIT_WGSL),
    build(WARP_WGSL),
    build(COMPOSITE_WGSL),
  ]);
  const pipelines = { init, warp, composite };
  PIPELINE_CACHE.set(device, pipelines);
  return pipelines;
}

export class GpuComposer {
  private device: AnyGpu;
  private w: number;
  private h: number;
  private window: number;
  private mode: number;
  private pipelines: GpuPipelines;

  private contentBuf: AnyGpu;
  private frameBuf: AnyGpu;
  private outBuf: AnyGpu;
  private stagingBuf: AnyGpu;
  private stateA: AnyGpu;
  private stateB: AnyGpu;
  private flowBufs: AnyGpu[];

  private dimsBuf: AnyGpu;
  private warpParamsBuf: AnyGpu;
  private compParamsBuf: AnyGpu;
  private dimsData: Uint32Array;
  private compData: ArrayBuffer;
  private compU32: Uint32Array;
  private compF32: Float32Array;

  private initBindGroup: AnyGpu;
  private outBytes: number;

  private constructor(
    device: AnyGpu,
    pipelines: GpuPipelines,
    w: number,
    h: number,
    window: number,
    edgeMode: "border" | "zeros",
  ) {
    this.device = device;
    this.pipelines = pipelines;
    this.w = w;
    this.h = h;
    this.window = window;
    this.mode = edgeMode === "zeros" ? 0 : 1;

    const U = (globalThis as AnyGpu).GPUBufferUsage;
    const pixels = w * h;
    this.outBytes = pixels * 4;

    const make = (size: number, usage: number, label: string) =>
      device.createBuffer({
        label,
        size: Math.max(4, Math.ceil(size / 4) * 4),
        usage,
      });

    this.contentBuf = make(pixels * 4, U.STORAGE | U.COPY_DST, "flow-content");
    this.frameBuf = make(pixels * 4, U.STORAGE | U.COPY_DST, "flow-frame");
    this.outBuf = make(pixels * 4, U.STORAGE | U.COPY_SRC, "flow-out");
    this.stagingBuf = make(pixels * 4, U.MAP_READ | U.COPY_DST, "flow-readback");
    this.stateA = make(pixels * 16, U.STORAGE, "flow-state-a");
    this.stateB = make(pixels * 16, U.STORAGE, "flow-state-b");
    this.flowBufs = Array.from({ length: window }, (_, i) =>
      make(pixels * 8, U.STORAGE | U.COPY_DST, `flow-vec-${i}`),
    );

    this.dimsBuf = make(16, U.UNIFORM | U.COPY_DST, "flow-dims");
    this.warpParamsBuf = make(16, U.UNIFORM | U.COPY_DST, "flow-warp-params");
    this.compParamsBuf = make(16, U.UNIFORM | U.COPY_DST, "flow-comp-params");

    this.dimsData = new Uint32Array([w, h, 0, 0]);
    device.queue.writeBuffer(this.dimsBuf, 0, this.dimsData);
    device.queue.writeBuffer(
      this.warpParamsBuf,
      0,
      new Uint32Array([w, h, this.mode, 0]),
    );

    this.compData = new ArrayBuffer(16);
    this.compU32 = new Uint32Array(this.compData);
    this.compF32 = new Float32Array(this.compData);
    this.compU32[0] = w;
    this.compU32[1] = h;
    this.compF32[2] = 1;
    this.compF32[3] = 1;
    device.queue.writeBuffer(this.compParamsBuf, 0, this.compData);

    this.initBindGroup = device.createBindGroup({
      layout: pipelines.init.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.contentBuf } },
        { binding: 1, resource: { buffer: this.stateA } },
        { binding: 2, resource: { buffer: this.dimsBuf } },
      ],
    });
  }

  static async create(
    device: AnyGpu,
    w: number,
    h: number,
    window: number,
    edgeMode: "border" | "zeros",
  ): Promise<GpuComposer> {
    const pipelines = await getPipelines(device);
    return new GpuComposer(device, pipelines, w, h, window, edgeMode);
  }

  /** Upload the fixed content frame (RGBA8 packed as u32, little-endian). */
  setContent(contentPacked: Uint32Array) {
    this.device.queue.writeBuffer(this.contentBuf, 0, contentPacked);
  }

  /** Upload flow for ring slot (floats [fx0, fy0, fx1, fy1, ...]). */
  uploadFlow(slot: number, flow: Float32Array) {
    this.device.queue.writeBuffer(this.flowBufs[slot], 0, flow);
  }

  /**
   * Compose one output frame:
   *   d = content; m = 1
   *   for k in 0..window-1: (d,m) = warp((d,m), flow[(flowBase+k)%window])
   *   output = composite(d,m, frame, keep, fill)
   */
  async compose(
    framePacked: Uint32Array,
    flowBase: number,
    keepContent: number,
    fill: number,
  ): Promise<Uint32Array> {
    const device = this.device;
    device.queue.writeBuffer(this.frameBuf, 0, framePacked);
    this.compF32[2] = keepContent;
    this.compF32[3] = fill;
    device.queue.writeBuffer(this.compParamsBuf, 0, this.compData);

    const encoder = device.createCommandEncoder();
    const groups = Math.ceil(this.w / 8);
    const rows = Math.ceil(this.h / 8);

    // 1) initialise stateA from content
    {
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.pipelines.init.pipeline);
      pass.setBindGroup(0, this.initBindGroup);
      pass.dispatchWorkgroups(groups, rows, 1);
      pass.end();
    }

    // 2) window warp passes, ping-ponging stateA/stateB
    let srcIsA = true;
    for (let k = 0; k < this.window; k++) {
      const src = srcIsA ? this.stateA : this.stateB;
      const dst = srcIsA ? this.stateB : this.stateA;
      const slot = (((flowBase + k) % this.window) + this.window) % this.window;
      const bindGroup = device.createBindGroup({
        layout: this.pipelines.warp.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: src } },
          { binding: 1, resource: { buffer: this.flowBufs[slot] } },
          { binding: 2, resource: { buffer: dst } },
          { binding: 3, resource: { buffer: this.warpParamsBuf } },
        ],
      });
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.pipelines.warp.pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(groups, rows, 1);
      pass.end();
      srcIsA = !srcIsA;
    }
    const finalState = srcIsA ? this.stateA : this.stateB;

    // 3) composite with frame / keep / fill
    {
      const bindGroup = device.createBindGroup({
        layout: this.pipelines.composite.pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: finalState } },
          { binding: 1, resource: { buffer: this.frameBuf } },
          { binding: 2, resource: { buffer: this.outBuf } },
          { binding: 3, resource: { buffer: this.compParamsBuf } },
        ],
      });
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.pipelines.composite.pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(groups, rows, 1);
      pass.end();
    }

    // 4) copy to mapped staging buffer
    encoder.copyBufferToBuffer(
      this.outBuf,
      0,
      this.stagingBuf,
      0,
      this.outBytes,
    );
    device.queue.submit([encoder.finish()]);

    const MAP_READ = (globalThis as AnyGpu).GPUMapMode.READ;
    await this.stagingBuf.mapAsync(MAP_READ, 0, this.outBytes);
    try {
      const view = new Uint32Array(
        this.stagingBuf.getMappedRange(0, this.outBytes),
      );
      return view.slice();
    } finally {
      this.stagingBuf.unmap();
    }
  }

  destroy() {
    const bufs = [
      this.contentBuf,
      this.frameBuf,
      this.outBuf,
      this.stagingBuf,
      this.stateA,
      this.stateB,
      this.dimsBuf,
      this.warpParamsBuf,
      this.compParamsBuf,
      ...this.flowBufs,
    ];
    for (const b of bufs) {
      try {
        b.destroy();
      } catch {
        /* ignore */
      }
    }
  }
}
