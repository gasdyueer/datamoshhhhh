import type { EncodedPacket } from "mediabunny";

export type Effect = "copy" | "glide" | "stretch" | "flow";
export type SourceStatus =
  | "queued"
  | "converting"
  | "ready"
  | "error"
  | "unbound";

export type SourceFingerprint = {
  size: number;
  lastModified: number;
  mime: string;
  fps: number;
  durationSeconds: number;
};

export type SourceNode = {
  id: string;
  /** 唯一显示名（同名导入会自动加序号） */
  name: string;
  /** 原始文件名，用于刷新草稿后按文件名重新绑定 */
  originalName: string;
  file?: File;
  url: string;
  poster: string;
  pkts: EncodedPacket[];
  keyframes: number[];
  isConverting: boolean;
  conversionProgress: number;
  conversionError: string;
  conversionErrorDetail: string;
  stage: string;
  started: boolean;
  status: SourceStatus;
  frames: number;
  width: number;
  height: number;
  nativeWidth: number;
  nativeHeight: number;
  /** 光流中间产物，不计入素材库来源计数，也不写进草稿 */
  generated?: boolean;
  /** 从工程文件恢复/上次保存时留下的文件指纹，用于重新绑定参考 */
  fingerprint?: SourceFingerprint;
};

export type FlowCache = {
  signature: string;
  generatedId: string;
};

export type ClipNode = {
  id: string;
  mediaId: string;
  effect: Effect;
  from: number;
  to: number;
  rate: number;
  duration: number;
  flowScale: number;
  flowAnchor: number;
  flowWindow: number;
  repeat: number;
  keepKeys: boolean;
  /** 倒放：仍选源素材同一段 [from, to)，但输出顺序为 to-1 → from */
  reverse: boolean;
  flowCache?: FlowCache;
};

export type OutputResult = {
  version: number;
  seconds: number;
  frames: number;
  width: number;
  height: number;
  clipCount: number;
  signature: string;
  url: string;
  createdAt: number;
  /** 刷新后 blob 文件无法恢复，只保留元数据 */
  restoredNoFile?: boolean;
};

export type OutputNode = {
  status: "idle" | "rendering" | "done" | "cancelled" | "error";
  progress: number;
  stage: string;
  stageKind: "flow" | "write" | "";
  usedFlow: boolean;
  cancelling: boolean;
  result: OutputResult | null;
  error: string;
  errorDetail: string;
  reencoding: boolean;
  reencodeProgress: number;
  reencodeError: string;
  reencodeErrorDetail: string;
};

export type SelectedId = string | "output" | null;

export const EFFECT_ORDER: Effect[] = ["copy", "glide", "stretch", "flow"];

export type EffectDoc = {
  name: string;
  short: string;
  summary: string;
  params: [string, string][];
  tip: string;
};

export const EFFECTS: Record<Effect, EffectDoc> = {
  copy: {
    name: "复制帧",
    short: "把选中的一段帧按原顺序搬进成片，画质不掉，是唯一不产生形变的效果。",
    summary:
      "把选中的一段帧按原顺序搬进成片，压缩数据原样复用。画质不掉、速度最快，也是唯一不产生形变的效果。",
    params: [
      ["起点 / 终点", "取 [起点, 终点) 这一段：终点帧本身不包含在内。"],
    ],
    tip: "想给特效前后垫一段正常画面、或把几段素材拼起来时用它。开头没落在关键帧上会自动补最近的一个，代价是多出几帧。",
  },
  glide: {
    name: "滞留帧",
    short: "冻结同一帧，让后续运动继续往上叠，画面被一点点撑开、抹花。",
    summary:
      "把同一帧反复输出，画面定住不动；但后续的运动包还在继续往上叠，冻结的画面会被一点点撑开、抹花 —— 最经典的 datamosh 味。",
    params: [
      ["冻结帧", "冻结哪一帧，整段都从这一帧展开。"],
      ["冻结帧数", "冻结多少帧的时长。次数越多，后面被撕开的幅度越大。"],
    ],
    tip: "帧号挑「运动刚开始、画面还比较干净」的那一帧最明显。冻结帧数先给 30～60，太多会糊成一团色块。",
  },
  stretch: {
    name: "变速拉伸",
    short: "靠抽帧、复帧改变播放速度，出现拖影和跳帧，节奏感强。",
    summary:
      "靠抽帧、复帧改变播放速度，时间轴被拉长或压缩，画面出现拖影和跳帧。手法粗暴，但节奏感强。",
    params: [
      ["起点 / 终点", "参与变速的帧范围 [起点, 终点)。"],
      [
        "变速倍率",
        "小于 1 放慢（每帧重复出现，0.5 = 每帧演两次）；大于 1 加速（中间帧被跳过）；等于 1 是原速。",
      ],
    ],
    tip: "0.3～0.6 慢放最容易出拖影；想要「卡带快进」的感觉就往 1.5～3 调。此效果会连带改变片段时长。",
  },
  flow: {
    name: "光流推移",
    short: "在浏览器里用 WebGPU 算真实稠密光流，把起始帧顺着运动往外推。",
    summary:
      "在浏览器里用 WebGPU 算真实稠密光流，把起始帧顺着后续帧的运动往外推，空出来的地方由后面的画面补上。没有宏块伪影，是论文里那种「画面被撕开又自动愈合」的效果。完全在浏览器本地运行，首次渲染时会加载约 22MB 的光流模型。",
    params: [
      ["起点 / 终点", "参与光流计算的帧范围 [起点, 终点)。"],
      ["推移倍率", "放大光流的位移量。0.4～1.0 比较自然，越大撕得越开。"],
      [
        "锁定镜头",
        "扣掉整段镜头的刚性位移（手持抖动）。手持素材给 1，固定机位给 0。",
      ],
      ["时窗", "往后看多少帧来估计运动。1～2 稳定，3 以上内容会被撕得很碎。"],
    ],
    tip: "手持、走动素材效果最好：先把锁定镜头设为 1 扣掉抖动，再调推移倍率。改参数会重算，首次还会加载模型，调好了一次渲染就行。",
  },
};

export const COMMON_DOCS: [string, string][] = [
  ["整个片段重复", "把整段再播 N 次，等于连着复制 N 份到成片（1–10）。"],
  [
    "倒放",
    "仍选取源素材同一段 [起点, 终点)，但按倒序输出：成片第一帧是源第「终点−1」帧，最后一帧是源第「起点」帧。",
  ],
  [
    "保留关键帧",
    "不勾：片段里的关键帧被丢掉，撕裂感最强（datamosh 就靠这个）。勾上：关键帧保留，画面更稳、形变更轻。",
  ],
];

export const RESOLUTIONS = [
  { value: "1920x1080", w: 1920, h: 1080, label: "1920×1080 · 16:9（默认）" },
  { value: "854x480", w: 854, h: 480, label: "854×480 · 480p 省内存" },
  { value: "1080x1920", w: 1080, h: 1920, label: "1080×1920 · 9:16 竖屏" },
];

export const DRAFT_KEY = "datamoshhhhh:v3:draft:v1";
export const DEFAULT_PROJECT_NAME = "未命名工程";

export const clamp = (v: number, min: number, max: number) =>
  Math.min(max, Math.max(min, v));

/** H.264 要求偶数边长，奇数宽高会编码失败 */
export const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export const formatSeconds = (seconds: number) =>
  (Number.isFinite(seconds) ? seconds : 0).toFixed(2);

export const formatFieldValue = (field: string, v: number) => {
  if (field === "rate" || field === "flowScale" || field === "flowAnchor") {
    const n = Number(v);
    if (!Number.isFinite(n)) return "0";
    return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, "");
  }
  return String(v);
};

let idCounter = 1;
export const newId = (prefix: string) => {
  const n = idCounter++;
  return `${prefix}_${Date.now().toString(36)}_${n.toString(36)}`;
};

export const moshers = {
  /** reverse=true 时输出源帧 to-1 → from（仍是同一段半开区间 [from, to)） */
  copy: (from: number, to: number, reverse = false) => {
    const n = Math.max(0, to - from);
    return Array.from({ length: n }, (_, i) =>
      reverse ? to - 1 - i : from + i,
    );
  },
  glide: (at: number, duration: number) => {
    const n = Math.max(0, duration);
    return Array.from({ length: n }, () => at);
  },
  /** reverse=true 时先取逆序帧序列 R[j]=to-1-j，再按原算法取 floor(i*rate) */
  stretch: (from: number, to: number, rate: number, reverse = false) => {
    // 区间是半开 [from, to)。极端参数（1 帧 + 高倍率）时 floor 会得到 0，
    // 至少保留 1 帧，避免片段凭空消失；正常参数下与原实现逐帧一致。
    const length = Math.max(1, Math.floor((to - from) / rate));
    return Array.from({ length }, (_, i) =>
      reverse
        ? to - 1 - Math.floor(i * rate)
        : Math.floor(from + i * rate),
    );
  },
};

export const defaultClip = (
  source: Pick<SourceNode, "id" | "frames">,
): ClipNode => {
  const frames = Math.max(1, source.frames || 1);
  return {
    id: newId("c"),
    mediaId: source.id,
    effect: "copy",
    from: 0,
    to: frames,
    rate: 0.5,
    duration: 45,
    flowScale: 0.65,
    flowAnchor: 1,
    flowWindow: 2,
    repeat: 1,
    keepKeys: false,
    reverse: false,
  };
};

/** 把片段参数夹回当前素材允许的范围（to 为半开区间，上限 = frames） */
export const normalizeClip = (clip: ClipNode, framesRaw: number): ClipNode => {
  const frames = Math.max(1, Math.round(framesRaw || 1));
  const from = clamp(Math.round(clip.from), 0, frames - 1);
  const to = clamp(Math.round(clip.to), from + 1, frames);
  const rate = clamp(Number(clip.rate) || 0.5, 0.1, 4);
  const duration = clamp(Math.round(clip.duration || 45), 1, 300);
  const flowScale = clamp(Number(clip.flowScale ?? 0.65), 0, 2);
  const flowAnchor = clamp(Number(clip.flowAnchor ?? 1), 0, 1);
  const flowWindow = clamp(Math.round(clip.flowWindow ?? 2), 1, 6);
  const repeat = clamp(Math.round(clip.repeat || 1), 1, 10);
  const reverse = clip.reverse === true;
  const same =
    from === clip.from &&
    to === clip.to &&
    rate === clip.rate &&
    duration === clip.duration &&
    flowScale === clip.flowScale &&
    flowAnchor === clip.flowAnchor &&
    flowWindow === clip.flowWindow &&
    repeat === clip.repeat &&
    reverse === clip.reverse;
  return same
    ? clip
    : {
        ...clip,
        from,
        to,
        rate,
        duration,
        flowScale,
        flowAnchor,
        flowWindow,
        repeat,
        reverse,
      };
};

export const normalizeClipsForSources = (
  clips: ClipNode[],
  sources: SourceNode[],
) => {
  const framesById = new Map(sources.map((s) => [s.id, s.frames]));
  let changed = false;
  const next = clips.map((clip) => {
    const frames = framesById.get(clip.mediaId) ?? 1;
    const normalized = normalizeClip(clip, frames);
    if (normalized !== clip) changed = true;
    return normalized;
  });
  return changed ? next : clips;
};

export const clipBaseFrames = (clip: ClipNode) => {
  switch (clip.effect) {
    case "copy":
      return Math.max(1, clip.to - clip.from);
    case "glide":
      return Math.max(1, clip.duration);
    case "stretch":
      return Math.max(1, Math.floor((clip.to - clip.from) / clip.rate));
    case "flow":
      return Math.max(1, clip.to - clip.from);
  }
};

export type ClipStats = {
  baseFrames: number;
  totalFrames: number;
  baseSeconds: number;
  seconds: number;
};

/**
 * 估算片段时长：帧数按真实 moshers 规则计算；秒数按素材包时长估算，
 * 未绑定素材时按 30fps 估算。界面显示都带「约」。
 */
export const clipStats = (
  clip: ClipNode,
  source?: Pick<SourceNode, "pkts" | "frames">,
): ClipStats => {
  const repeat = Math.max(1, Math.round(clip.repeat || 1));
  const baseFrames = clipBaseFrames(clip);
  const pkts = source?.pkts ?? [];
  const avgDur = pkts[0]?.duration && pkts[0].duration > 0 ? pkts[0].duration : 1 / 30;
  const durAt = (idx: number) => {
    const d = pkts[idx]?.duration;
    return d && d > 0 ? d : avgDur;
  };

  let baseSeconds = 0;
  if (clip.effect === "copy") {
    if (pkts.length > 0) {
      const end = Math.min(clip.to, pkts.length);
      for (let i = Math.max(0, clip.from); i < end; i++) baseSeconds += durAt(i);
    }
    if (!(baseSeconds > 0)) baseSeconds = baseFrames * avgDur;
  } else if (clip.effect === "glide") {
    baseSeconds = baseFrames * durAt(clip.from);
  } else if (clip.effect === "stretch") {
    const indices = moshers.stretch(
      clip.from,
      clip.to,
      clip.rate,
      clip.reverse === true,
    );
    if (pkts.length > 0) {
      for (const idx of indices) {
        if (idx >= 0 && idx < pkts.length) baseSeconds += durAt(idx) * clip.rate;
      }
    }
    if (!(baseSeconds > 0)) baseSeconds = baseFrames * avgDur * clip.rate;
  } else {
    // 光流后端固定按 30fps 生成
    baseSeconds = baseFrames / 30;
  }
  if (!(baseSeconds > 0)) baseSeconds = baseFrames / 30;

  return {
    baseFrames,
    totalFrames: baseFrames * repeat,
    baseSeconds,
    seconds: baseSeconds * repeat,
  };
};

export const totalStats = (
  clips: ClipNode[],
  sources: Pick<SourceNode, "id" | "pkts" | "frames">[],
) => {
  const byId = new Map(sources.map((s) => [s.id, s]));
  let frames = 0;
  let seconds = 0;
  for (const clip of clips) {
    const s = clipStats(clip, byId.get(clip.mediaId));
    frames += s.totalFrames;
    seconds += s.seconds;
  }
  return { frames, seconds };
};

export const timelineSignature = (
  width: number,
  height: number,
  clips: ClipNode[],
) =>
  JSON.stringify({
    w: width,
    h: height,
    clips: clips.map((c) => [
      c.mediaId,
      c.effect,
      c.from,
      c.to,
      c.rate,
      c.duration,
      c.repeat,
      c.keepKeys,
      c.reverse === true,
      c.flowScale,
      c.flowAnchor,
      c.flowWindow,
    ]),
  });

export const flowSignature = (
  clip: ClipNode,
  source: SourceNode,
  width: number,
  height: number,
) =>
  JSON.stringify({
    sid: source.id,
    name: source.file?.name ?? source.name,
    size: source.file?.size ?? 0,
    mtime: source.file?.lastModified ?? 0,
    from: clip.from,
    to: clip.to,
    reverse: clip.reverse === true,
    width,
    height,
    fps: 30,
    flowScale: clip.flowScale,
    flowAnchor: clip.flowAnchor,
    flowWindow: clip.flowWindow,
  });

/** 去掉 Error: 前缀、压缩技术细节里的裸 HTTP 502 */
export const sanitizeDetail = (raw: unknown) => {
  let text = raw instanceof Error ? raw.message : String(raw ?? "");
  text = text.replace(/^(Error|TypeError|DOMException):\s*/i, "");
  text = text.replace(/HTTP (5\d\d)/g, "$1（模型或静态资源加载失败）");
  text = text.replace(/Failed to fetch/gi, "网络请求失败（请检查静态资源是否可访问）");
  return text.slice(0, 300);
};

export const errorMessageOf = (raw: unknown) => {
  if (raw instanceof Error) {
    const m = raw.message.replace(/^(Error|TypeError|DOMException):\s*/i, "");
    if (m) return m;
  }
  return "发生了未知错误";
};
