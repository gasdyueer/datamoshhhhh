import "./V3.css";

import {
  ALL_FORMATS,
  BlobSource,
  BufferSource,
  BufferTarget,
  CanvasSource,
  Conversion,
  ConversionCanceledError,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
  QUALITY_VERY_HIGH,
  UrlSource,
  VIDEO_CODECS,
  VideoCodec,
  VideoSampleSink,
} from "mediabunny";
import { useEffect, useRef, useState, VideoHTMLAttributes } from "react";

import { x } from "../scratch/lib";
import { checkFlowHealth, FlowHealth, runFlowDatamosh, uploadForFlow } from "./flowApi";
import { NumberInput } from "./NumberInput";

/*
TODO
Sounds
Handle file drop all over
*/

type Media = {
  name: string;
  file: File;
  url: string;
  poster: string;
  pkts: EncodedPacket[];
  isConverting: boolean;
  conversionProgress: number;
  conversionError: string;
  /** 导入阶段的中文提示，例如「排队中」「读取封面…」「提取帧数据…」 */
  stage: string;
  /** 是否已经轮到它开始处理（用于区分「排队中」和「真的在转码」） */
  started: boolean;
  /** 当前稿（已转成目标分辨率）的尺寸 */
  width: number;
  height: number;
  /** 源视频的显示尺寸（旋转已摆正），用来算等比例缩放 */
  nativeWidth: number;
  nativeHeight: number;
};

type Clip = {
  id: number;
  name: string;
  effect: "copy" | "glide" | "stretch" | "flow";
  from: number;
  to: number;
  rate: number;
  duration: number;
  warning: string;
  previewFrame: number;
  repeat: number;
  keepKeys: boolean;
  /** flow 效果：光流推移倍率 */
  flowScale?: number;
  /** flow 效果：扣掉镜头整体位移的强度（0..1，手持素材建议 1） */
  flowAnchor?: number;
  /** flow 效果：时窗深度（帧），越大内容被撕得越碎 */
  flowWindow?: number;
  /** flow 效果：后端算好后登记成的素材名，用于二次渲染时复用 */
  generatedName?: string;
};

/** 每个效果在界面上的说明：原理一句话 + 每个参数的含义 + 怎么调 */
const EFFECT_DOCS: Record<
  Clip["effect"],
  { summary: string; params: [string, string][]; tip: string }
> = {
  copy: {
    summary:
      "把选中的一段帧按原顺序搬进时间线，压缩数据原样复用。画质不掉、速度最快，也是唯一不产生形变的效果。",
    params: [
      ["从第 / 到第", "取 [从, 到) 这一段：到帧本身不包含在内。"],
    ],
    tip: "想给特效前后垫一段正常画面、或把几段素材拼起来时用它。开头没落在关键帧上会自动补最近的一个，代价是多出几帧。",
  },
  glide: {
    summary:
      "把同一帧反复输出，画面定住不动；但后续的运动包还在继续往上叠，冻结的画面会被一点点撑开、抹花 —— 最经典的 datamosh 味。",
    params: [
      ["第 N 帧", "冻结哪一帧，整段都从这一帧展开。"],
      ["重复 N 次", "冻结多少帧的时长。次数越多，后面被撕开的幅度越大。"],
    ],
    tip: "帧号挑「运动刚开始、画面还比较干净」的那一帧最明显。重复次数先给 30～60，太多会糊成一团色块。",
  },
  stretch: {
    summary:
      "靠抽帧、复帧改变播放速度，时间轴被拉长或压缩，画面出现拖影和跳帧。手法粗暴，但节奏感强。",
    params: [
      ["从第 / 到第", "参与变速的帧范围。"],
      [
        "变速倍率",
        "小于 1 放慢（每帧重复出现，0.5 = 每帧演两次）；大于 1 加速（中间帧被跳过）；等于 1 是原速。",
      ],
    ],
    tip: "0.3～0.6 慢放最容易出拖影；想要「卡带快进」的感觉就往 1.5～3 调。此效果会连带改变片段时长。",
  },
  flow: {
    summary:
      "在真实像素上算稠密光流，把起始帧顺着后续帧的运动往外推，空出来的地方由后面的画面补上。没有宏块伪影，是论文里那种「画面被撕开又自动愈合」的效果。需要先启动光流后端。",
    params: [
      ["从第 / 到第", "参与光流计算的帧范围。"],
      ["推移倍率", "放大光流的位移量。0.4～1.0 比较自然，越大撕得越开。"],
      [
        "锁定镜头",
        "扣掉整段镜头的刚性位移（手持抖动）。手持素材给 1，固定机位给 0。",
      ],
      ["时窗", "往后看多少帧来估计运动。1～2 稳定，3 以上内容会被撕得很碎。"],
    ],
    tip: "手持、走动素材效果最好：先把锁定镜头设为 1 扣掉抖动，再调推移倍率。改参数会重算，比较费时间，调好了一次渲染就行。",
  },
};

const moshers = {
  copy: (from: number, to: number) =>
    Array(to - from)
      .fill(null)
      .map((_, i) => from + i),
  glide: (at: number, duration: number) =>
    Array(duration)
      .fill(null)
      .map(() => at),
  stretch: (from: number, to: number, rate: number) => {
    const length = Math.floor((to - from) / rate);
    return Array(length)
      .fill(null)
      .map((_, i) => Math.floor(from + i * rate));
  },
};

/**
 * 取视频第一帧当封面。
 *
 * 老实现用 getSample(0)，取不到就 `for await` 遍历整条轨道且从不 break、也从不
 * close 解出来的 VideoSample —— 遇到首帧时间戳不为 0 的视频（手机拍摄、剪辑导出
 * 很常见）会一路解码整部片子，帧缓冲被占满后解码器直接停住，表现为「导入卡在 0%」。
 * 这里改成只取最早的一帧，取完立刻 close，并把封面缩到 480px 以内省内存。
 */
/**
 * 读一个视频的封面 + 原始显示尺寸（已按旋转元数据摆正）。
 * 原始尺寸用来算等比例缩放的预设：竖拍视频也能正确换算。
 */
const readVideoInfo = async (
  file: File,
): Promise<{ poster: string | null; nativeWidth: number; nativeHeight: number }> => {
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file),
  });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error("视频里没有视频轨道");
  const decodable = await track.canDecode();
  if (!decodable) throw new Error("浏览器无法解码这个视频");

  const [nativeWidth, nativeHeight] = await Promise.all([
    track.getDisplayWidth(),
    track.getDisplayHeight(),
  ]);

  const sink = new VideoSampleSink(track);

  // some videos don't start with a 0 timestamp
  const first = await track.getFirstTimestampOrNull();
  let sample = first === null ? null : await sink.getSample(first);
  if (!sample) {
    // 兜底：只拿第一帧就走，绝不遍历全片
    for await (const s of sink.samples()) {
      sample = s;
      break;
    }
  }
  if (!sample) return { poster: null, nativeWidth, nativeHeight };

  try {
    const longestEdge = Math.max(sample.codedWidth, sample.codedHeight);
    const scale = longestEdge > 480 ? 480 / longestEdge : 1;
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(sample.codedWidth * scale)),
      Math.max(1, Math.round(sample.codedHeight * scale)),
    );
    const ctx = x(canvas.getContext("2d"));
    sample.draw(ctx, 0, 0, canvas.width, canvas.height);
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return {
      poster: URL.createObjectURL(blob),
      nativeWidth,
      nativeHeight,
    };
  } finally {
    sample.close();
  }
};

/** 给可能卡住的读取步骤加上限，避免一个坏文件把整个导入队列堵死 */
const withTimeout = <T,>(promise: Promise<T>, ms: number, label: string) =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label}超时（${ms / 1000} 秒）`)), ms),
    ),
  ]);

// 1x1 粉色占位图，封面还没读出来时用
const PINK_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z/D/PwAG/gL+kr3ExQAAABBkZUJHRDI1N0RGRDMwMTRDOTQyNjg5W1gAAAAASUVORK5CYII=";

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|ts|mts|m2ts|flv|wmv|3gp|ogv)$/i;
const isVideoFile = (file: File) =>
  file.type.startsWith("video/") || VIDEO_EXT.test(file.name);

/** 所有片段共有的两个参数，单独放在最后，免得每个效果都重复一遍 */
const COMMON_PARAMS: [string, string][] = [
  ["整个片段重复", "把整段再播 N 次，等于连着复制 N 份到时间线。"],
  [
    "保留关键帧",
    "不勾：片段里的关键帧被丢掉，解码器只能拿前一帧硬凑，撕裂感最强（datamosh 就靠这个）。勾上：关键帧保留，画面更稳、形变更轻。",
  ],
];

/** 当前选中效果的文字说明：原理 → 每个参数的意思 → 怎么调 */
const EffectDoc = ({ effect }: { effect: Clip["effect"] }) => {
  const doc = EFFECT_DOCS[effect];
  return (
    <div className="effect-doc">
      <p className="effect-doc-summary">{doc.summary}</p>
      <dl className="effect-doc-params">
        {[...doc.params, ...COMMON_PARAMS].map(([name, meaning]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{meaning}</dd>
          </div>
        ))}
      </dl>
      <p className="effect-doc-tip">怎么调：{doc.tip}</p>
    </div>
  );
};

const TimedVideo = ({
  time,
  ...props
}: VideoHTMLAttributes<HTMLVideoElement> & { time: number }) => {
  const [elt, setElt] = useState(null as HTMLVideoElement | null);
  if (elt && !isNaN(time)) elt.currentTime = time;
  return <video {...props} ref={setElt} />;
};

export const V3 = () => {
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [importNotice, setImportNotice] = useState("");

  const [width, setWidth] = useState(1920);
  const [height, setHeight] = useState(1080);
  // 等比例缩放的预设输入：固定宽 / 固定高
  const [presetWidth, setPresetWidth] = useState(480);
  const [presetHeight, setPresetHeight] = useState(720);

  const [medias, setMedias] = useState<Media[]>([]);
  /**
   * medias 的实时镜像。
   *
   * 转换/导入都是异步的，回调里拿到的 medias 可能是旧的渲染闭包；旧代码靠
   * `medias.push()` 直接改数组来凑合，连续导入多个文件时仍会互相覆盖。
   * 这里统一用 ref 作为唯一真相，React 状态只负责渲染。
   */
  const mediasRef = useRef<Media[]>([]);
  /** 转换时用的目标分辨率（用户可能在转换过程中改设置） */
  const targetSize = useRef({ width, height });
  targetSize.current = { width, height };

  const commitMedias = (next: Media[]) => {
    mediasRef.current = next;
    setMedias(next);
  };
  const updateMedia = (name: string, patch: Partial<Media>) =>
    commitMedias(
      mediasRef.current.map((m) => (m.name === name ? { ...m, ...patch } : m)),
    );

  /** 逐个文件处理，避免多个 WebCodecs 编码器抢 GPU 导致整页卡死 */
  const importChain = useRef<Promise<unknown>>(Promise.resolve());
  const enqueue = (task: () => Promise<unknown>) => {
    const run = importChain.current.then(task);
    // 队列本身吞掉异常，一个文件失败不会把后面排队的全堵死；
    // 调用方仍可以 await 返回的 run 拿到自己的失败
    importChain.current = run.then(
      () => {},
      (e) => console.error(e),
    );
    return run;
  };
  const [decoderConfig, setDecoderConfig] = useState<VideoDecoderConfig | null>(
    null,
  );
  const [timeline, setTimeline] = useState<Clip[]>([]);
  const [videoSrc, setVideoSrc] = useState("");
  const [isRendering, setIsRendering] = useState(false);
  const [renderProgress, setRenderProgress] = useState(0);
  const pendingConversionCancels = useRef<Set<string>>(new Set());
  const [renderError, setRenderError] = useState("");
  const [nbSamples, setNbSamples] = useState(0);
  const [reEncodeCodec, setReEncodeCodec] = useState<VideoCodec>("avc");
  const [flowHealth, setFlowHealth] = useState<FlowHealth | null>(null);

  // 光流后端是可选的：没启动也不该影响原来的包重排功能
  useEffect(() => {
    let alive = true;
    checkFlowHealth().then((h) => {
      if (alive) setFlowHealth(h);
    });
    return () => {
      alive = false;
    };
  }, []);

  const keyframesAt = (pkts: EncodedPacket[]) =>
    pkts
      .map((pkt, i) => ({ pkt, i }))
      .filter(({ pkt }) => pkt.type === "key")
      .map(({ i }) => i);

  const uniqueMediaName = (base: string) => {
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    let name = base;
    let suffix = 1;
    // 重名时把序号插在扩展名前：a_1.mp4 而不是 a.mp4_1
    while (mediasRef.current.some((m) => m.name === name)) {
      name = `${stem}_${suffix}${ext}`;
      suffix++;
    }
    return name;
  };

  const createMedia = (file: File, name: string): Media => ({
    name,
    file,
    url: URL.createObjectURL(file),
    poster: PINK_PNG,
    pkts: [],
    isConverting: true,
    conversionProgress: 0,
    conversionError: "",
    stage: "排队中…",
    started: false,
    width: targetSize.current.width,
    height: targetSize.current.height,
    nativeWidth: 0,
    nativeHeight: 0,
  });

  /** 把一个或多个文件加进列表（可多选、可拖拽），真正的处理排队进行 */
  const importFiles = (files: FileList | File[] | null | undefined) => {
    const list = Array.from(files ?? []);
    if (list.length === 0) return;

    const videos = list.filter(isVideoFile);
    const skipped = list.length - videos.length;
    if (videos.length === 0) {
      setImportNotice(`只支持视频文件，已忽略 ${list.length} 个不是视频的文件`);
      return;
    }
    setImportNotice(skipped > 0 ? `已忽略 ${skipped} 个不是视频的文件` : "");

    for (const file of videos) {
      const name = uniqueMediaName(file.name);
      pendingConversionCancels.current.delete(name);
      const media = createMedia(file, name);
      commitMedias([...mediasRef.current, media]);
      enqueue(() => prepareMedia(media));
    }
  };

  // window 级拖拽回调是挂载时注册的，用 ref 保证拿到最新的导入函数
  const importFilesRef = useRef(importFiles);
  importFilesRef.current = importFiles;

  useEffect(() => {
    const hasFiles = (evt: DragEvent) =>
      !!evt.dataTransfer?.types.includes("Files");

    const onDragOver = (evt: DragEvent) => {
      if (hasFiles(evt)) evt.preventDefault();
    };
    const onDragEnter = (evt: DragEvent) => {
      if (hasFiles(evt)) setIsDragging(true);
    };
    const onDragLeave = (evt: DragEvent) => {
      // Only hide once the drag truly leaves the window, not just between child elements (which would otherwise cause flickering).
      if (evt.relatedTarget === null) setIsDragging(false);
    };
    const onDrop = (evt: DragEvent) => {
      evt.preventDefault();
      setIsDragging(false);
      // 直接处理拖进来的文件，不再借隐藏 input 中转：
      // 旧写法一改分辨率/一转码 input 就被禁用，拖进去的文件会被静默丢掉
      const files = evt.dataTransfer?.files;
      if (files && files.length > 0) importFilesRef.current(files);
    };

    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  /**
   * 把后端产出的 mp4 注册成一个普通素材。
   *
   * 不能直接把后端的包塞进输出流：ffmpeg(x264) 和浏览器 WebCodecs 编出来的
   * SPS/PPS 不同，而 mp4 一条轨道只能有一份 avcC，混流后解码器就按错的
   * 参数集还原，结果是整段黑屏（或彩色条纹）。
   *
   * 所以让这段视频走和用户上传素材完全相同的路径 —— convert() 会把它
   * 重新编码成 avc1.42c02a，和其余素材逐字节同源，后续拼接才安全。
   * 同时这也让二次渲染直接复用，不必重算。
   */
  const addMediaFromBlob = async (blob: Blob, baseName: string) => {
    const name = uniqueMediaName(baseName);
    const file = new File([blob], name, { type: "video/mp4" });
    const media = createMedia(file, name);
    commitMedias([...mediasRef.current, media]);
    await enqueue(() => prepareMedia(media));
    if (media.conversionError) throw new Error(media.conversionError);
    return name;
  };

  /**
   * 一个素材的完整准备流程：读封面 → 转码 → 提取帧数据。
   * 由 enqueue() 串行执行，任何一步卡住都只影响它自己，不会把整个页面拖死。
   */
  const prepareMedia = async (media: Media) => {
    if (pendingConversionCancels.current.has(media.name)) {
      pendingConversionCancels.current.delete(media.name);
      updateMedia(media.name, { isConverting: false, stage: "" });
      return;
    }

    updateMedia(media.name, {
      isConverting: true,
      stage: "读取封面…",
      started: true,
    });
    try {
      const info = await withTimeout(
        readVideoInfo(media.file),
        15000,
        "读取视频信息",
      );
      updateMedia(media.name, {
        poster: info.poster ?? media.poster,
        nativeWidth: info.nativeWidth,
        nativeHeight: info.nativeHeight,
      });
    } catch (e) {
      // 封面/尺寸读取失败不影响导入和导出，等比例缩放会退回 16:9
      console.warn("读取视频信息失败", e);
    }

    await convert(media);
  };

  const convert = async (media: Media) => {
    const { width: targetWidth, height: targetHeight } = targetSize.current;

    if (pendingConversionCancels.current.has(media.name)) {
      pendingConversionCancels.current.delete(media.name);
      updateMedia(media.name, {
        isConverting: false,
        conversionProgress: 0,
        stage: "",
      });
      return;
    }

    updateMedia(media.name, {
      isConverting: true,
      conversionProgress: 0,
      conversionError: "",
      stage: "转换编码…",
    });

    const finishCancel = () => {
      pendingConversionCancels.current.delete(media.name);
      updateMedia(media.name, {
        isConverting: false,
        conversionProgress: 0,
        stage: "",
      });
    };

    try {
      const convInput = new Input({
        formats: ALL_FORMATS,
        source: new BlobSource(media.file),
      });
      const convOutput = new Output({
        format: new Mp4OutputFormat(),
        target: new BufferTarget(),
      });
      const conversion = await Conversion.init({
        input: convInput,
        output: convOutput,
        // 只处理主视频轨：原来连音轨一起解，长视频光这一项就白烧很多时间
        tracks: "primary",
        audio: { discard: true },
        video: {
          width: targetWidth,
          height: targetHeight,
          fit: "cover",
          forceTranscode: true,
          codec: "avc",
          // Only works for a custom build of mediabunny, else is ignored and we hope for the best
          // avc1 = h264
          // 42 = baseline profile
          // c0 = constrained baseline
          // 2a = level 4.2 (max 522.240MBs, supports 60FPS HD)
          fullCodecString: "avc1.42c02a",
        } as any,
      });
      if (!conversion.isValid)
        throw new Error("无法转换为 baseline H.264（avc1.42c02a）。");

      let lastProgress = -1;
      conversion.onProgress = async (progress: number) => {
        if (pendingConversionCancels.current.has(media.name)) {
          await conversion.cancel();
          return;
        }
        // 进度事件很密集，只在变化 ≥1% 时更新状态，避免整页被重渲染拖住
        if (progress - lastProgress >= 0.01) {
          lastProgress = progress;
          updateMedia(media.name, {
            conversionProgress: Math.min(progress, 0.99),
          });
        }
      };
      try {
        await conversion.execute();
      } catch (e) {
        if (e instanceof ConversionCanceledError) {
          finishCancel();
          return;
        } else {
          throw e;
        }
      }

      updateMedia(media.name, {
        stage: "提取帧数据…",
        conversionProgress: 0.99,
      });

      const moshInput = new Input({
        formats: ALL_FORMATS,
        source: new BufferSource(x(convOutput.target.buffer)),
      });
      const track = x(await moshInput.getPrimaryVideoTrack());
      setDecoderConfig(x(await track.getDecoderConfig()));
      const sink = new EncodedPacketSink(track);
      const pkts: EncodedPacket[] = [];
      for await (const pkt of sink.packets()) {
        if (pendingConversionCancels.current.has(media.name)) {
          finishCancel();
          return;
        }
        pkts.push(pkt);
        // 长视频有几万个包，定期让出主线程，页面才不会在导入时僵住
        if (pkts.length % 500 === 0) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      updateMedia(media.name, {
        conversionProgress: 1,
        isConverting: false,
        pkts,
        width: targetWidth,
        height: targetHeight,
        stage: "",
      });
    } catch (e) {
      console.error(e);
      pendingConversionCancels.current.delete(media.name);
      updateMedia(media.name, {
        isConverting: false,
        conversionError: `${e} | 转换失败，换一个视频或换一个浏览器再试`,
        conversionProgress: 0,
        stage: "",
      });
    }
  };

  const onUpload = (
    evt: React.ChangeEvent<HTMLInputElement, HTMLInputElement>,
  ) => {
    // 同步把 FileList 复制成数组，再清空 input，
    // 这样转码期间还能继续选文件（选同一个文件也能再次触发 change）
    const files = evt.target.files;
    importFiles(files);
    evt.target.value = "";
  };

  /**
   * 把时间线上所有 flow 片段送去后端算好，登记成普通素材。
   *
   * 光流 datamosh 必须在真实像素上做（推移 + 洞穴填充），
   * 没法像 copy/glide 那样只靠重排 MPEG 包实现。
   * 算完的片段在这里转成一个普通素材（走 convert 统一编码），
   * 之后 render 就能把它当普通片段处理，不必再区分两套码流。
   */
  const precomputeFlowClips = async (): Promise<Record<number, string>> => {
    const out: Record<number, string> = {};
    const flowClips = timeline.filter((c) => c.effect === "flow");
    if (flowClips.length === 0) return out;

    const health = await checkFlowHealth();
    if (!health.ok) {
      throw new Error(
        `光流后端未启动（${health.error ?? "未知原因"}）。` +
          `请先双击「启动光流后端.bat」。`,
      );
    }

    // 浏览器里的文件后端读不到，先转交给它
    const paths: Record<string, string> = {};
    for (const clip of flowClips) {
      if (paths[clip.name]) continue;
      const media = mediasRef.current.find((m) => m.name === clip.name);
      if (!media) continue;
      paths[clip.name] = await uploadForFlow(media.file);
    }

    const fps = 30;
    let done = 0;
    for (const clip of flowClips) {
      // 已经算过且素材还在，直接用（改别的片段不必重算光流）
      const cached = clip.generatedName
        ? mediasRef.current.find((m) => m.name === clip.generatedName)
        : undefined;
      if (cached && cached.pkts.length > 0 && !cached.conversionError) {
        out[clip.id] = cached.name;
        done++;
        continue;
      }

      const media = mediasRef.current.find((m) => m.name === clip.name);
      if (!media) continue;
      const blob = await runFlowDatamosh({
        source: paths[clip.name],
        in_frame: clip.from,
        out_frame: clip.to,
        width: media.width,
        height: media.height,
        fps,
        warp_scale: clip.flowScale ?? 0.65,
        anchor: clip.flowAnchor ?? 1.0,
        window: clip.flowWindow ?? 2,
      });
      const base = clip.name.replace(/\.[^.]+$/, "");
      const generated = await addMediaFromBlob(
        blob,
        `${base}-光流${clip.from}-${clip.to}.mp4`,
      );
      clip.generatedName = generated;
      out[clip.id] = generated;
      done++;
      setRenderProgress((done / flowClips.length) * 0.5);
    }
    return out;
  };

  const render = async () => {
    if (!decoderConfig) return;
    setIsRendering(true);
    setRenderProgress(0);
    setVideoSrc("");
    setRenderError("");

    try {
      const flowPkts = await precomputeFlowClips();

      const pktsByName = {} as Record<string, EncodedPacket[]>;
      for (const media of mediasRef.current) {
        pktsByName[media.name] = media.pkts;
      }
      let nextTimestamp = 0;
      const repkts = timeline
        .flatMap((clip) =>
          Array(clip.repeat)
            .fill(null)
            .map(() => clip),
        )
        .map((clip, i) => {
          let sourceName = clip.name;
          let indices: number[] = [];

          if (clip.effect === "flow") {
            // flow 片段已经转成普通素材，等价于「整段复制」
            const generated = flowPkts[clip.id];
            const genMedia = generated
              ? mediasRef.current.find((m) => m.name === generated)
              : undefined;
            if (!genMedia) {
              throw new Error(`光流片段「${clip.name}」没有生成结果`);
            }
            sourceName = genMedia.name;
            indices = moshers.copy(0, genMedia.pkts.length);
          } else {
            switch (clip.effect) {
              case "copy":
                indices = moshers.copy(clip.from, clip.to);
                break;
              case "glide":
                indices = moshers.glide(clip.from, clip.duration);
                break;
              case "stretch":
                indices = moshers.stretch(clip.from, clip.to, clip.rate);
                break;
            }
          }

          // First clip should start on a keyframe. If not the case, add the closest one.
          if (i == 0 && clip.effect !== "flow") {
            const kfis = keyframesAt(pktsByName[sourceName]);
            if (!kfis.includes(indices[0])) {
              const kfi = kfis.filter((i) => i < indices[0]).slice(-1)[0] ?? 0;
              indices.unshift(kfi);
            }
          }
          return { clip, indices, sourceName };
        })
        .flatMap(({ clip, indices, sourceName }) =>
          indices.map((i) => ({ pkt: pktsByName[sourceName][i], clip })),
        )
        .filter(
          ({ pkt, clip }, i) => i == 0 || pkt.type == "delta" || clip.keepKeys,
        )
        .map(({ pkt, clip }) => {
          const rate = clip.effect === "stretch" ? clip.rate : 1;
          const duration = pkt.duration * rate;
          const timestamp = nextTimestamp;
          nextTimestamp += duration;
          return new EncodedPacket(pkt.data, pkt.type, timestamp, duration);
        });
      setNbSamples(repkts.length);

      console.log("displaying...");
      console.log(decoderConfig.codec); // wrong codec?...
      const source = new EncodedVideoPacketSource("avc");
      const output = new Output({
        target: new BufferTarget(),
        format: new Mp4OutputFormat(),
      });
      output.addVideoTrack(source);
      output.start();
      let i = 0;
      while (i < repkts.length) {
        const pkt = repkts[i];
        await source.add(pkt, { decoderConfig });
        setRenderProgress(i / repkts.length);
        if (i % 100 == 0) {
          await new Promise((r) => requestAnimationFrame(r));
        }
        i++;
      }
      await output.finalize();

      setIsRendering(false);
      setVideoSrc(
        URL.createObjectURL(
          new Blob([output.target.buffer!], { type: "video/mp4" }),
        ),
      );
    } catch (e) {
      console.error(e);
      setRenderError(`${e}`);
      setIsRendering(false);
      setRenderProgress(0);
      setVideoSrc("");
    }
  };

  const resize = async () => {
    const target = targetSize.current;
    // 一个接一个重转，避免同时开多个编码器把显卡/内存占满
    for (const media of [...mediasRef.current]) {
      if (media.width === target.width && media.height === target.height)
        continue;
      await enqueue(() => convert(media));
    }
  };

  const updateTimeline = () => {
    // fuck it. update everythang in place, but rebuild timeline on change time. also check for bounds and stuff.
    timeline.forEach((clip, i) => {
      const media = x(mediasRef.current.find((m) => m.name === clip.name));
      clip.from = Math.max(clip.from, 0);
      if (
        clip.effect === "copy" ||
        clip.effect === "stretch" ||
        clip.effect === "flow"
      ) {
        clip.from = Math.min(clip.from, media.pkts.length - 1);
        clip.to = Math.min(clip.to, media.pkts.length);
        clip.to = Math.max(clip.to, clip.from + 1);
      }

      clip.warning = "";
      // flow 片段会被整段重新编码，不依赖源关键帧，因此不需要这条提示
      if (
        clip.effect !== "flow" &&
        i == 0 &&
        media.pkts[clip.from]?.type !== "key"
      ) {
        clip.warning =
          "片段不是从关键帧开始的，会自动补上最近的关键帧。";
      }
    });
    setTimeline(timeline.map((clip) => ({ ...clip })));
  };

  const reEncode = async () => {
    setIsRendering(true);
    setRenderProgress(0);
    setVideoSrc("");
    setRenderError("");
    try {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = x(canvas.getContext("2d"));
      const source = new CanvasSource(canvas, {
        codec: reEncodeCodec,
        bitrate: QUALITY_VERY_HIGH,
      });
      const input = new Input({
        formats: ALL_FORMATS,
        source: new UrlSource(videoSrc),
      });
      const sink = new VideoSampleSink(x(await input.getPrimaryVideoTrack()));
      const output = new Output({
        format: new Mp4OutputFormat(),
        target: new BufferTarget(),
      });
      output.addVideoTrack(source);
      await output.start();
      let i = 0;
      for await (const sample of sink.samples()) {
        sample.draw(ctx, 0, 0, width, height);
        await source.add(sample.timestamp);
        sample.close();
        i++;
        setRenderProgress(i / nbSamples);
      }
      await output.finalize();
      setVideoSrc(URL.createObjectURL(new Blob([x(output.target.buffer)])));
    } catch (e) {
      console.error(e);
      setRenderError(`${e}`);
      setVideoSrc("");
    }
    setIsRendering(false);
    setRenderProgress(0);
  };

  const isMediaValid = (media: Media) =>
    !media.conversionError &&
    media.pkts.length &&
    media.width === width &&
    media.height === height;

  /**
   * 等比例缩放的基准比例：取第一个读到原始尺寸的素材。
   * 竖拍视频也能正确换算（getDisplayWidth/Height 已经按旋转摆正）。
   */
  const aspectSource = medias.find(
    (m) => m.nativeWidth > 0 && m.nativeHeight > 0,
  );
  const baseAspect = aspectSource
    ? aspectSource.nativeWidth / aspectSource.nativeHeight
    : width / height;

  // H.264 要求偶数边长，奇数宽高会编码失败，所以换算结果都对齐到偶数
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  /** 固定宽，按比例算高 */
  const fitWidth = (w: number) => {
    const nw = even(w);
    setWidth(nw);
    setHeight(even(nw / baseAspect));
  };
  /** 固定高，按比例算宽 */
  const fitHeight = (h: number) => {
    const nh = even(h);
    setHeight(nh);
    setWidth(even(nh * baseAspect));
  };

  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  const aspectLabel = (() => {
    if (!aspectSource) {
      const d = gcd(width, height) || 1;
      return `${width / d}:${height / d}（还没有素材，先按当前分辨率）`;
    }
    const d = gcd(aspectSource.nativeWidth, aspectSource.nativeHeight) || 1;
    return `${aspectSource.nativeWidth / d}:${aspectSource.nativeHeight / d}（取自 ${aspectSource.name}）`;
  })();

  return (
    <div className="v3">
      <section>
        <h1 className="section-heading">素材</h1>
        <div className="section-body">
          <div className="inline-space">
            <span>分辨率</span>
            <NumberInput value={width} onChange={setWidth} min={1} />
            x
            <NumberInput value={height} onChange={setHeight} min={1} />
            <button
              disabled={height === 480}
              title="固定高 480，按素材比例算宽"
              onClick={() => fitHeight(480)}
            >
              480p
            </button>
            <button
              disabled={height === 1080}
              title="固定高 1080，按素材比例算宽"
              onClick={() => fitHeight(1080)}
            >
              1080p
            </button>
            <button
              disabled={height === 2160}
              title="固定高 2160，按素材比例算宽"
              onClick={() => fitHeight(2160)}
            >
              4K
            </button>
            <button
              onClick={() => {
                setWidth(height);
                setHeight(width);
              }}
            >
              宽高互换
            </button>
          </div>

          <div className="inline-space">
            <span>等比例缩放</span>
            <span>固定宽</span>
            <NumberInput
              value={presetWidth}
              onChange={setPresetWidth}
              min={2}
              step={2}
            />
            <button
              title="宽度固定为这个值，高度按素材比例算"
              onClick={() => fitWidth(presetWidth)}
            >
              缩放
            </button>
            <span>固定高</span>
            <NumberInput
              value={presetHeight}
              onChange={setPresetHeight}
              min={2}
              step={2}
            />
            <button
              title="高度固定为这个值，宽度按素材比例算"
              onClick={() => fitHeight(presetHeight)}
            >
              缩放
            </button>
          </div>

          <div className="hint">
            当前素材比例 {aspectLabel}，目标 {width}×{height}。
            缩放只改目标尺寸，点「重新处理」才真的重转；整段按
            cover 铺满，比例不同的素材会被裁掉多出来的边。
          </div>

          <div className="inline-space">
            <span>按当前分辨率重新处理全部视频</span>
            <button
              onClick={resize}
              disabled={
                !medias.some(
                  (media) => media.width !== width || media.height !== height,
                )
              }
            >
              重新处理
            </button>
          </div>

          <div className="inline-space">
            <span>添加视频</span>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
            >
              选择文件
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="video/*"
              multiple
              onChange={onUpload}
              hidden
            />
          </div>

          {importNotice && <div className="text-warning">{importNotice}</div>}

          {medias.length == 0 && (
            <div className="text-info">
              还没有素材，点击上方按钮添加，或直接把视频拖进页面
            </div>
          )}
        </div>

        <div className="card-list">
          {medias.map((media) => (
            <div
              key={media.name}
              className={
                "card " +
                (media.isConverting
                  ? "is-busy"
                  : media.conversionError
                    ? "is-error"
                    : media.width !== width ||
                        media.height !== height ||
                        media.pkts.length === 0
                      ? "is-warning"
                      : "")
              }
            >
              <img
                src={media.poster}
                className="poster"
                style={{
                  aspectRatio: media.width / media.height,
                }}
              />
              <div>
                <div>{media.name}</div>
                {media.isConverting ? (
                  <>
                    <div style={{ display: "flex", gap: "8px" }}>
                      <progress value={media.conversionProgress} />
                      <span>
                        {media.stage || "正在处理…"}(
                        {(media.conversionProgress * 100).toFixed(0)}%)
                      </span>
                    </div>
                    <div>
                      <button
                        onClick={() => {
                          // 打上取消标记：正在转码的会在循环里退出，
                          // 还在排队的轮到自己时直接跳过
                          pendingConversionCancels.current.add(media.name);
                          if (!media.started) {
                            // 还没开始，先把界面上的进度条收掉，免得白等
                            updateMedia(media.name, {
                              isConverting: false,
                              conversionProgress: 0,
                              stage: "",
                            });
                          }
                        }}
                      >
                        取消提取
                      </button>
                    </div>
                  </>
                ) : media.conversionError ? (
                  <div className="text-error">{media.conversionError}</div>
                ) : media.pkts.length === 0 ? (
                  <>
                    <div className="text-warning">尚未提取帧数据</div>
                    <div>
                      <button
                        onClick={async () => {
                          // 清掉之前取消留下的标记，否则会立刻又退出
                          pendingConversionCancels.current.delete(media.name);
                          await enqueue(() => convert(media));
                        }}
                      >
                        提取帧数据
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="meta">{`${media.pkts.length} 帧 · ${(media.pkts.length * (media.pkts[0]?.duration ?? 0)).toFixed(2)} 秒`}</div>
                    <div className="meta">{`关键帧：${keyframesAt(media.pkts).join(", ")}`}</div>
                    <div className="inline-space">
                      <span>{`尺寸 ${media.width}x${media.height}`}</span>
                      {media.width === width && media.height == height ? (
                        <span className="text-success">匹配</span>
                      ) : (
                        <span className="text-warning">需重新处理</span>
                      )}
                    </div>
                  </>
                )}
              </div>
              <div className="card-actions">
                <button
                  onClick={() => {
                    // 正在转码也允许删：先登记取消，再从列表里拿掉
                    if (media.isConverting)
                      pendingConversionCancels.current.add(media.name);
                    setTimeline(
                      timeline.filter((clip) => clip.name !== media.name),
                    );
                    commitMedias(
                      mediasRef.current.filter((m) => m.name !== media.name),
                    );
                    URL.revokeObjectURL(media.url);
                    if (media.poster.startsWith("blob:"))
                      URL.revokeObjectURL(media.poster);
                  }}
                >
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h1 className="section-heading">时间线</h1>
        <div className="section-body">
          {medias.length === 0 && (
            <div className="text-info">请先添加素材，再创建时间线</div>
          )}
          {timeline.length === 0 && (
            <div className="text-info">时间线里还没有片段</div>
          )}
          {timeline.length > 0 && (
            <div className="clip-list">
              {timeline.map((clip, clipIndex) => {
                const media = medias.find((media) => media.name === clip.name)!;

                return (
                  <div
                    key={clip.id}
                    className={"card" + (clip.warning ? " is-warning" : "")}
                  >
                    <div className="clip-video">
                      <TimedVideo
                        src={media.url}
                        time={clip.previewFrame * media.pkts[0].duration}
                        style={{
                          aspectRatio: width / height,
                          objectFit: "cover",
                        }}
                      />
                      <input
                        type="range"
                        value={clip.from}
                        onChange={(evt) => {
                          clip.from = evt.target.valueAsNumber;
                          clip.previewFrame = clip.from;
                          updateTimeline();
                        }}
                        min={0}
                        max={media.pkts.length - 1}
                      />
                      {(clip.effect === "copy" ||
                        clip.effect === "stretch" ||
                        clip.effect === "flow") && (
                        <input
                          type="range"
                          value={clip.to}
                          onChange={(evt) => {
                            clip.to = evt.target.valueAsNumber;
                            clip.previewFrame = clip.to;
                            updateTimeline();
                          }}
                          min={0}
                          max={media.pkts.length - 1}
                        />
                      )}
                    </div>
                    <div className="clip-controls">
                      <div className="inline-space">
                        <span>素材</span>
                        <select
                          value={clip.name}
                          onChange={(evt) => {
                            clip.name = evt.target.value;
                            updateTimeline();
                          }}
                        >
                          {medias.filter(isMediaValid).map((media) => (
                            <option key={media.name} value={media.name}>
                              {media.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="inline-space">
                        <span>效果</span>
                        <select
                          value={clip.effect}
                          onChange={(evt) => {
                            clip.effect = evt.target.value as Clip["effect"];
                            updateTimeline();
                          }}
                        >
                          <option value={"copy"}>复制帧</option>
                          <option value={"glide"}>滞留帧</option>
                          <option value={"stretch"}>变速拉伸</option>
                          <option value={"flow"}>光流推移</option>
                        </select>
                      </div>
                      <EffectDoc effect={clip.effect} />
                      <div className="inline-space">
                        {clip.effect === "copy" && (
                          <>
                            <span>从第</span>
                            <NumberInput
                              value={clip.from}
                              onChange={(from) => {
                                clip.from = from;
                                clip.previewFrame = clip.from;
                                updateTimeline();
                              }}
                              max={media.pkts.length - 1}
                            />
                            <span>帧，到第</span>
                            <NumberInput
                              value={clip.to}
                              onChange={(to) => {
                                clip.to = to;
                                clip.previewFrame = clip.to;
                                updateTimeline();
                              }}
                              max={media.pkts.length - 1}
                            />
                            <span>帧</span>
                          </>
                        )}
                        {clip.effect === "glide" && (
                          <>
                            <span>第</span>
                            <NumberInput
                              value={clip.from}
                              onChange={(from) => {
                                clip.from = from;
                                clip.previewFrame = clip.from;
                                updateTimeline();
                              }}
                              max={media.pkts.length - 1}
                            />
                            <span>帧重复</span>
                            <NumberInput
                              value={clip.duration}
                              onChange={(duration) => {
                                clip.duration = duration;
                                updateTimeline();
                              }}
                            />
                            <span>次</span>
                          </>
                        )}
                        {clip.effect === "flow" && (
                          <>
                            <span>从第</span>
                            <NumberInput
                              value={clip.from}
                              onChange={(from) => {
                                clip.from = from;
                                clip.previewFrame = clip.from;
                                updateTimeline();
                              }}
                              max={media.pkts.length - 1}
                            />
                            <span>帧，到第</span>
                            <NumberInput
                              value={clip.to}
                              onChange={(to) => {
                                clip.to = to;
                                clip.previewFrame = clip.to;
                                updateTimeline();
                              }}
                              max={media.pkts.length - 1}
                            />
                            <span>帧</span>
                          </>
                        )}
                        {clip.effect === "stretch" && (
                          <>
                            <span>从第</span>
                            <NumberInput
                              value={clip.from}
                              onChange={(from) => {
                                clip.from = from;
                                clip.previewFrame = clip.from;
                                updateTimeline();
                              }}
                              max={media.pkts.length - 1}
                            />
                            <span>帧，到第</span>
                            <NumberInput
                              value={clip.to}
                              onChange={(to) => {
                                clip.to = to;
                                clip.previewFrame = clip.to;
                                updateTimeline();
                              }}
                              max={media.pkts.length - 1}
                            />
                            <span>帧，变速倍率</span>
                            <NumberInput
                              value={clip.rate}
                              onChange={(rate) => {
                                clip.rate = rate;
                                updateTimeline();
                              }}
                              step={0.01}
                              min={0.01}
                            />
                          </>
                        )}
                      </div>
                      {clip.effect === "flow" && (
                        <>
                          <div className="inline-space">
                            <span>推移倍率</span>
                            <NumberInput
                              value={clip.flowScale ?? 0.65}
                              onChange={(v) => {
                                clip.flowScale = v;
                                updateTimeline();
                              }}
                              step={0.05}
                              min={0}
                            />
                            <span>锁定镜头</span>
                            <NumberInput
                              value={clip.flowAnchor ?? 1}
                              onChange={(v) => {
                                clip.flowAnchor = v;
                                updateTimeline();
                              }}
                              step={0.1}
                              min={0}
                            />
                            <span>时窗</span>
                            <NumberInput
                              value={clip.flowWindow ?? 2}
                              onChange={(v) => {
                                clip.flowWindow = v;
                                updateTimeline();
                              }}
                              min={1}
                            />
                          </div>
                        </>
                      )}
                      <div className="inline-space">
                        <span>整个片段重复</span>
                        <NumberInput
                          value={clip.repeat}
                          onChange={(repeat) => {
                            clip.repeat = repeat;
                            updateTimeline();
                          }}
                          min={1}
                        />
                        <span>次</span>
                      </div>
                      <label className="inline-space">
                        <input
                          type="checkbox"
                          checked={clip.keepKeys}
                          onChange={(evt) => {
                            clip.keepKeys = evt.target.checked;
                            updateTimeline();
                          }}
                        />
                        <span>保留关键帧</span>
                      </label>
                      <div className="text-warning">{clip.warning}</div>
                    </div>
                    <div className="card-actions">
                      <button
                        onClick={() => {
                          timeline.splice(
                            clipIndex - 1,
                            2,
                            timeline[clipIndex],
                            timeline[clipIndex - 1],
                          );
                          updateTimeline();
                        }}
                        disabled={clipIndex === 0}
                      >
                        上移
                      </button>
                      <button
                        onClick={() => {
                          timeline.splice(clipIndex, 1);
                          updateTimeline();
                        }}
                      >
                        删除
                      </button>
                      <button
                        onClick={() => {
                          timeline.splice(
                            clipIndex,
                            2,
                            timeline[clipIndex + 1],
                            timeline[clipIndex],
                          );
                          updateTimeline();
                        }}
                        disabled={clipIndex === timeline.length - 1}
                      >
                        下移
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <div>
            {medias.length > 0 && medias.every(isMediaValid) && (
              <button
                onClick={() => {
                  setTimeline([
                    ...timeline,
                    {
                      id: Math.random(),
                      name: medias[0].name,
                      effect: "copy",
                      from: 0,
                      to: medias[0].pkts.length,
                      rate: 0.5,
                      duration: 100,
                      warning: "",
                      previewFrame: 0,
                      repeat: 1,
                      keepKeys: false,
                      flowScale: 0.65,
                      flowAnchor: 1,
                      flowWindow: 2,
                    },
                  ]);
                }}
              >
                添加片段
              </button>
            )}
          </div>
        </div>
      </section>

      <section>
        <h1 className="section-heading">导出</h1>

        <div className="section-body">
          <div className="inline-space">
            <button
              className="primary"
              title="把时间线渲染成一个可下载的 mp4 视频"
              onClick={render}
              disabled={
                isRendering ||
                timeline.length === 0 ||
                medias.some((m) => m.width !== width || m.height !== height)
              }
            >
              渲染视频
            </button>
            {videoSrc && (
              <>
                <button
                  title="重新编码输出，以避免兼容性问题与渲染错误"
                  onClick={reEncode}
                >
                  重新编码
                </button>
                <select
                  title="重新编码使用的编码器"
                  value={reEncodeCodec}
                  onChange={(evt) =>
                    setReEncodeCodec(evt.target.value as VideoCodec)
                  }
                >
                  {VIDEO_CODECS.map((codec) => (
                    <option key={codec} value={codec}>
                      {codec}
                    </option>
                  ))}
                </select>
              </>
            )}
            {timeline.length === 0 && (
              <span className="text-info">时间线为空</span>
            )}
            {medias.some((m) => m.width !== width || m.height !== height) && (
              <span className="text-warning">
                有素材的尺寸与导出分辨率不一致
              </span>
            )}
            {flowHealth && !flowHealth.ok && (
              <span className="text-warning">
                光流后端未启动（{flowHealth.error}）
              </span>
            )}
            {isRendering && (
              <>
                <progress value={renderProgress} />
                <span>正在渲染…({(renderProgress * 100).toFixed(0)}%)</span>
              </>
            )}
          </div>

          {videoSrc && (
            <>
              <div className="inline-space">
                <a
                  className="link-button primary"
                  href={videoSrc}
                  download={`Supermosh_${new Date().toLocaleDateString("sv")}_${new Date().toLocaleTimeString("sv").replaceAll(":", "-")}.mp4`}
                >
                  下载视频
                </a>
              </div>
              <video
                className="render-preview"
                src={videoSrc}
                controls
                autoPlay
                muted
                loop
              />
            </>
          )}

          {renderError && <div className="text-error">{renderError}</div>}
        </div>
      </section>
      {isDragging && (
        <div className="v3-drop-overlay">松开即可添加视频</div>
      )}
    </div>
  );
};
