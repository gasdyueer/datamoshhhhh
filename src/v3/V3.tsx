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
  VideoCodec,
  VideoSampleSink,
} from "mediabunny";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";

import { x } from "../scratch/lib";
import { ClipNodeCard, type ParamKey } from "./ClipNodeCard";
import {
  checkFlowHealth,
  FlowHealth,
  FlowRequestError,
  getFlowHealth,
  isAbortError,
  runFlowDatamoshLocal,
} from "./flow/engine";
import { clearDraftStorage, readDraft, writeDraftAtomic } from "./draftStorage";
import { Inspector } from "./Inspector";
import {
  clamp,
  DEFAULT_PROJECT_NAME,
  defaultClip,
  errorMessageOf,
  even,
  flowSignature,
  formatSeconds,
  moshers,
  newId,
  normalizeClip,
  normalizeClipsForSources,
  sanitizeDetail,
  type ClipNode,
  type Effect,
  type OutputNode,
  type OutputResult,
  type SelectedId,
  type SourceNode,
  timelineSignature,
} from "./model";
import { OutputNode as OutputNodeView } from "./OutputNode";
import {
  isProjectFileName,
  openProjectWithPicker,
  readAndParseProjectFile,
  saveProjectWithFileSystem,
  type FsFileHandle,
} from "./projectIo";
import {
  projectErrorText,
  projectSignature,
  type ProjectSerializeInput,
  type ProjectSource,
  type ProjectState,
} from "./projectFile";
import { SourceShelf } from "./SourceShelf";

const PINK_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z/D/PwAG/gL+kr3ExQAAABBkZUJHRDI1N0RGRDMwMTRDOTQyNjg5W1gAAAAASUVORK5CYII=";

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|ts|mts|m2ts|flv|wmv|3gp|ogv)$/i;
const isVideoFile = (file: File) =>
  file.type.startsWith("video/") || VIDEO_EXT.test(file.name);

type DragOverKind = "video" | "project" | "mixed" | "any";

// WebView2 / Chrome / Firefox 对拖拽文件的 dataTransfer 表现略有差异：
// 有的只在 types 里放 "Files"，有的 items 里有 kind=file 但 types 为空，
// 统一做兼容判断，避免 dragover 没 preventDefault 导致浏览器直接打开文件。
const dataTransferTypes = (dt: DataTransfer | null): string[] => {
  if (!dt) return [];
  try {
    return Array.from(dt.types ?? []);
  } catch {
    return [];
  }
};

const dataTransferHasFiles = (dt: DataTransfer | null): boolean => {
  if (!dt) return false;
  try {
    if (dt.files && dt.files.length > 0) return true;
  } catch {
    /* ignore */
  }
  const types = dataTransferTypes(dt).map((t) => t.toLowerCase());
  if (
    types.includes("files") ||
    types.includes("application/x-moz-file")
  ) {
    return true;
  }
  const items = dt.items;
  if (items) {
    for (let i = 0; i < items.length; i++) {
      try {
        if (items[i]?.kind === "file") return true;
      } catch {
        /* ignore */
      }
    }
  }
  return false;
};

const filesFromDataTransfer = (dt: DataTransfer | null): File[] => {
  if (!dt) return [];
  let files: File[] = [];
  try {
    files = dt.files ? Array.from(dt.files) : [];
  } catch {
    files = [];
  }
  if (files.length > 0) return files;
  const out: File[] = [];
  const items = dt.items;
  if (items) {
    for (let i = 0; i < items.length; i++) {
      try {
        const item = items[i];
        if (item?.kind === "file") {
          const file = item.getAsFile();
          if (file) out.push(file);
        }
      } catch {
        /* ignore */
      }
    }
  }
  return out;
};

const dragKindOf = (dt: DataTransfer | null): DragOverKind => {
  const types = dataTransferTypes(dt).map((t) => t.toLowerCase());
  let hasVideo = types.some((t) => t.startsWith("video/"));
  let hasProject =
    types.includes("application/json") || types.includes("text/json");
  const items = dt?.items;
  if (items) {
    for (let i = 0; i < items.length; i++) {
      try {
        const item = items[i];
        if (!item || item.kind !== "file") continue;
        const mime = (item.type || "").toLowerCase();
        if (mime.startsWith("video/")) hasVideo = true;
        if (mime === "application/json" || mime === "text/json")
          hasProject = true;
      } catch {
        /* ignore */
      }
    }
  }
  if (hasVideo && hasProject) return "mixed";
  if (hasProject) return "project";
  if (hasVideo) return "video";
  return "any";
};

const dropHintOf = (kind: DragOverKind) => {
  if (kind === "project") return "松开即可打开工程文件";
  if (kind === "video") return "松开即可导入视频";
  if (kind === "mixed") return "松开即可导入视频并打开工程文件";
  return "松开即可导入视频 / 打开工程文件";
};

const keyframesAt = (pkts: EncodedPacket[]) =>
  pkts
    .map((pkt, i) => ({ pkt, i }))
    .filter(({ pkt }) => pkt.type === "key")
    .map(({ i }) => i);

const makeEmptyOutput = (): OutputNode => ({
  status: "idle",
  progress: 0,
  stage: "",
  stageKind: "",
  usedFlow: false,
  cancelling: false,
  result: null,
  error: "",
  errorDetail: "",
  reencoding: false,
  reencodeProgress: 0,
  reencodeError: "",
  reencodeErrorDetail: "",
});

const sourceFromProject = (source: ProjectSource): SourceNode => ({
  id: source.id,
  name: source.name,
  originalName: source.originalName,
  file: undefined,
  url: "",
  poster: PINK_PNG,
  pkts: [],
  keyframes: [],
  isConverting: false,
  conversionProgress: 0,
  conversionError: "",
  conversionErrorDetail: "",
  stage: "",
  started: false,
  status: "unbound",
  frames: source.frames,
  width: source.width,
  height: source.height,
  nativeWidth: source.nativeWidth,
  nativeHeight: source.nativeHeight,
  fingerprint: {
    size: source.fileSize,
    lastModified: source.lastModified,
    mime: source.mime,
    fps: source.fps,
    durationSeconds: source.durationSeconds,
  },
});

const outputResultFromProject = (
  state: ProjectState,
  clipCount: number,
): OutputResult | null => {
  const lr = state.lastRender;
  if (!lr) return null;
  return {
    version: lr.version,
    seconds: lr.seconds,
    frames: lr.frames,
    width: lr.width || state.width,
    height: lr.height || state.height,
    clipCount: lr.clipCount || clipCount,
    signature: lr.signature,
    url: "",
    createdAt: lr.createdAt || Date.now(),
    restoredNoFile: true,
  };
};

const withTimeout = <T,>(promise: Promise<T>, ms: number, label: string) =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${label}超时（${ms / 1000} 秒）`)),
        ms,
      ),
    ),
  ]);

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
  const first = await track.getFirstTimestampOrNull();
  let sample = first === null ? null : await sink.getSample(first);
  if (!sample) {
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

const friendlyConversionError = (e: unknown) => {
  const raw = errorMessageOf(e);
  if (/没有视频轨道/.test(raw)) return "这个文件里没有视频轨道，换一个视频试试。";
  if (/unsupported|unrecognizable|format/i.test(raw))
    return "无法识别这个视频文件：文件可能已损坏，或不是浏览器支持的格式。";
  if (/无法解码/.test(raw))
    return "无法解码这个视频：文件可能已损坏，或不是浏览器支持的格式。";
  if (/超时/.test(raw)) return "读取视频超时，文件可能损坏或过大，请重试。";
  if (/无法转换|baseline|avc1/.test(raw))
    return "无法转换为浏览器可用的 H.264 编码，换一个视频或换一个浏览器再试。";
  if (/帧数据/.test(raw)) return "没有从视频里读到可用的帧数据，换一个视频试试。";
  return "转换失败：换一个视频或换一个浏览器再试。";
};

type DraftNotice =
  | {
      kind: "restored";
      sourceCount: number;
      clipCount: number;
      migratedFrom?: number;
      fromBackup?: boolean;
      backupReason?: string;
    }
  | {
      kind: "opened";
      projectName: string;
      sourceCount: number;
      clipCount: number;
      migratedFrom?: number;
      fileName?: string;
      warningCount?: number;
    }
  | { kind: "corrupt"; message?: string };

type InitialState = {
  projectName: string;
  cleanSignature: string | null;
  width: number;
  height: number;
  sources: SourceNode[];
  clips: ClipNode[];
  selectedId: SelectedId;
  output: OutputNode;
  notice: DraftNotice | null;
  savedAtLabel: string;
};

const loadInitialState = (): InitialState => {
  const base: InitialState = {
    projectName: DEFAULT_PROJECT_NAME,
    cleanSignature: null,
    width: 1920,
    height: 1080,
    sources: [],
    clips: [],
    selectedId: null,
    output: makeEmptyOutput(),
    notice: null,
    savedAtLabel: "",
  };
  const read = readDraft();
  if (read.status === "empty") return base;
  if (read.status === "corrupt") {
    return {
      ...base,
      notice: { kind: "corrupt", message: read.error.message },
    };
  }

  const state = read.state;
  const sources = state.sources.map(sourceFromProject);
  const clips: ClipNode[] = state.clips.map((c) => ({ ...c }));
  const output = makeEmptyOutput();
  const result = outputResultFromProject(state, clips.length);
  output.result = result;
  const hasRestoredContent =
    sources.length > 0 || clips.length > 0 || result !== null;
  const notice: DraftNotice | null = hasRestoredContent
    ? {
        kind: "restored",
        sourceCount: sources.length,
        clipCount: clips.length,
        ...(read.migratedFrom !== undefined
          ? { migratedFrom: read.migratedFrom }
          : {}),
        ...(read.status === "recovered-backup"
          ? {
              fromBackup: true,
              backupReason: read.currentError.message,
            }
          : {}),
      }
    : null;

  return {
    projectName: state.name,
    // 草稿不是工程文件；恢复出来的内容仍标记为“未保存到文件”
    cleanSignature: null,
    width: state.width,
    height: state.height,
    sources,
    clips,
    selectedId: state.selectedId,
    output,
    notice,
    savedAtLabel: "",
  };
};

type RenderRun = {
  cancelled: boolean;
  abort: AbortController;
  activeGeneratedId?: string;
};

type ModalState = {
  title: string;
  body: string;
  confirmText: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel?: () => void;
};

let toastSeq = 1;

export const V3 = () => {
  const initialRef = useRef<InitialState | null>(null);
  if (!initialRef.current) initialRef.current = loadInitialState();
  const init = initialRef.current;

  const [projectName, setProjectName] = useState(init.projectName);
  const [cleanSignature, setCleanSignature] = useState<string | null>(
    init.cleanSignature,
  );
  const [projectBanner, setProjectBanner] = useState<{
    kind: "info" | "error";
    message: string;
    code?: string;
    path?: string;
  } | null>(null);
  const [width, setWidth] = useState(init.width);
  const [height, setHeight] = useState(init.height);
  const [sources, setSources] = useState<SourceNode[]>(init.sources);
  const [clips, setClips] = useState<ClipNode[]>(init.clips);
  const [selectedId, setSelectedId] = useState<SelectedId>(init.selectedId);
  const [output, setOutput] = useState<OutputNode>(init.output);
  const [flowHealth, setFlowHealth] = useState<FlowHealth | null>(null);
  const [flowChecking, setFlowChecking] = useState(false);
  const [flowOpen, setFlowOpen] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState(init.savedAtLabel);
  const [draftNotice, setDraftNotice] = useState<DraftNotice | null>(
    init.notice,
  );
  const [importNotice, setImportNotice] = useState("");
  const [dragKind, setDragKind] = useState<DragOverKind | null>(null);
  const [resizing, setResizing] = useState({
    active: false,
    done: 0,
    total: 0,
  });
  const [reEncodeCodec, setReEncodeCodec] = useState<VideoCodec>("avc");
  const [modal, setModal] = useState<ModalState | null>(null);
  const [toasts, setToasts] = useState<Array<{ id: number; msg: string }>>([]);

  const sourcesRef = useRef(sources);
  const clipsRef = useRef(clips);
  const widthRef = useRef(width);
  const heightRef = useRef(height);
  const selectedIdRef = useRef(selectedId);
  const outputRef = useRef(output);
  const projectNameRef = useRef(projectName);
  const cleanSignatureRef = useRef(cleanSignature);
  sourcesRef.current = sources;
  clipsRef.current = clips;
  widthRef.current = width;
  heightRef.current = height;
  selectedIdRef.current = selectedId;
  outputRef.current = output;
  projectNameRef.current = projectName;
  cleanSignatureRef.current = cleanSignature;
  const targetSizeRef = useRef({ width, height });
  targetSizeRef.current = { width, height };

  const mountedRef = useRef(true);
  const flowCheckingRef = useRef(false);
  const flowWrapRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const rebindInputRef = useRef<HTMLInputElement>(null);
  const openProjectInputRef = useRef<HTMLInputElement>(null);
  const fileHandleRef = useRef<FsFileHandle | null>(null);
  const rebindTargetIdRef = useRef<string | null>(null);
  const saveProjectRef = useRef<(saveAs: boolean) => void>(() => {});
  const handleDroppedProjectRef = useRef<
    (file: File, opts?: { onSettled?: (opened: boolean) => void }) => void
  >(() => {});
  const dragDepthRef = useRef(0);
  const importChain = useRef<Promise<unknown>>(Promise.resolve());
  const pendingConversionCancels = useRef<Set<string>>(new Set());
  const importFilesRef = useRef<(files: FileList | File[] | null) => void>(
    () => {},
  );
  const blobUrlsRef = useRef<Set<string>>(new Set());
  const decoderConfigRef = useRef<VideoDecoderConfig | null>(null);
  const renderRunRef = useRef<RenderRun | null>(null);
  const draftTimerRef = useRef<number | null>(null);
  const resizingRef = useRef(resizing);
  resizingRef.current = resizing;

  const commitSources = (next: SourceNode[]) => {
    sourcesRef.current = next;
    setSources(next);
  };
  const updateSources = (fn: (prev: SourceNode[]) => SourceNode[]) => {
    commitSources(fn(sourcesRef.current));
  };
  const patchSource = (
    id: string,
    patch: Partial<SourceNode> | ((s: SourceNode) => Partial<SourceNode>),
  ) => {
    updateSources((prev) =>
      prev.map((s) =>
        s.id === id
          ? { ...s, ...(typeof patch === "function" ? patch(s) : patch) }
          : s,
      ),
    );
  };
  const commitClips = (next: ClipNode[]) => {
    clipsRef.current = next;
    setClips(next);
  };
  const patchClip = (id: string, patch: Partial<ClipNode>) => {
    commitClips(
      clipsRef.current.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    );
  };
  const commitSelected = (next: SelectedId) => {
    selectedIdRef.current = next;
    setSelectedId(next);
  };
  const updateOutput = (updater: (prev: OutputNode) => OutputNode) => {
    const next = updater(outputRef.current);
    outputRef.current = next;
    setOutput(next);
  };

  const trackBlobUrl = (url: string) => {
    if (url.startsWith("blob:")) blobUrlsRef.current.add(url);
    return url;
  };
  const revokeBlobUrl = (url?: string) => {
    if (!url || !url.startsWith("blob:")) return;
    blobUrlsRef.current.delete(url);
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  };

  const toast = (msg: string) => {
    const id = toastSeq++;
    setToasts((prev) => [...prev, { id, msg }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 2600);
  };

  const formatNow = () =>
    new Date().toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
    });

  const buildProjectInput = (): ProjectSerializeInput => ({
    name: projectNameRef.current,
    width: widthRef.current,
    height: heightRef.current,
    sources: sourcesRef.current,
    clips: clipsRef.current,
    selectedId: selectedIdRef.current,
    result: outputRef.current.result,
  });

  const writeDraftToStorage = () => {
    // 失败素材没有可继续使用的帧数据，也不写入草稿，避免刷新后出现一堆无用的“待绑定”卡
    const userSources = sourcesRef.current.filter(
      (s) => !s.generated && s.status !== "error",
    );
    const result = outputRef.current.result;
    if (
      userSources.length === 0 &&
      clipsRef.current.length === 0 &&
      !result
    ) {
      clearDraftStorage();
      return false;
    }
    const written = writeDraftAtomic(buildProjectInput());
    if (!written.ok && mountedRef.current) {
      setProjectBanner({
        kind: "error",
        message: `自动草稿保存失败：${written.error.message}`,
        code: written.error.code,
      });
    }
    return written.ok;
  };

  // ---------- 派生状态 ----------
  const selectedClip =
    selectedId && selectedId !== "output"
      ? clips.find((c) => c.id === selectedId) ?? null
      : null;
  const selectedIndex = selectedClip
    ? clips.findIndex((c) => c.id === selectedClip.id)
    : -1;
  const readySources = useMemo(
    () => sources.filter((s) => s.status === "ready" && s.pkts.length > 0),
    [sources],
  );
  const firstReady =
    readySources.find((s) => !s.generated) ?? readySources[0] ?? null;
  const userSources = sources.filter((s) => !s.generated);
  const unboundSources = sources.filter((s) => s.status === "unbound");
  const mismatchedSources = sources.filter(
    (s) =>
      s.status === "ready" &&
      !s.generated &&
      (s.width !== width || s.height !== height),
  );
  const flowOnline = flowHealth?.ok === true;
  const flowReason = flowChecking
    ? "正在检测 WebGPU…"
    : flowOnline
      ? ""
      : flowHealth?.error || "当前浏览器不支持 WebGPU 光流引擎";
  const flowClipCount = clips.filter((c) => c.effect === "flow").length;
  const hasDraftContent =
    userSources.some((s) => s.status !== "error") ||
    clips.length > 0 ||
    !!output.result;
  const currentProjectInput = useMemo<ProjectSerializeInput>(
    () => ({
      name: projectName,
      width,
      height,
      sources,
      clips,
      selectedId,
      result: output.result,
    }),
    [projectName, width, height, sources, clips, selectedId, output.result],
  );
  const currentSignature = useMemo(
    () => projectSignature(currentProjectInput),
    [currentProjectInput],
  );
  const hasProjectContent =
    hasDraftContent || projectName.trim() !== DEFAULT_PROJECT_NAME;
  const isDirty =
    cleanSignature !== null
      ? currentSignature !== cleanSignature
      : hasProjectContent;

  let renderBlockReason = "";
  if (clips.length === 0) {
    renderBlockReason = "先添加至少一个片段";
  } else if (resizing.active) {
    renderBlockReason = "正在重新处理尺寸不一致的素材";
  } else if (output.reencoding) {
    renderBlockReason = "正在重新编码成片";
  } else if (
    clips.some((c) => !sources.some((s) => s.id === c.mediaId))
  ) {
    renderBlockReason = "有片段引用的素材已丢失，请重新选择素材";
  } else {
    const referenced = clips.map(
      (c) => sources.find((s) => s.id === c.mediaId)!,
    );
    const unboundRefs = new Set(
      referenced.filter((s) => s.status === "unbound").map((s) => s.id),
    );
    if (unboundRefs.size > 0) {
      renderBlockReason = `有 ${unboundRefs.size} 个素材需要重新绑定文件`;
    } else if (referenced.some((s) => s.status === "error")) {
      renderBlockReason = "有片段引用的素材不可用，请重试或换素材";
    } else if (
      referenced.some(
        (s) => s.status === "queued" || s.status === "converting",
      )
    ) {
      renderBlockReason = "有素材还在处理中，请稍候";
    } else if (mismatchedSources.length > 0) {
      renderBlockReason = `先按 ${width}×${height} 重新处理 ${mismatchedSources.length} 个尺寸不一致的素材`;
    } else if (flowClipCount > 0 && !flowOnline) {
      renderBlockReason = flowChecking
        ? "正在检测 WebGPU 光流引擎…"
        : `光流引擎不可用（${flowReason}），或把光流片段改成其他效果`;
    }
  }
  const canRender =
    renderBlockReason === "" && output.status !== "rendering";

  // ---------- 导入 / 转码 ----------
  const enqueue = (task: () => Promise<unknown>) => {
    const run = importChain.current.then(task);
    importChain.current = run.then(
      () => {},
      (e) => console.error(e),
    );
    return run;
  };

  const uniqueMediaName = (base: string) => {
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    let name = base;
    let suffix = 1;
    while (sourcesRef.current.some((s) => s.name === name)) {
      name = `${stem}_${suffix}${ext}`;
      suffix++;
    }
    return name;
  };

  const createSource = (
    file: File,
    name: string,
    id: string,
    generated = false,
  ): SourceNode => ({
    id,
    name,
    originalName: file.name,
    file,
    url: trackBlobUrl(URL.createObjectURL(file)),
    poster: PINK_PNG,
    pkts: [],
    keyframes: [],
    isConverting: true,
    conversionProgress: 0,
    conversionError: "",
    conversionErrorDetail: "",
    stage: "排队中…",
    started: false,
    status: "queued",
    frames: 0,
    width: targetSizeRef.current.width,
    height: targetSizeRef.current.height,
    nativeWidth: 0,
    nativeHeight: 0,
    generated,
  });

  const convertSource = async (id: string): Promise<boolean> => {
    const source = sourcesRef.current.find((s) => s.id === id);
    if (!source) {
      pendingConversionCancels.current.delete(id);
      return false;
    }
    if (pendingConversionCancels.current.has(id)) {
      pendingConversionCancels.current.delete(id);
      patchSource(id, {
        isConverting: false,
        conversionProgress: 0,
        stage: "",
        status: source.pkts.length > 0 ? "ready" : "error",
        conversionError: source.pkts.length > 0 ? "" : "已取消转换",
      });
      return false;
    }
    if (!source.file) {
      patchSource(id, {
        status: "error",
        isConverting: false,
        stage: "",
        conversionProgress: 0,
        conversionError: "缺少原始视频文件，请重新选择文件。",
        conversionErrorDetail: "",
      });
      return false;
    }
    const target = { ...targetSizeRef.current };
    patchSource(id, {
      status: "converting",
      isConverting: true,
      conversionProgress: 0,
      conversionError: "",
      conversionErrorDetail: "",
      stage: "转换编码…",
    });

    const finishCancel = () => {
      pendingConversionCancels.current.delete(id);
      const cur = sourcesRef.current.find((s) => s.id === id);
      if (!cur) return;
      const keepReady = cur.pkts.length > 0;
      patchSource(id, {
        isConverting: false,
        conversionProgress: 0,
        stage: "",
        status: keepReady ? "ready" : "error",
        conversionError: keepReady ? "" : "已取消转换",
      });
    };

    let conversion: Conversion | null = null;
    try {
      const convInput = new Input({
        formats: ALL_FORMATS,
        source: new BlobSource(source.file),
      });
      const convOutput = new Output({
        format: new Mp4OutputFormat(),
        target: new BufferTarget(),
      });
      conversion = await Conversion.init({
        input: convInput,
        output: convOutput,
        tracks: "primary",
        audio: { discard: true },
        video: {
          width: target.width,
          height: target.height,
          fit: "cover",
          forceTranscode: true,
          codec: "avc",
          fullCodecString: "avc1.42c02a",
        } as never,
      });
      if (!conversion.isValid)
        throw new Error("无法转换为浏览器兼容的 H.264（avc1.42c02a）。");

      let lastProgress = -1;
      conversion.onProgress = async (progress: number) => {
        if (pendingConversionCancels.current.has(id)) {
          await conversion?.cancel();
          return;
        }
        if (progress - lastProgress >= 0.01) {
          lastProgress = progress;
          if (sourcesRef.current.some((s) => s.id === id)) {
            patchSource(id, { conversionProgress: Math.min(progress, 0.99) });
          }
        }
      };
      try {
        await conversion.execute();
      } catch (e) {
        if (e instanceof ConversionCanceledError) {
          finishCancel();
          return false;
        }
        throw e;
      }

      if (
        pendingConversionCancels.current.has(id) ||
        !sourcesRef.current.some((s) => s.id === id)
      ) {
        finishCancel();
        return false;
      }

      patchSource(id, {
        stage: "提取帧数据…",
        conversionProgress: 0.99,
      });

      const moshInput = new Input({
        formats: ALL_FORMATS,
        source: new BufferSource(x(convOutput.target.buffer)),
      });
      const track = x(await moshInput.getPrimaryVideoTrack());
      decoderConfigRef.current = x(await track.getDecoderConfig());
      const sink = new EncodedPacketSink(track);
      const pkts: EncodedPacket[] = [];
      for await (const pkt of sink.packets()) {
        if (
          pendingConversionCancels.current.has(id) ||
          !sourcesRef.current.some((s) => s.id === id)
        ) {
          finishCancel();
          return false;
        }
        pkts.push(pkt);
        if (pkts.length % 500 === 0) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }
      if (pkts.length === 0) throw new Error("没有从视频里读到可用的帧数据。");

      patchSource(id, {
        conversionProgress: 1,
        isConverting: false,
        pkts,
        keyframes: keyframesAt(pkts),
        frames: pkts.length,
        width: target.width,
        height: target.height,
        status: "ready",
        stage: "",
        conversionError: "",
        conversionErrorDetail: "",
      });
      const normalized = normalizeClipsForSources(
        clipsRef.current,
        sourcesRef.current,
      );
      if (normalized !== clipsRef.current) commitClips(normalized);
      return true;
    } catch (e) {
      if (pendingConversionCancels.current.has(id)) {
        finishCancel();
        return false;
      }
      console.warn("素材转换失败", errorMessageOf(e));
      if (sourcesRef.current.some((s) => s.id === id)) {
        patchSource(id, {
          isConverting: false,
          conversionProgress: 0,
          stage: "",
          status: "error",
          conversionError: friendlyConversionError(e),
          conversionErrorDetail: errorMessageOf(e),
        });
      }
      return false;
    }
  };

  const prepareSource = async (id: string) => {
    let source = sourcesRef.current.find((s) => s.id === id);
    if (!source) {
      pendingConversionCancels.current.delete(id);
      return;
    }
    if (pendingConversionCancels.current.has(id)) {
      pendingConversionCancels.current.delete(id);
      const keepReady = source.pkts.length > 0;
      patchSource(id, {
        isConverting: false,
        stage: "",
        conversionProgress: 0,
        status: keepReady ? "ready" : "error",
        conversionError: keepReady ? "" : "已取消转换",
      });
      return;
    }
    patchSource(id, {
      status: "converting",
      isConverting: true,
      started: true,
      stage: "读取封面…",
      conversionError: "",
      conversionErrorDetail: "",
    });

    if (source.file) {
      try {
        const info = await withTimeout(
          readVideoInfo(source.file),
          15000,
          "读取视频信息",
        );
        if (
          pendingConversionCancels.current.has(id) ||
          !sourcesRef.current.some((s) => s.id === id)
        ) {
          if (info.poster) revokeBlobUrl(info.poster);
          pendingConversionCancels.current.delete(id);
          return;
        }
        if (info.poster) {
          trackBlobUrl(info.poster);
          const oldPoster = sourcesRef.current.find((s) => s.id === id)?.poster;
          if (oldPoster && oldPoster !== info.poster) {
            revokeBlobUrl(oldPoster);
          }
        }
        patchSource(id, {
          poster: info.poster ?? PINK_PNG,
          nativeWidth: info.nativeWidth,
          nativeHeight: info.nativeHeight,
        });
      } catch (e) {
        console.warn("读取视频信息失败", e);
      }
    }

    if (
      pendingConversionCancels.current.has(id) ||
      !sourcesRef.current.some((s) => s.id === id)
    ) {
      pendingConversionCancels.current.delete(id);
      return;
    }
    await convertSource(id);
    source = sourcesRef.current.find((s) => s.id === id);
  };

  const importFiles = (files: FileList | File[] | null | undefined) => {
    const list = Array.from(files ?? []);
    if (list.length === 0) return;

    const videos = list.filter(isVideoFile);
    const skipped = list.length - videos.length;
    if (videos.length === 0) {
      const msg = `只支持视频文件，已忽略 ${list.length} 个不是视频的文件`;
      setImportNotice(msg);
      toast(msg);
      return;
    }
    if (skipped > 0) {
      setImportNotice(`已忽略 ${skipped} 个不是视频的文件`);
      toast(`已导入 ${videos.length} 个视频，忽略 ${skipped} 个不是视频的文件`);
    } else {
      setImportNotice("");
    }

    for (const file of videos) {
      const id = newId("m");
      const name = uniqueMediaName(file.name);
      pendingConversionCancels.current.delete(id);
      const source = createSource(file, name, id);
      commitSources([...sourcesRef.current, source]);
      enqueue(() => prepareSource(id));
    }
  };
  importFilesRef.current = importFiles;

  const onUpload = (
    evt: React.ChangeEvent<HTMLInputElement, HTMLInputElement>,
  ) => {
    const files = evt.target.files;
    importFiles(files);
    evt.target.value = "";
  };

  const bindSourceFile = (id: string, file: File) => {
    if (!isVideoFile(file)) {
      setImportNotice("只支持视频文件，请重新选择视频文件。");
      return false;
    }
    const source = sourcesRef.current.find((s) => s.id === id);
    if (!source) return false;
    pendingConversionCancels.current.delete(id);
    const url = trackBlobUrl(URL.createObjectURL(file));
    revokeBlobUrl(source.url);
    revokeBlobUrl(source.poster);
    patchSource(id, {
      file,
      url,
      originalName: file.name,
      poster: PINK_PNG,
      pkts: [],
      keyframes: [],
      isConverting: true,
      conversionProgress: 0,
      conversionError: "",
      conversionErrorDetail: "",
      stage: "排队中…",
      started: false,
      status: "queued",
      width: targetSizeRef.current.width,
      height: targetSizeRef.current.height,
      nativeWidth: 0,
      nativeHeight: 0,
      fingerprint: {
        size: file.size,
        lastModified: file.lastModified,
        mime: file.type,
        fps: source.fingerprint?.fps ?? 30,
        durationSeconds: source.fingerprint?.durationSeconds ?? 0,
      },
    });
    commitClips(
      clipsRef.current.map((c) =>
        c.mediaId === id && c.flowCache ? { ...c, flowCache: undefined } : c,
      ),
    );
    enqueue(() => prepareSource(id));
    return true;
  };

  const handleRebindFiles = (files: FileList | File[] | null | undefined) => {
    const list = Array.from(files ?? []);
    const targetId = rebindTargetIdRef.current;
    rebindTargetIdRef.current = null;
    if (list.length === 0) return;
    if (targetId) {
      if (bindSourceFile(targetId, list[0])) {
        setImportNotice("");
        toast(`已重新绑定「${list[0].name}」，正在处理…`);
      }
      return;
    }
    const unbound = sourcesRef.current.filter((s) => s.status === "unbound");
    const used = new Set<File>();
    let bound = 0;
    for (const s of unbound) {
      const file = list.find(
        (f) =>
          !used.has(f) && (f.name === s.originalName || f.name === s.name),
      );
      if (file && bindSourceFile(s.id, file)) {
        used.add(file);
        bound++;
      }
    }
    if (bound > 0) {
      toast(`已重新绑定 ${bound} 个素材文件，正在处理…`);
    }
    if (bound < unbound.length) {
      setImportNotice(
        bound === 0
          ? "没有找到与草稿素材同名的视频文件，请在素材卡上逐个选择。"
          : `还有 ${unbound.length - bound} 个草稿素材没有找到同名文件，可在素材卡上逐个选择。`,
      );
    } else {
      setImportNotice("");
    }
  };

  const onRebindInput = (
    evt: React.ChangeEvent<HTMLInputElement, HTMLInputElement>,
  ) => {
    handleRebindFiles(evt.target.files);
    evt.target.value = "";
  };

  const requestRebind = (id: string) => {
    rebindTargetIdRef.current = id;
    rebindInputRef.current?.click();
  };
  const requestRebindGlobal = () => {
    rebindTargetIdRef.current = null;
    rebindInputRef.current?.click();
  };

  const retrySource = (id: string) => {
    const source = sourcesRef.current.find((s) => s.id === id);
    if (!source) return;
    if (!source.file) {
      requestRebind(id);
      return;
    }
    pendingConversionCancels.current.delete(id);
    enqueue(() => prepareSource(id));
  };

  const removeSourceSilently = (id: string) => {
    const source = sourcesRef.current.find((s) => s.id === id);
    if (!source) return;
    if (source.status === "queued" || source.status === "converting") {
      pendingConversionCancels.current.add(id);
    }
    commitSources(sourcesRef.current.filter((s) => s.id !== id));
    revokeBlobUrl(source.url);
    revokeBlobUrl(source.poster);
  };

  const cleanupOrphanGenerated = () => {
    const referenced = new Set(
      clipsRef.current
        .map((c) => c.flowCache?.generatedId)
        .filter(Boolean) as string[],
    );
    const orphans = sourcesRef.current.filter(
      (s) =>
        s.generated &&
        !referenced.has(s.id) &&
        s.status !== "queued" &&
        s.status !== "converting",
    );
    if (orphans.length === 0) return;
    const ids = new Set(orphans.map((s) => s.id));
    for (const s of orphans) {
      revokeBlobUrl(s.url);
      revokeBlobUrl(s.poster);
    }
    commitSources(sourcesRef.current.filter((s) => !ids.has(s.id)));
  };

  const doDeleteSource = (id: string) => {
    const source = sourcesRef.current.find((s) => s.id === id);
    if (!source) return;
    if (source.status === "queued" || source.status === "converting") {
      pendingConversionCancels.current.add(id);
    }
    const beforeClips = clipsRef.current;
    const removedIndex = beforeClips.findIndex((c) => c.mediaId === id);
    const nextClips = beforeClips
      .filter((c) => c.mediaId !== id)
      .map((c) =>
        c.flowCache?.generatedId === id ? { ...c, flowCache: undefined } : c,
      );
    commitClips(nextClips);
    commitSources(sourcesRef.current.filter((s) => s.id !== id));
    revokeBlobUrl(source.url);
    revokeBlobUrl(source.poster);
    if (
      selectedIdRef.current &&
      selectedIdRef.current !== "output" &&
      !nextClips.some((c) => c.id === selectedIdRef.current)
    ) {
      const next =
        nextClips[
          Math.min(
            removedIndex >= 0 ? removedIndex : 0,
            nextClips.length - 1,
          )
        ];
      commitSelected(next ? next.id : "output");
    }
    cleanupOrphanGenerated();
    toast(`已删除素材「${source.name}」`);
  };

  const requestDeleteSource = (id: string) => {
    const source = sourcesRef.current.find((s) => s.id === id);
    if (!source) return;
    const mediaRefs = clipsRef.current.filter((c) => c.mediaId === id);
    const cacheRefs = clipsRef.current.filter(
      (c) => c.flowCache?.generatedId === id,
    );
    const refCount = new Set([...mediaRefs, ...cacheRefs].map((c) => c.id))
      .size;
    if (refCount > 0) {
      const body =
        mediaRefs.length > 0
          ? `它正被链上的 ${mediaRefs.length} 个片段使用。删除素材会同时移除这些片段；刷新草稿后无法自动撤回。`
          : `它是 ${cacheRefs.length} 个光流片段的中间产物，删除后下次渲染会重新计算光流。`;
      setModal({
        title: `删除「${source.name}」？`,
        body,
        confirmText:
          mediaRefs.length > 0
            ? `删除素材和 ${mediaRefs.length} 个片段`
            : "删除中间产物",
        danger: true,
        onConfirm: () => {
          setModal(null);
          doDeleteSource(id);
        },
      });
    } else {
      doDeleteSource(id);
    }
  };

  // ---------- 片段操作 ----------
  const addClipFromSource = (mediaId: string, index?: number) => {
    const source = sourcesRef.current.find((s) => s.id === mediaId);
    if (!source || source.status !== "ready" || source.pkts.length === 0) {
      toast("这个素材还不可用，先等它就绪或换一个素材");
      return;
    }
    const clip = defaultClip({
      id: source.id,
      frames: source.pkts.length || source.frames,
    });
    const at =
      typeof index === "number"
        ? clamp(index, 0, clipsRef.current.length)
        : clipsRef.current.length;
    const next = [...clipsRef.current];
    next.splice(at, 0, clip);
    commitClips(next);
    commitSelected(clip.id);
    toast(`已添加片段：${source.name}`);
    window.requestAnimationFrame(() => {
      document
        .querySelector(`[data-clip-id="${clip.id}"]`)
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  };

  const insertClipAt = (index: number) => {
    if (!firstReady) {
      toast("还没有可用素材，先在左侧添加视频");
      return;
    }
    addClipFromSource(firstReady.id, index);
  };

  const insertClipAfterSelected = (mediaId: string) => {
    const idx = selectedClip ? selectedIndex + 1 : clipsRef.current.length;
    addClipFromSource(mediaId, idx);
  };

  const moveClip = (id: string, dir: -1 | 1) => {
    const i = clipsRef.current.findIndex((c) => c.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= clipsRef.current.length) return;
    const next = [...clipsRef.current];
    const [c] = next.splice(i, 1);
    next.splice(j, 0, c);
    commitClips(next);
  };

  const duplicateClip = (id: string) => {
    const i = clipsRef.current.findIndex((c) => c.id === id);
    if (i < 0) return;
    const copy: ClipNode = { ...clipsRef.current[i], id: newId("c") };
    const next = [...clipsRef.current];
    next.splice(i + 1, 0, copy);
    commitClips(next);
    commitSelected(copy.id);
    toast("已复制片段");
  };

  const deleteClip = (id: string) => {
    const i = clipsRef.current.findIndex((c) => c.id === id);
    if (i < 0) return;
    const next = clipsRef.current.filter((c) => c.id !== id);
    commitClips(next);
    if (selectedIdRef.current === id) {
      const nextSel = next[Math.min(i, next.length - 1)];
      commitSelected(nextSel ? nextSel.id : "output");
    }
    cleanupOrphanGenerated();
    toast("已删除片段");
  };

  const setEffect = (id: string, effect: Effect) => {
    const clip = clipsRef.current.find((c) => c.id === id);
    if (!clip || clip.effect === effect) return;
    const source = sourcesRef.current.find((s) => s.id === clip.mediaId);
    const frames = Math.max(1, source?.frames || 1);
    let from = clip.from;
    let to = clip.to;
    let duration = clip.duration;
    if (effect === "glide") {
      from = clamp(from, 0, Math.max(0, frames - 1));
      duration = 45;
    } else if (clip.effect === "glide") {
      from = clamp(from, 0, Math.max(0, frames - 1));
      to = clamp(
        from + Math.max(45, Math.min(120, frames)),
        from + 1,
        frames,
      );
    } else {
      from = clamp(from, 0, Math.max(0, frames - 1));
      to = clamp(to, from + 1, frames);
    }
    const next = normalizeClip(
      { ...clip, effect, from, to, duration },
      frames,
    );
    patchClip(id, {
      effect: next.effect,
      from: next.from,
      to: next.to,
      duration: next.duration,
    });
  };

  const updateClipParam = (id: string, field: ParamKey, value: number) => {
    const clip = clipsRef.current.find((c) => c.id === id);
    if (!clip) return;
    const source = sourcesRef.current.find((s) => s.id === clip.mediaId);
    const frames = Math.max(1, source?.frames || 1);
    const patch: Partial<ClipNode> = {};
    if (field === "from") {
      const from = clamp(Math.round(value), 0, Math.max(0, frames - 1));
      patch.from = from;
      if (clip.effect !== "glide" && clip.to <= from) {
        patch.to = Math.min(frames, from + 1);
      }
    } else if (field === "to") {
      patch.to = clamp(Math.round(value), clip.from + 1, frames);
    } else if (field === "rate") {
      patch.rate = clamp(value, 0.1, 4);
    } else if (field === "duration") {
      patch.duration = clamp(Math.round(value), 1, 300);
    } else if (field === "flowScale") {
      patch.flowScale = clamp(value, 0, 2);
    } else if (field === "flowAnchor") {
      patch.flowAnchor = clamp(value, 0, 1);
    } else if (field === "flowWindow") {
      patch.flowWindow = clamp(Math.round(value), 1, 6);
    } else if (field === "repeat") {
      patch.repeat = clamp(Math.round(value), 1, 10);
    }
    patchClip(id, patch);
  };

  const toggleKeepKeys = (id: string, checked: boolean) => {
    patchClip(id, { keepKeys: checked });
  };

  const toggleReverse = (id: string, checked: boolean) => {
    const clip = clipsRef.current.find((c) => c.id === id);
    if (!clip) return;
    const source = sourcesRef.current.find((s) => s.id === clip.mediaId);
    const frames = Math.max(1, source?.frames || 1);
    // 倒放仍使用源素材半开区间 [from, to)，只反转输出顺序；
    // 这里借 normalizeClip 保证 toggling 时区间仍然合法（不破坏合法区间，越界则 clamp）。
    const next = normalizeClip({ ...clip, reverse: checked }, frames);
    patchClip(id, {
      reverse: next.reverse,
      from: next.from,
      to: next.to,
    });
    toast(checked ? "已开启倒放" : "已关闭倒放");
  };

  const changeClipMedia = (id: string, mediaId: string) => {
    const clip = clipsRef.current.find((c) => c.id === id);
    if (!clip) return;
    const source = sourcesRef.current.find((s) => s.id === mediaId);
    const frames = Math.max(1, source?.frames || 1);
    const next = normalizeClip(
      { ...clip, mediaId, flowCache: undefined },
      frames,
    );
    patchClip(id, {
      mediaId: next.mediaId,
      from: next.from,
      to: next.to,
      flowCache: undefined,
    });
  };

  const changeResolution = (w: number, h: number) => {
    if (outputRef.current.status === "rendering" || resizingRef.current.active)
      return;
    if (outputRef.current.reencoding) return;
    const nw = even(clamp(Math.round(w), 2, 8192));
    const nh = even(clamp(Math.round(h), 2, 8192));
    if (nw === widthRef.current && nh === heightRef.current) return;
    widthRef.current = nw;
    heightRef.current = nh;
    targetSizeRef.current = { width: nw, height: nh };
    setWidth(nw);
    setHeight(nh);
    // 分辨率变化后，旧的光流中间产物不再匹配缓存签名
    if (clipsRef.current.some((c) => c.flowCache)) {
      commitClips(
        clipsRef.current.map((c) =>
          c.flowCache ? { ...c, flowCache: undefined } : c,
        ),
      );
      cleanupOrphanGenerated();
    }
  };

  const resizeAll = async () => {
    if (resizingRef.current.active || outputRef.current.status === "rendering")
      return;
    const target = { width: widthRef.current, height: heightRef.current };
    const list = sourcesRef.current.filter(
      (s) =>
        s.status === "ready" &&
        !s.generated &&
        (s.width !== target.width || s.height !== target.height),
    );
    if (list.length === 0) return;
    setResizing({ active: true, done: 0, total: list.length });
    let okCount = 0;
    try {
      for (const item of list) {
        const cur = sourcesRef.current.find((s) => s.id === item.id);
        if (!cur) {
          setResizing((prev) => ({ ...prev, done: prev.done + 1 }));
          continue;
        }
        const ok = await enqueue(() => convertSource(item.id));
        const after = sourcesRef.current.find((s) => s.id === item.id);
        if (
          ok &&
          after &&
          after.status === "ready" &&
          after.width === target.width &&
          after.height === target.height
        ) {
          okCount++;
        }
        setResizing((prev) => ({ ...prev, done: prev.done + 1 }));
      }
      toast(
        okCount === list.length
          ? `已按 ${target.width}×${target.height} 重新处理 ${okCount} 个素材`
          : `已按 ${target.width}×${target.height} 重新处理 ${okCount}/${list.length} 个素材，失败项见素材卡`,
      );
    } finally {
      setResizing({ active: false, done: 0, total: 0 });
    }
  };

  // ---------- 光流 ----------
  const checkFlow = async (opts?: { silent?: boolean }) => {
    if (flowCheckingRef.current) return;
    flowCheckingRef.current = true;
    setFlowChecking(true);
    try {
      const health = await checkFlowHealth({ retry: !opts?.silent });
      if (mountedRef.current) setFlowHealth(health);
      if (!opts?.silent) {
        toast(
          health.ok
            ? "WebGPU 光流引擎已就绪"
            : `光流引擎不可用：${health.error ?? "请检查 WebGPU 支持"}`,
        );
      }
    } finally {
      flowCheckingRef.current = false;
      if (mountedRef.current) setFlowChecking(false);
    }
  };

  const addMediaFromBlob = async (
    blob: Blob,
    baseName: string,
    opts?: { isCancelled?: () => boolean; onCreated?: (id: string) => void },
  ) => {
    const id = newId("m");
    const name = uniqueMediaName(baseName);
    const file = new File([blob], name, { type: "video/mp4" });
    const source = createSource(file, name, id, true);
    commitSources([...sourcesRef.current, source]);
    opts?.onCreated?.(id);
    await enqueue(() => prepareSource(id));
    if (opts?.isCancelled?.()) {
      removeSourceSilently(id);
      throw new DOMException("已取消渲染", "AbortError");
    }
    const current = sourcesRef.current.find((s) => s.id === id);
    if (
      !current ||
      current.status !== "ready" ||
      current.pkts.length === 0
    ) {
      const detail =
        current?.conversionErrorDetail ||
        current?.conversionError ||
        "光流结果转码失败";
      removeSourceSilently(id);
      throw new FlowRequestError(
        "光流结果转码失败，请换一个素材或缩短区间后重试。",
        detail,
      );
    }
    return id;
  };

  const render = async () => {
    if (clipsRef.current.length === 0) {
      toast("先在链上添加至少一个片段");
      return;
    }
    if (
      renderRunRef.current ||
      outputRef.current.status === "rendering" ||
      outputRef.current.reencoding ||
      resizingRef.current.active
    ) {
      return;
    }
    if (!canRender) {
      toast(renderBlockReason || "当前无法渲染");
      return;
    }
    if (!decoderConfigRef.current) {
      updateOutput((prev) => ({
        ...prev,
        status: "error",
        error: "素材尚未准备完成，请等素材就绪后再渲染。",
        errorDetail: "",
      }));
      return;
    }

    const snapshotClips = clipsRef.current.map((c) => ({ ...c }));
    const snapshotSources = sourcesRef.current.map((s) => ({ ...s }));
    const widthSnap = widthRef.current;
    const heightSnap = heightRef.current;
    const decoderConfig = decoderConfigRef.current;
    const prevResult = outputRef.current.result;
    const prevVersion = prevResult?.version ?? 0;
    const usedFlow = snapshotClips.some((c) => c.effect === "flow");
    const flowSnapshot = snapshotClips.filter((c) => c.effect === "flow");

    const run: RenderRun = { cancelled: false, abort: new AbortController() };
    renderRunRef.current = run;
    let lastPct = -1;
    let lastStageKind = "";

    const reportProgress = (
      progress: number,
      stage: string,
      stageKind: "flow" | "write",
      force = false,
    ) => {
      const clamped = Math.min(1, Math.max(0, progress));
      const pct = Math.floor(clamped * 100);
      // 只有整数百分比或阶段种类变化才 setState，长片段写入不会每包重渲染
      if (!force && pct === lastPct && stageKind === lastStageKind) return;
      lastPct = pct;
      lastStageKind = stageKind;
      updateOutput((prev) => ({
        ...prev,
        progress: Math.max(prev.progress, clamped),
        stage,
        stageKind,
      }));
    };

    updateOutput((prev) => ({
      ...prev,
      status: "rendering",
      progress: 0,
      stage: usedFlow ? "准备光流计算…" : "准备写入 MP4…",
      stageKind: usedFlow ? "flow" : "write",
      usedFlow,
      cancelling: false,
      error: "",
      errorDetail: "",
      // 旧成片在成功前一直保留
      result: prev.result,
    }));
    commitSelected("output");

    const abortErr = () => new DOMException("已取消渲染", "AbortError");
    const checkCancelled = () => {
      if (run.cancelled) throw abortErr();
    };

    try {
      const pktsById = new Map<string, EncodedPacket[]>();
      const kfById = new Map<string, number[]>();
      for (const s of snapshotSources) {
        if (s.pkts.length > 0) {
          pktsById.set(s.id, s.pkts);
          kfById.set(s.id, s.keyframes.length ? s.keyframes : keyframesAt(s.pkts));
        }
      }
      const flowGen = new Map<string, string>();

      if (usedFlow) {
        reportProgress(0.005, "光流计算 · 检测 WebGPU…", "flow", true);
        const health = await checkFlowHealth({ signal: run.abort.signal });
        if (run.cancelled) throw abortErr();
        if (mountedRef.current) setFlowHealth(getFlowHealth());
        if (!health.ok) {
          throw new FlowRequestError(
            "光流引擎不可用，无法渲染光流片段。请使用支持 WebGPU 的浏览器，或把这些片段改成其他效果。",
            health.detail ?? health.error ?? "",
          );
        }

        const total = flowSnapshot.length;
        const flowPhase = 0.6;
        for (let idx = 0; idx < total; idx++) {
          checkCancelled();
          const clip = flowSnapshot[idx];
          const source = snapshotSources.find((s) => s.id === clip.mediaId);
          if (!source) {
            throw new FlowRequestError(
              `片段引用的素材「${clip.mediaId}」不存在，请重新选择素材。`,
            );
          }
          if (!source.file) {
            throw new FlowRequestError(
              "光流片段引用的素材需要重新绑定文件后再渲染。",
            );
          }
          const sig = flowSignature(clip, source, widthSnap, heightSnap);
          const base = idx / total;
          const share = 1 / total;

          const cached = clip.flowCache?.signature === sig
            ? clip.flowCache.generatedId
            : undefined;
          const cachedSource = cached
            ? snapshotSources.find(
                (s) =>
                  s.id === cached &&
                  s.status === "ready" &&
                  s.pkts.length > 0 &&
                  s.width === widthSnap &&
                  s.height === heightSnap,
              )
            : undefined;
          if (cachedSource) {
            flowGen.set(clip.id, cachedSource.id);
            pktsById.set(cachedSource.id, cachedSource.pkts);
            kfById.set(
              cachedSource.id,
              cachedSource.keyframes.length
                ? cachedSource.keyframes
                : keyframesAt(cachedSource.pkts),
            );
            reportProgress(
              flowPhase * (base + share * 0.95),
              `光流计算 ${idx + 1}/${total} · 复用缓存`,
              "flow",
            );
            continue;
          }

          reportProgress(
            flowPhase * (base + share * 0.02),
            `光流计算 ${idx + 1}/${total} · 准备素材…`,
            "flow",
          );
          let blob: Blob;
          try {
            blob = await runFlowDatamoshLocal(
              {
                file: source.file,
                inFrame: clip.from,
                outFrame: clip.to,
                reverse: clip.reverse === true,
                width: source.width,
                height: source.height,
                fps: 30,
                warpScale: clip.flowScale,
                anchor: clip.flowAnchor,
                window: clip.flowWindow,
              },
              {
                signal: run.abort.signal,
                onProgress: (p) => {
                  checkCancelled();
                  reportProgress(
                    flowPhase * (base + share * p.fraction),
                    `光流计算 ${idx + 1}/${total} · ${p.label}`,
                    "flow",
                  );
                },
              },
            );
          } catch (e) {
            if (mountedRef.current) setFlowHealth(getFlowHealth());
            throw e;
          }
          checkCancelled();

          reportProgress(
            flowPhase * (base + share),
            `光流计算 ${idx + 1}/${total} · 生成光流素材…`,
            "flow",
          );
          const baseName = source.name.replace(/\.[^.]+$/, "");
          const generatedId = await addMediaFromBlob(
            blob,
            `${baseName}-光流${clip.from}-${clip.to}${clip.reverse ? "-倒放" : ""}.mp4`,
            {
              isCancelled: () => run.cancelled,
              onCreated: (id) => {
                run.activeGeneratedId = id;
              },
            },
          );
          run.activeGeneratedId = undefined;
          checkCancelled();
          const gen = sourcesRef.current.find((s) => s.id === generatedId);
          if (!gen || gen.status !== "ready" || gen.pkts.length === 0) {
            throw new FlowRequestError(
              "光流结果转码失败，请换一个素材或缩短区间后重试。",
              gen?.conversionErrorDetail || gen?.conversionError || "",
            );
          }
          pktsById.set(gen.id, gen.pkts);
          kfById.set(gen.id, keyframesAt(gen.pkts));
          flowGen.set(clip.id, gen.id);

          // 把缓存写回实时片段（仅当片段参数未在渲染期间被改动）
          const liveClip = clipsRef.current.find((c) => c.id === clip.id);
          const liveSource = liveClip
            ? sourcesRef.current.find((s) => s.id === liveClip.mediaId)
            : undefined;
          if (
            liveClip &&
            liveSource &&
            flowSignature(liveClip, liveSource, widthSnap, heightSnap) === sig
          ) {
            const oldGen = liveClip.flowCache?.generatedId;
            patchClip(clip.id, {
              flowCache: { signature: sig, generatedId: gen.id },
            });
            if (oldGen && oldGen !== gen.id) cleanupOrphanGenerated();
          }

          reportProgress(
            flowPhase * (base + share),
            `光流计算 ${idx + 1}/${total} · 完成`,
            "flow",
          );
        }
      }

      // 构建输出包序列
      checkCancelled();
      const writeStart = usedFlow ? 0.6 : 0;
      reportProgress(writeStart, "写入 MP4 · 准备帧序列…", "write", true);

      let nextTimestamp = 0;
      const repkts: EncodedPacket[] = [];
      const expanded = snapshotClips.flatMap((clip) =>
        Array.from({ length: Math.max(1, clip.repeat) }, () => clip),
      );
      let packetIndex = 0;
      for (let ci = 0; ci < expanded.length; ci++) {
        checkCancelled();
        const clip = expanded[ci];
        let sourceId = clip.mediaId;
        let indices: number[] = [];
        if (clip.effect === "flow") {
          const genId = flowGen.get(clip.id);
          const genPkts = genId ? pktsById.get(genId) : undefined;
          if (!genId || !genPkts) {
            throw new FlowRequestError(
              `光流片段「${clip.mediaId}」没有生成结果`,
            );
          }
          sourceId = genId;
          indices = moshers.copy(0, genPkts.length);
        } else {
          switch (clip.effect) {
            case "copy":
              indices = moshers.copy(clip.from, clip.to, clip.reverse === true);
              break;
            case "glide":
              indices = moshers.glide(clip.from, clip.duration);
              break;
            case "stretch":
              indices = moshers.stretch(
                clip.from,
                clip.to,
                clip.rate,
                clip.reverse === true,
              );
              break;
          }
        }
        const pkts = pktsById.get(sourceId);
        if (!pkts) {
          throw new FlowRequestError(
            `片段引用的素材「${clip.mediaId}」没有可用的帧数据，请重试素材转换。`,
          );
        }
        if (ci === 0 && clip.effect !== "flow") {
          const kfis = kfById.get(sourceId) ?? [];
          if (!kfis.includes(indices[0])) {
            const kfi = kfis.filter((i) => i < indices[0]).slice(-1)[0] ?? 0;
            indices.unshift(kfi);
          }
        }
        const rate = clip.effect === "stretch" ? clip.rate : 1;
        for (const idx of indices) {
          const pkt = pkts[idx];
          if (!pkt) continue;
          const keep =
            packetIndex === 0 || pkt.type === "delta" || clip.keepKeys;
          packetIndex++;
          if (!keep) continue;
          const duration = pkt.duration * rate;
          const timestamp = nextTimestamp;
          nextTimestamp += duration;
          repkts.push(
            new EncodedPacket(pkt.data, pkt.type, timestamp, duration),
          );
        }
      }
      if (repkts.length === 0) {
        throw new FlowRequestError(
          "时间线没有生成任何帧，请检查片段区间与素材是否就绪。",
        );
      }

      const source = new EncodedVideoPacketSource("avc");
      const out = new Output({
        target: new BufferTarget(),
        format: new Mp4OutputFormat(),
      });
      out.addVideoTrack(source);
      await out.start();
      let wrote = 0;
      try {
        for (let i = 0; i < repkts.length; i++) {
          checkCancelled();
          await source.add(repkts[i], { decoderConfig });
          wrote++;
          const p = writeStart + (wrote / repkts.length) * (1 - writeStart);
          reportProgress(p, `写入 MP4 · ${wrote}/${repkts.length} 帧`, "write");
          if (i % 100 === 0) {
            await new Promise((r) => requestAnimationFrame(r));
          }
        }
        await out.finalize();
      } catch (e) {
        if (out.state === "started") {
          try {
            await out.cancel();
          } catch {
            /* ignore */
          }
        }
        throw e;
      }

      checkCancelled();
      const blob = new Blob([x(out.target.buffer)], { type: "video/mp4" });
      const url = trackBlobUrl(URL.createObjectURL(blob));
      const signature = timelineSignature(
        widthSnap,
        heightSnap,
        snapshotClips,
      );
      const oldUrl = outputRef.current.result?.url;
      const nextVersion = prevVersion + 1;
      const result: OutputResult = {
        version: nextVersion,
        seconds: nextTimestamp,
        frames: repkts.length,
        width: widthSnap,
        height: heightSnap,
        clipCount: snapshotClips.length,
        signature,
        url,
        createdAt: Date.now(),
      };
      updateOutput((prev) => ({
        ...prev,
        status: "done",
        progress: 1,
        stage: "完成",
        stageKind: "",
        cancelling: false,
        result: { ...result, version: (prev.result?.version ?? 0) + 1 },
        error: "",
        errorDetail: "",
      }));
      if (oldUrl && oldUrl !== url) revokeBlobUrl(oldUrl);
      toast(
        `渲染完成 · 成片 v${nextVersion}（${formatSeconds(nextTimestamp)} 秒）`,
      );
    } catch (e) {
      if (run.cancelled || isAbortError(e)) {
        updateOutput((prev) => ({
          ...prev,
          status: "cancelled",
          progress: 0,
          stage: "",
          stageKind: "",
          cancelling: false,
          error: "",
          errorDetail: "",
        }));
        toast(
          prevResult
            ? "已取消渲染，上一次成片仍保留"
            : "已取消渲染",
        );
        return;
      }
      console.error(e);
      const message =
        e instanceof FlowRequestError
          ? e.message
          : friendlyRenderError(e);
      const detail =
        e instanceof FlowRequestError ? e.detail : errorMessageOf(e);
      updateOutput((prev) => ({
        ...prev,
        status: "error",
        progress: 0,
        stage: "",
        stageKind: "",
        cancelling: false,
        error: message,
        errorDetail: detail,
        // 旧成片保留
        result: prev.result,
      }));
    } finally {
      if (renderRunRef.current === run) renderRunRef.current = null;
    }
  };

  const cancelRender = () => {
    const run = renderRunRef.current;
    if (!run || run.cancelled) return;
    run.cancelled = true;
    run.abort.abort();
    if (run.activeGeneratedId) {
      pendingConversionCancels.current.add(run.activeGeneratedId);
    }
    updateOutput((prev) => ({
      ...prev,
      cancelling: true,
      stage: "正在取消渲染…",
    }));
  };

  const reEncode = async () => {
    const result = outputRef.current.result;
    if (!result || !result.url) {
      toast("还没有可重新编码的成片");
      return;
    }
    if (outputRef.current.status === "rendering" || outputRef.current.reencoding)
      return;
    updateOutput((prev) => ({
      ...prev,
      reencoding: true,
      reencodeProgress: 0,
      reencodeError: "",
      reencodeErrorDetail: "",
    }));
    let newUrl: string | null = null;
    try {
      const canvas = new OffscreenCanvas(result.width, result.height);
      const ctx = x(canvas.getContext("2d"));
      const source = new CanvasSource(canvas, {
        codec: reEncodeCodec,
        bitrate: QUALITY_VERY_HIGH,
      });
      const input = new Input({
        formats: ALL_FORMATS,
        source: new UrlSource(result.url),
      });
      const sink = new VideoSampleSink(x(await input.getPrimaryVideoTrack()));
      const out = new Output({
        format: new Mp4OutputFormat(),
        target: new BufferTarget(),
      });
      out.addVideoTrack(source);
      await out.start();
      let i = 0;
      let lastPct = -1;
      for await (const sample of sink.samples()) {
        sample.draw(ctx, 0, 0, result.width, result.height);
        await source.add(sample.timestamp);
        sample.close();
        i++;
        const total = Math.max(1, result.frames || i);
        const pct = Math.min(100, Math.floor((i / total) * 100));
        if (pct !== lastPct) {
          lastPct = pct;
          updateOutput((prev) => ({
            ...prev,
            reencodeProgress: Math.max(
              prev.reencodeProgress,
              Math.min(1, i / total),
            ),
          }));
        }
      }
      await out.finalize();
      const blob = new Blob([x(out.target.buffer)], { type: "video/mp4" });
      newUrl = trackBlobUrl(URL.createObjectURL(blob));
      const oldUrl = outputRef.current.result?.url;
      updateOutput((prev) =>
        prev.result
          ? {
              ...prev,
              reencoding: false,
              reencodeProgress: 0,
              result: { ...prev.result, url: newUrl as string },
            }
          : { ...prev, reencoding: false, reencodeProgress: 0 },
      );
      if (oldUrl && oldUrl !== newUrl) revokeBlobUrl(oldUrl);
      toast("重新编码完成，可下载新成片");
    } catch (e) {
      console.error(e);
      if (newUrl) revokeBlobUrl(newUrl);
      updateOutput((prev) => ({
        ...prev,
        reencoding: false,
        reencodeProgress: 0,
        reencodeError: "换一个编码器或稍后重试",
        reencodeErrorDetail: errorMessageOf(e),
      }));
    }
  };

  const commitOutputEmpty = () => {
    const empty = makeEmptyOutput();
    outputRef.current = empty;
    setOutput(empty);
  };

  const resetProject = (mode: "clear" | "new" = "clear") => {
    const run = renderRunRef.current;
    if (run) {
      run.cancelled = true;
      run.abort.abort();
      renderRunRef.current = null;
    }
    for (const s of sourcesRef.current) {
      if (s.status === "queued" || s.status === "converting") {
        pendingConversionCancels.current.add(s.id);
      }
    }
    for (const url of blobUrlsRef.current) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }
    blobUrlsRef.current.clear();
    fileHandleRef.current = null;
    commitSources([]);
    commitClips([]);
    commitSelected(null);
    commitOutputEmpty();
    setResizing({ active: false, done: 0, total: 0 });
    setWidth(1920);
    setHeight(1080);
    widthRef.current = 1920;
    heightRef.current = 1080;
    targetSizeRef.current = { width: 1920, height: 1080 };
    setProjectName(DEFAULT_PROJECT_NAME);
    projectNameRef.current = DEFAULT_PROJECT_NAME;
    setCleanSignature(null);
    cleanSignatureRef.current = null;
    setProjectBanner(null);
    setLastSavedAt("");
    setDraftNotice(null);
    setImportNotice("");
    setFlowOpen(false);
    clearDraftStorage();
    toast(mode === "new" ? "已新建空白工程" : "已清除项目草稿");
  };

  const applyLoadedProject = (
    state: ProjectState,
    opts: {
      fileName?: string;
      handle?: FsFileHandle | null;
      migratedFrom?: number;
      warningCount?: number;
    },
  ) => {
    const run = renderRunRef.current;
    if (run) {
      run.cancelled = true;
      run.abort.abort();
      renderRunRef.current = null;
    }
    for (const s of sourcesRef.current) {
      if (s.status === "queued" || s.status === "converting") {
        pendingConversionCancels.current.add(s.id);
      }
    }
    for (const url of blobUrlsRef.current) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }
    blobUrlsRef.current.clear();

    const nextSources = state.sources.map(sourceFromProject);
    const nextClips: ClipNode[] = state.clips.map((c) => ({ ...c }));
    const nextResult = outputResultFromProject(state, nextClips.length);
    const nextOutput = makeEmptyOutput();
    nextOutput.result = nextResult;

    widthRef.current = state.width;
    heightRef.current = state.height;
    targetSizeRef.current = { width: state.width, height: state.height };
    projectNameRef.current = state.name;
    outputRef.current = nextOutput;
    commitSources(nextSources);
    commitClips(nextClips);
    commitSelected(state.selectedId);
    setOutput(nextOutput);
    setWidth(state.width);
    setHeight(state.height);
    setProjectName(state.name);
    setResizing({ active: false, done: 0, total: 0 });
    fileHandleRef.current = opts.handle ?? null;
    const signature = projectSignature({
      name: state.name,
      width: state.width,
      height: state.height,
      sources: nextSources,
      clips: nextClips,
      selectedId: state.selectedId,
      result: nextResult,
    });
    cleanSignatureRef.current = signature;
    setCleanSignature(signature);
    setImportNotice("");
    setProjectBanner(null);
    setFlowOpen(false);
    setLastSavedAt("");
    setDraftNotice({
      kind: "opened",
      projectName: state.name,
      sourceCount: nextSources.length,
      clipCount: nextClips.length,
      ...(opts.fileName ? { fileName: opts.fileName } : {}),
      ...(opts.migratedFrom !== undefined
        ? { migratedFrom: opts.migratedFrom }
        : {}),
      ...(opts.warningCount ? { warningCount: opts.warningCount } : {}),
    });
  };

  const loadProjectFromFile = async (
    file: File,
    opts?: { handle?: FsFileHandle | null },
  ) => {
    const result = await readAndParseProjectFile(file);
    if (!result.ok) {
      setDraftNotice(null);
      setProjectBanner({
        kind: "error",
        message: `无法打开工程「${file.name}」：${result.error.message}`,
        code: result.error.code,
        ...(result.error.path ? { path: result.error.path } : {}),
      });
      toast("打开工程失败，当前内容未改动");
      return false;
    }
    applyLoadedProject(result.parsed.state, {
      fileName: result.fileName,
      handle: opts?.handle ?? null,
      migratedFrom: result.parsed.migratedFrom,
      warningCount: result.parsed.warnings.length,
    });
    toast(`已打开工程「${result.parsed.state.name}」`);
    return true;
  };

  const requestNewProject = () => {
    if (!hasProjectContent && !isDirty) {
      resetProject("new");
      return;
    }
    setModal({
      title: "新建工程？",
      body: isDirty
        ? "当前工程有未保存的改动，新建工程会清空当前编辑内容。"
        : "新建工程会清空当前编辑内容。",
      confirmText: "新建工程",
      danger: true,
      onConfirm: () => {
        setModal(null);
        resetProject("new");
      },
    });
  };

  const requestOpenProject = () => {
    const doOpen = async () => {
      setModal(null);
      setProjectBanner(null);
      const picked = await openProjectWithPicker();
      if (picked.ok) {
        await loadProjectFromFile(picked.file, { handle: picked.handle });
        return;
      }
      if (picked.cancelled) return;
      if (picked.unsupported) {
        openProjectInputRef.current?.click();
        return;
      }
      if (picked.error) {
        setDraftNotice(null);
        setProjectBanner({
          kind: "error",
          message: `无法打开工程文件：${picked.error.message}`,
          code: picked.error.code,
          ...(picked.error.path ? { path: picked.error.path } : {}),
        });
      }
    };
    if (isDirty) {
      setModal({
        title: "打开其他工程？",
        body: "当前工程有未保存的改动，打开其他工程会覆盖当前编辑内容。确定继续？",
        confirmText: "继续打开",
        danger: true,
        onConfirm: () => {
          setModal(null);
          void doOpen();
        },
      });
    } else {
      void doOpen();
    }
  };

  const saveProject = async (saveAs: boolean) => {
    const input = buildProjectInput();
    const result = await saveProjectWithFileSystem({
      input,
      handle: fileHandleRef.current,
      saveAs,
    });
    if (!result.ok) {
      if (result.cancelled) return;
      setProjectBanner({
        kind: "error",
        message: `保存工程失败：${projectErrorText(result.error)}`,
        code: result.error.code,
        ...(result.error.path ? { path: result.error.path } : {}),
      });
      toast("保存工程失败");
      return;
    }
    if (result.method === "fsa" && result.handle) {
      fileHandleRef.current = result.handle;
    }
    const signature = projectSignature(input);
    cleanSignatureRef.current = signature;
    setCleanSignature(signature);
    if (result.method === "download") {
      setProjectBanner({
        kind: "info",
        message:
          result.notice ??
          `已下载「${result.fileName}」；下载方式无法保证原子覆盖原工程文件。`,
      });
      toast(`已下载工程文件：${result.fileName}`);
    } else {
      setProjectBanner(null);
      toast(`已保存工程文件：${result.fileName}`);
    }
  };
  saveProjectRef.current = (saveAs: boolean) => {
    void saveProject(saveAs);
  };

  const handleDroppedProjectFile = (
    file: File,
    opts?: { onSettled?: (opened: boolean) => void },
  ) => {
    const openIt = async () => {
      const opened = await loadProjectFromFile(file, { handle: null });
      opts?.onSettled?.(opened);
    };
    if (isDirty) {
      setModal({
        title: "打开这个工程文件？",
        body: "当前工程有未保存的改动，打开工程文件会覆盖当前编辑内容。确定继续？",
        confirmText: "继续打开",
        danger: true,
        onConfirm: () => {
          setModal(null);
          void openIt();
        },
        onCancel: () => opts?.onSettled?.(false),
      });
    } else {
      void openIt();
    }
  };
  handleDroppedProjectRef.current = handleDroppedProjectFile;

  const onProjectFileInput = (
    evt: React.ChangeEvent<HTMLInputElement, HTMLInputElement>,
  ) => {
    const file = evt.target.files?.[0];
    evt.target.value = "";
    if (!file) return;
    void loadProjectFromFile(file, { handle: null });
  };

  const requestReset = () => {
    if (!hasDraftContent && width === 1920 && height === 1080) return;
    setModal({
      title: "清空当前项目？",
      body: "会移除全部素材、片段和成片结果，并清除本地草稿。",
      confirmText: "清空项目",
      danger: true,
      onConfirm: () => {
        setModal(null);
        resetProject("clear");
      },
    });
  };

  // ---------- 生命周期 ----------
  useEffect(() => {
    mountedRef.current = true;
    void checkFlow({ silent: true });
    const onFocus = () => {
      if (!flowCheckingRef.current) void checkFlow({ silent: true });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("focus", onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setDragKind(null);
    };
    const onDragEnter = (evt: DragEvent) => {
      if (!dataTransferHasFiles(evt.dataTransfer)) return;
      evt.preventDefault();
      dragDepthRef.current += 1;
      setDragKind(dragKindOf(evt.dataTransfer));
    };
    const onDragOver = (evt: DragEvent) => {
      if (!dataTransferHasFiles(evt.dataTransfer)) return;
      evt.preventDefault();
      try {
        if (evt.dataTransfer) evt.dataTransfer.dropEffect = "copy";
      } catch {
        /* ignore */
      }
      if (dragDepthRef.current <= 0) dragDepthRef.current = 1;
      const kind = dragKindOf(evt.dataTransfer);
      setDragKind((prev) => {
        if (prev === kind) return prev;
        // 具体类型优先于兜底 any，避免不同事件之间提示来回跳
        if (prev && prev !== "any" && kind === "any") return prev;
        return kind;
      });
    };
    const onDragLeave = (evt: DragEvent) => {
      if (dragDepthRef.current <= 0) return;
      const nextTarget = evt.relatedTarget as Node | null;
      if (!nextTarget) {
        clearDrag();
        return;
      }
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragKind(null);
    };
    const onDrop = (evt: DragEvent) => {
      const files = filesFromDataTransfer(evt.dataTransfer);
      // 只拦截文件拖放：避免视频/工程被浏览器直接打开或跳走，
      // 同时保留文本拖进输入框、内部拖拽排序等默认行为。
      if (files.length > 0 || dataTransferHasFiles(evt.dataTransfer)) {
        evt.preventDefault();
        try {
          if (evt.dataTransfer) evt.dataTransfer.dropEffect = "copy";
        } catch {
          /* ignore */
        }
      }
      clearDrag();
      if (files.length === 0) return;
      const projectFiles = files.filter((f) => isProjectFileName(f.name));
      const otherFiles = files.filter((f) => !isProjectFileName(f.name));
      if (projectFiles.length > 0) {
        if (projectFiles.length > 1) {
          toast(
            `一次只能打开一个工程文件，已忽略另外 ${projectFiles.length - 1} 个工程文件`,
          );
        }
        handleDroppedProjectRef.current(projectFiles[0], {
          onSettled: () => {
            if (otherFiles.length > 0) importFilesRef.current(otherFiles);
          },
        });
        return;
      }
      importFilesRef.current(files);
    };
    const onDragEnd = () => clearDrag();
    const onWindowBlur = () => clearDrag();
    const onVisibilityChange = () => {
      if (document.hidden) clearDrag();
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", onDragEnd);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", onDragEnd);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!hasDraftContent) {
      clearDraftStorage();
      return;
    }
    if (draftTimerRef.current) return;
    draftTimerRef.current = window.setTimeout(() => {
      draftTimerRef.current = null;
      if (writeDraftToStorage() && mountedRef.current) {
        setLastSavedAt(formatNow());
      }
    }, 450);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    sources,
    clips,
    width,
    height,
    selectedId,
    projectName,
    output.result,
    output.status,
    hasDraftContent,
  ]);

  useEffect(() => {
    if (!hasDraftContent && !isDirty) return;
    const handler = (evt: BeforeUnloadEvent) => {
      writeDraftToStorage();
      evt.preventDefault();
      evt.returnValue = "";
      return "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasDraftContent, isDirty]);

  useEffect(
    () => () => {
      if (draftTimerRef.current) {
        window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      const run = renderRunRef.current;
      if (run) {
        run.cancelled = true;
        run.abort.abort();
      }
      for (const s of sourcesRef.current) {
        if (s.status === "queued" || s.status === "converting") {
          pendingConversionCancels.current.add(s.id);
        }
      }
      if (sourcesRef.current.length > 0 || clipsRef.current.length > 0) {
        writeDraftToStorage();
      }
      for (const url of blobUrlsRef.current) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
      }
      blobUrlsRef.current.clear();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    const onKeyDown = (evt: KeyboardEvent) => {
      if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === "s") {
        evt.preventDefault();
        saveProjectRef.current(evt.shiftKey);
        return;
      }
      if (evt.key === "Escape") {
        setFlowOpen(false);
        setModal(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!flowOpen) return;
    const onDown = (evt: MouseEvent) => {
      if (
        flowWrapRef.current &&
        !flowWrapRef.current.contains(evt.target as Node)
      ) {
        setFlowOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [flowOpen]);

  const downloadName = `datamosh_${width}x${height}_${new Date()
    .toLocaleDateString("sv")
    .replaceAll("-", "")}_${new Date()
    .toLocaleTimeString("sv")
    .replaceAll(":", "")}.mp4`;

  const steps = [
    {
      done: userSources.length > 0,
      active: userSources.length === 0,
      name: "① 导入素材",
      desc: "添加视频；坏文件不影响其他素材",
    },
    {
      done: clips.length > 0,
      active: userSources.length > 0 && clips.length === 0,
      name: "② 串成片段链",
      desc: "接到链尾 / 插入 / ↑↓ 重排 / 节点内调参",
    },
    {
      done: false,
      active: clips.length > 0,
      name: "③ 渲染成片",
      desc: "进度可见、可取消、旧成片保留",
    },
  ];

  const stepsHtml = (
    <div className="steps">
      {steps.map((s, i) => (
        <div
          key={s.name}
          className={`step ${s.done ? "is-done" : ""} ${
            s.active && !s.done ? "is-active" : ""
          }`}
        >
          <span className="step-num">{String(i + 1).padStart(2, "0")}</span>
          <span className="step-name">{s.name.replace(/^[①②③]\s*/, "")}</span>
          <span className="step-desc">{s.desc}</span>
        </div>
      ))}
    </div>
  );

  const anyBusySource = sources.some(
    (s) => s.status === "queued" || s.status === "converting",
  );

  const openFlowSteps = () => setFlowOpen(true);

  const renderStage = () => {
    if (clips.length > 0) {
      return (
        <div className="chain">
          {clips.map((clip, idx) => {
            const source = sources.find((s) => s.id === clip.mediaId);
            return (
              <Fragment key={clip.id}>
                <ClipNodeCard
                  clip={clip}
                  index={idx}
                  clipCount={clips.length}
                  source={source}
                  sources={sources}
                  width={width}
                  height={height}
                  selected={selectedId === clip.id}
                  flowOnline={flowOnline}
                  flowChecking={flowChecking}
                  flowReason={flowReason}
                  onSelect={(id) => commitSelected(id)}
                  onEffect={setEffect}
                  onParam={updateClipParam}
                  onKeepKeys={toggleKeepKeys}
                  onReverse={toggleReverse}
                  onMediaChange={changeClipMedia}
                  onMove={moveClip}
                  onDuplicate={duplicateClip}
                  onDelete={deleteClip}
                  onCheckFlow={() => void checkFlow()}
                  onShowFlowSteps={openFlowSteps}
                />
                <div className="connector">
                  <button
                    type="button"
                    className="conn-insert"
                    disabled={!firstReady}
                    title={
                      firstReady
                        ? "在这个位置插入一个复制帧片段"
                        : "先添加可用素材"
                    }
                    onClick={() => insertClipAt(idx + 1)}
                  >
                    ＋ 插入
                  </button>
                </div>
              </Fragment>
            );
          })}
          <OutputNodeView
            width={width}
            height={height}
            clips={clips}
            sources={sources}
            selected={selectedId === "output"}
            output={output}
            flowOnline={flowOnline}
            flowChecking={flowChecking}
            flowReason={flowReason}
            mismatchedCount={mismatchedSources.length}
            unboundCount={unboundSources.length}
            resizing={resizing}
            canRender={canRender}
            renderBlockReason={renderBlockReason}
            reEncodeCodec={reEncodeCodec}
            onReEncodeCodecChange={setReEncodeCodec}
            downloadName={downloadName}
            onSelect={() => commitSelected("output")}
            onResolutionChange={changeResolution}
            onResizeAll={() => void resizeAll()}
            onRender={() => void render()}
            onCancelRender={cancelRender}
            onReencode={() => void reEncode()}
            onCheckFlow={() => void checkFlow()}
            onShowFlowSteps={openFlowSteps}
            onRebindFiles={requestRebindGlobal}
          />
          <div className="add-node-row">
            <button
              type="button"
              className="add-node-btn"
              disabled={!firstReady}
              onClick={() => firstReady && addClipFromSource(firstReady.id)}
            >
              ＋ 添加片段节点
            </button>
            <span className="muted">
              {firstReady
                ? "默认取第一个可用素材，可在节点里换"
                : "没有可用素材，先在左侧添加或重试"}
            </span>
          </div>
        </div>
      );
    }

    if (userSources.length === 0) {
      return (
        <div className="empty-card" id="emptyDrop">
          <div className="empty-icon" aria-hidden="true">
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="5" width="7" height="6" rx="1.5" />
              <rect x="14" y="13" width="7" height="6" rx="1.5" />
              <path d="M10 8h2.5a1.5 1.5 0 0 1 1.5 1.5V13" />
              <path d="M6.5 11v3.5A1.5 1.5 0 0 0 8 16h6" />
            </svg>
          </div>
          <h2 className="empty-title">一条链，从素材到成片</h2>
          <p className="empty-copy">
            素材在左边，片段像卡片一样串成一条链，参数直接写在卡片里。不需要在画布上拖线、缩放找节点——插入、重排、调参都在链上完成。
          </p>
          {stepsHtml}
          <div className="empty-actions">
            <button
              type="button"
              className="btn primary big"
              onClick={() => fileInputRef.current?.click()}
            >
              ＋ 添加视频
            </button>
          </div>
          <div className="empty-foot">
            也可以点左上角「添加视频」或把视频拖进页面任意处
          </div>
        </div>
      );
    }

    if (!firstReady) {
      return (
        <div className="empty-card">
          <div className="empty-icon" aria-hidden="true">
            ⏳
          </div>
          <h2 className="empty-title">
            {anyBusySource
              ? "正在准备素材…"
              : unboundSources.length > 0
                ? "素材等待重新绑定"
                : "还没有可用素材"}
          </h2>
          <p className="empty-copy">
            {anyBusySource
              ? "正在读取封面、转换编码，就绪后即可接到链上。一个坏素材不会阻塞其他素材。"
              : unboundSources.length > 0
                ? "刷新后视频文件需要重新选择才能继续；请点左栏素材卡的「重新选择文件」或下方按钮。"
                : "当前素材都失败了。可以重试、删除，或再添加一个视频。"}
          </p>
          <div className="empty-actions">
            {unboundSources.length > 0 ? (
              <button
                type="button"
                className="btn primary"
                onClick={requestRebindGlobal}
              >
                重新绑定文件
              </button>
            ) : (
              <button
                type="button"
                className="btn primary"
                onClick={() => fileInputRef.current?.click()}
              >
                ＋ 添加视频
              </button>
            )}
          </div>
        </div>
      );
    }

    return (
      <div className="empty-card">
        {stepsHtml}
        <div className="empty-icon" aria-hidden="true">
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          >
            <path d="M12 5v14M5 12h14" />
          </svg>
        </div>
        <h2 className="empty-title">素材已就绪，把它接到链上</h2>
        <p className="empty-copy">
          每个片段节点 = 一段素材 + 一个效果 + 一组参数。链尾的「输出节点」会自动汇总时长并负责渲染。
        </p>
        <div className="empty-actions">
          <button
            type="button"
            className="btn primary big"
            onClick={() => addClipFromSource(firstReady.id)}
          >
            用「{firstReady.name}」添加第一个片段
          </button>
        </div>
        <div className="empty-foot">
          也可以在左侧素材卡上点「＋ 接到链尾」
        </div>
      </div>
    );
  };

  return (
    <div className="v3">
      <header className="v3-topbar">
        <div className="brand">
          <span className="logo">▲</span>
          datamoshhhhh
          <span className="tag">节点链</span>
        </div>
        <div className="project-bar" aria-label="工程操作">
          <input
            className="project-name-input"
            aria-label="工程名"
            title="工程名（用作导出文件名）"
            value={projectName}
            maxLength={120}
            onChange={(evt) =>
              setProjectName(evt.target.value.slice(0, 120))
            }
            onBlur={() => {
              if (!projectName.trim()) setProjectName(DEFAULT_PROJECT_NAME);
            }}
          />
          <span
            className={`save-chip ${isDirty ? "dirty" : "clean"}`}
            data-save-state={isDirty ? "dirty" : "clean"}
          >
            {isDirty ? "未保存" : "已保存"}
          </span>
          <div className="project-actions">
            <button
              type="button"
              className="btn small"
              onClick={requestNewProject}
            >
              新建
            </button>
            <button
              type="button"
              className="btn small"
              onClick={requestOpenProject}
            >
              打开
            </button>
            <button
              type="button"
              className="btn small"
              title="保存工程文件（Ctrl+S）"
              onClick={() => void saveProject(false)}
            >
              保存
            </button>
            <button
              type="button"
              className="btn small ghost"
              onClick={() => void saveProject(true)}
            >
              另存为
            </button>
          </div>
        </div>
        <div className="draft-status">
          {hasDraftContent
            ? lastSavedAt
              ? `草稿已自动保存 · ${lastSavedAt}`
              : "编辑自动保存"
            : "新项目 · 编辑自动保存"}
        </div>
        <div className="top-actions">
          {hasDraftContent && (
            <button
              type="button"
              className="btn ghost small"
              title="清空当前项目并重置为空白项目"
              onClick={requestReset}
            >
              清空项目
            </button>
          )}
          <div className="flow-wrap" ref={flowWrapRef}>
            <button
              type="button"
              className={`flow-pill ${
                flowChecking ? "checking" : flowOnline ? "up" : "down"
              }`}
              aria-haspopup="true"
              aria-expanded={flowOpen}
              onClick={() => setFlowOpen((v) => !v)}
            >
              <span className="flow-dot" />
              <span>
                {flowChecking
                  ? "光流引擎 · 检测中…"
                  : flowOnline
                    ? "光流引擎 · 已就绪"
                    : "光流引擎 · 不可用"}
              </span>
            </button>
            {flowOpen && (
              <div
                className="popover"
                role="dialog"
                aria-label="光流引擎状态"
              >
                <div className="pop-head">
                  <strong>光流引擎（浏览器内 WebGPU）</strong>
                  <span
                    className={`badge ${
                      flowChecking ? "neutral" : flowOnline ? "ok" : "neutral"
                    }`}
                  >
                    {flowChecking
                      ? "检测中…"
                      : flowOnline
                        ? "可用"
                        : "不可用"}
                  </span>
                </div>
                <p className="pop-copy">
                  只有「光流推移」效果需要它。稠密光流推理和推移合成都在本机浏览器里用 WebGPU 完成，不再依赖 Python 后端；复制帧 / 滞留帧 / 变速拉伸随时可以渲染。
                </p>
                <div className="pop-status">
                  {flowChecking
                    ? "正在检测 WebGPU 与显卡适配器…"
                    : flowOnline
                      ? `WebGPU 可用 · ${flowHealth?.device ?? "浏览器显卡"} · ${
                          flowHealth?.modelState === "ready"
                            ? "光流模型已加载（已缓存）"
                            : flowHealth?.modelState === "loading"
                              ? `光流模型加载中 ${Math.round((flowHealth.modelProgress || 0) * 100)}%`
                              : "光流模型将在首次渲染时懒加载"
                        }`
                      : `不可用 · ${flowHealth?.error ?? "当前浏览器不支持 WebGPU"}`}
                </div>
                {!flowOnline && !flowChecking && (
                  <div className="pop-steps">
                    1) 使用支持 WebGPU 的桌面版 Chrome / Edge
                    <br />
                    2) 确认浏览器与显卡驱动已启用硬件加速
                    <br />
                    3) 回到这里点「重新检测」；模型会在首次渲染光流时加载
                  </div>
                )}
                {!flowOnline && flowHealth?.detail && (
                  <details className="media-detail">
                    <summary>技术详情</summary>
                    <div>{sanitizeDetail(flowHealth.detail)}</div>
                  </details>
                )}
                <div className="pop-actions">
                  <button
                    type="button"
                    className="btn small"
                    disabled={flowChecking}
                    onClick={() => void checkFlow()}
                  >
                    重新检测
                  </button>
                  <button
                    type="button"
                    className="btn small primary"
                    onClick={() => setFlowOpen(false)}
                  >
                    关闭
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      {draftNotice && (
        <div
          className={`draft-banner ${draftNotice.kind === "corrupt" ? "corrupt" : draftNotice.kind === "restored" && draftNotice.fromBackup ? "recovered" : draftNotice.kind === "opened" ? "opened" : ""}`}
        >
          <div>
            {draftNotice.kind === "corrupt" ? (
              <>
                检测到上次草稿，但内容已损坏，无法恢复。
                {draftNotice.message ? `（${draftNotice.message}）` : ""}
              </>
            ) : draftNotice.kind === "opened" ? (
              <>
                已打开工程「{draftNotice.projectName}」：
                {draftNotice.sourceCount} 个素材、{draftNotice.clipCount} 个片段。
                {draftNotice.fileName
                  ? `（文件：${draftNotice.fileName}）`
                  : ""}
                {draftNotice.migratedFrom !== undefined
                  ? ` 已从旧版格式（schema v${draftNotice.migratedFrom}）升级到 schema v1。`
                  : ""}
                {draftNotice.warningCount
                  ? ` 已忽略或修正 ${draftNotice.warningCount} 条未知/越界字段提示。`
                  : ""}
                {unboundSources.length > 0
                  ? ` 还有 ${unboundSources.length} 个素材需要重新绑定文件；可点「重新绑定文件」按同名自动匹配，或在素材卡上逐个选择。`
                  : draftNotice.sourceCount > 0
                    ? " 素材文件已全部重新绑定。"
                    : ""}
                {output.result?.restoredNoFile
                  ? " 上次成片只恢复了记录，文件需重新渲染后才能下载。"
                  : ""}
              </>
            ) : draftNotice.fromBackup ? (
              <>
                当前草稿已损坏
                {draftNotice.backupReason
                  ? `（${draftNotice.backupReason}）`
                  : ""}
                ，已回退到上一份自动保存的草稿：
                {draftNotice.sourceCount} 个素材、{draftNotice.clipCount} 个片段。
                {draftNotice.migratedFrom !== undefined
                  ? " 已从旧版草稿格式升级到 schema v1。"
                  : ""}
                {unboundSources.length > 0
                  ? " 刷新后视频文件需要重新选择才能继续渲染。"
                  : " 素材文件已全部重新绑定。"}
                {output.result?.restoredNoFile
                  ? " 上次成片只恢复了记录，文件需重新渲染后才能下载。"
                  : ""}
              </>
            ) : (
              <>
                已恢复上次草稿：{draftNotice.sourceCount} 个素材、
                {draftNotice.clipCount} 个片段。
                {draftNotice.migratedFrom !== undefined
                  ? " 已从旧版草稿格式升级到 schema v1。"
                  : ""}
                {unboundSources.length > 0
                  ? " 刷新后视频文件需要重新选择才能继续渲染。"
                  : " 素材文件已全部重新绑定。"}
                {output.result?.restoredNoFile
                  ? " 上次成片只恢复了记录，文件需重新渲染后才能下载。"
                  : ""}
              </>
            )}
          </div>
          <div className="draft-banner-actions">
            {(draftNotice.kind === "restored" ||
              draftNotice.kind === "opened") &&
              unboundSources.length > 0 && (
                <button
                  type="button"
                  className="btn small primary"
                  onClick={requestRebindGlobal}
                >
                  重新绑定文件
                </button>
              )}
            <button
              type="button"
              className="btn small ghost"
              onClick={() => setDraftNotice(null)}
            >
              知道了
            </button>
          </div>
        </div>
      )}

      {projectBanner && (
        <div
          className={`draft-banner project-banner ${projectBanner.kind === "error" ? "corrupt" : ""}`}
          data-error-code={projectBanner.code ?? ""}
        >
          <div>{projectBanner.message}</div>
          <div className="draft-banner-actions">
            <button
              type="button"
              className="btn small ghost"
              onClick={() => setProjectBanner(null)}
            >
              知道了
            </button>
          </div>
        </div>
      )}

      <div className="workspace">
        <SourceShelf
          width={width}
          height={height}
          sources={sources}
          selectedClip={selectedClip}
          importNotice={importNotice}
          onAddClick={() => fileInputRef.current?.click()}
          onAddClip={(id) => addClipFromSource(id)}
          onInsertAfterSelected={insertClipAfterSelected}
          onDelete={requestDeleteSource}
          onRetry={retrySource}
          onRebind={requestRebind}
        />

        <main className="stage" aria-label="节点链">
          <div className="stage-head">
            <div>
              <div className="stage-title">
                节点链{" "}
                <span className="muted stage-sub-inline">
                  · 顺序即渲染顺序
                </span>
              </div>
              <div className="stage-sub">
                自动布局 · 连线由系统维护，插入 / ↑↓ 即可重排 · 不需要手工接线
              </div>
            </div>
          </div>
          {renderStage()}
        </main>

        <Inspector
          selectedClip={selectedClip}
          selectedIndex={selectedIndex}
          clips={clips}
          sources={sources}
          width={width}
          height={height}
          selectedId={selectedId}
          output={output}
          flowOnline={flowOnline}
          flowChecking={flowChecking}
          flowReason={flowReason}
          canRender={canRender}
          renderBlockReason={renderBlockReason}
          downloadName={downloadName}
          onSelectOutput={() => {
            commitSelected("output");
            window.requestAnimationFrame(() => {
              document
                .querySelector('[data-node="output"]')
                ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
            });
          }}
          onMove={moveClip}
          onDuplicate={duplicateClip}
          onDelete={deleteClip}
          onEffect={setEffect}
          onCheckFlow={() => void checkFlow()}
          onShowFlowSteps={openFlowSteps}
          onRender={() => void render()}
        />
      </div>

      {modal && (
        <div
          className="modal-backdrop"
          onMouseDown={(evt) => {
            if (evt.target === evt.currentTarget) {
              const onCancel = modal.onCancel;
              setModal(null);
              onCancel?.();
            }
          }}
        >
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="modalTitle"
          >
            <h2 id="modalTitle">{modal.title}</h2>
            <p>{modal.body}</p>
            <div className="modal-actions">
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  const onCancel = modal.onCancel;
                  setModal(null);
                  onCancel?.();
                }}
              >
                取消
              </button>
              <button
                type="button"
                className={`btn small ${modal.danger ? "danger" : "primary"}`}
                onClick={modal.onConfirm}
              >
                {modal.confirmText}
              </button>
            </div>
          </div>
        </div>
      )}

      {dragKind && (
        <div className="v3-drop-overlay" data-drop-kind={dragKind}>
          {dropHintOf(dragKind)}
        </div>
      )}

      <div className="toast-wrap" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className="toast">
            {t.msg}
          </div>
        ))}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="video/*"
        multiple
        onChange={onUpload}
        hidden
      />
      <input
        ref={rebindInputRef}
        type="file"
        accept="video/*"
        multiple
        onChange={onRebindInput}
        hidden
      />
      <input
        ref={openProjectInputRef}
        type="file"
        accept=".json,.dmproj,application/json"
        onChange={onProjectFileInput}
        hidden
      />
    </div>
  );
};

const friendlyRenderError = (e: unknown) => {
  const raw = errorMessageOf(e);
  if (/没有可用的帧数据|没有生成任何帧/i.test(raw))
    return "时间线没有生成可用的帧，请检查片段区间与素材是否就绪。";
  return "渲染失败，请检查素材与片段设置后重试。";
};

