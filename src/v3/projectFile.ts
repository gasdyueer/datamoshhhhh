import {
  DEFAULT_PROJECT_NAME,
  EFFECT_ORDER,
  clamp,
  even,
  normalizeClip,
  type ClipNode,
  type Effect,
  type OutputResult,
  type SelectedId,
  type SourceNode,
} from "./model";

export const PROJECT_FORMAT = "datamoshhhhh-project";
export const CURRENT_SCHEMA_VERSION = 1 as const;
export const PROJECT_FILE_EXTENSION = ".dmproj.json";
export const APP_NAME = "datamoshhhhh";
export const APP_VERSION = "0.1.0";

export type ProjectSource = {
  id: string;
  name: string;
  originalName: string;
  fileSize: number;
  lastModified: number;
  mime: string;
  frames: number;
  width: number;
  height: number;
  nativeWidth: number;
  nativeHeight: number;
  fps: number;
  durationSeconds: number;
};

export type ProjectClip = {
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
  /** 倒放；旧工程缺省视为 false（正向） */
  reverse: boolean;
};

export type ProjectLastRender = {
  version: number;
  seconds: number;
  frames: number;
  width: number;
  height: number;
  clipCount: number;
  signature: string;
  createdAt: number;
};

export type ProjectState = {
  name: string;
  width: number;
  height: number;
  sources: ProjectSource[];
  clips: ProjectClip[];
  selectedId: SelectedId;
  /** 仅记录“上次成片”的元数据提示；Blob 不进入工程文件 */
  lastRender: ProjectLastRender | null;
};

export type ProjectSerializeInput = {
  name: string;
  width: number;
  height: number;
  sources: SourceNode[];
  clips: ClipNode[];
  selectedId: SelectedId;
  result?: OutputResult | null;
};

export type ProjectEnvelopeV1 = {
  format: typeof PROJECT_FORMAT;
  schemaVersion: 1;
  savedAt: string;
  app: { name: string; version: string };
  project: {
    name: string;
    output: { width: number; height: number };
    sources: ProjectSource[];
    clips: ProjectClip[];
    selectedId: SelectedId;
    lastRender: ProjectLastRender | null;
  };
};

export type ProjectError = {
  code: string;
  message: string;
  path?: string;
  detail?: string;
};

export type ParseSuccess = {
  ok: true;
  state: ProjectState;
  migratedFrom?: number;
  warnings: string[];
};

export type ParseFailure = { ok: false; error: ProjectError };

export type ParseResult = ParseSuccess | ParseFailure;

type RawRecord = Record<string, unknown>;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isRecord = (v: unknown): v is RawRecord =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const hasOwn = (obj: object, key: string) =>
  Object.prototype.hasOwnProperty.call(obj, key);
const own = (obj: RawRecord, key: string): unknown =>
  hasOwn(obj, key) ? obj[key] : undefined;

const fail = (
  code: string,
  message: string,
  path?: string,
  detail?: string,
): ParseFailure => ({
  ok: false,
  error: {
    code,
    message,
    ...(path ? { path } : {}),
    ...(detail ? { detail } : {}),
  },
});

const cleanString = (value: unknown, fallback: string, maxLen: number) => {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, maxLen);
};

const addWarning = (warnings: string[], message: string) => {
  if (warnings.length < 24) warnings.push(message);
};

const collectUnknownKeys = (
  obj: RawRecord,
  allowed: Set<string>,
  path: string,
  warnings: string[],
) => {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (!allowed.has(key)) {
      addWarning(
        warnings,
        `已忽略未知字段：${path ? `${path}.` : ""}${key}`,
      );
    }
  }
};

export const sanitizeProjectFileName = (name: string) => {
  const base = cleanString(name, DEFAULT_PROJECT_NAME, 80)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "")
    .replace(/^[. ]+/g, "");
  const safe = base || DEFAULT_PROJECT_NAME;
  return safe.toLowerCase().endsWith(PROJECT_FILE_EXTENSION)
    ? safe.slice(0, -PROJECT_FILE_EXTENSION.length)
    : safe.toLowerCase().endsWith(".dmproj")
      ? safe.slice(0, -".dmproj".length)
      : safe;
};

const projectSourceFromLive = (source: SourceNode): ProjectSource | null => {
  if (!source || typeof source.id !== "string" || !source.id) return null;
  const pkts = Array.isArray(source.pkts) ? source.pkts : [];
  const frames = Math.max(
    0,
    Math.round(Number(source.frames) || pkts.length || 0),
  );
  const avgDur =
    pkts[0] && Number.isFinite(pkts[0].duration) && pkts[0].duration > 0
      ? pkts[0].duration
      : 0;
  const fps =
    avgDur > 0
      ? clamp(Number((1 / avgDur).toFixed(3)), 1, 240)
      : clamp(Number(source.fingerprint?.fps ?? 30) || 30, 1, 240);
  const durationSeconds =
    avgDur > 0
      ? Number((frames * avgDur).toFixed(3))
      : Number(source.fingerprint?.durationSeconds ?? frames / 30);
  return {
    id: source.id,
    name: cleanString(source.name, "视频.mp4", 200),
    originalName: cleanString(
      source.originalName || source.name,
      "视频.mp4",
      200,
    ),
    fileSize: Math.max(
      0,
      Math.round(
        Number(source.file?.size ?? source.fingerprint?.size ?? 0) || 0,
      ),
    ),
    lastModified: Math.max(
      0,
      Math.round(
        Number(
          source.file?.lastModified ?? source.fingerprint?.lastModified ?? 0,
        ) || 0,
      ),
    ),
    mime: cleanString(
      source.file?.type ?? source.fingerprint?.mime ?? "",
      "",
      120,
    ),
    frames,
    width: Math.max(0, Math.round(Number(source.width) || 0)),
    height: Math.max(0, Math.round(Number(source.height) || 0)),
    nativeWidth: Math.max(0, Math.round(Number(source.nativeWidth) || 0)),
    nativeHeight: Math.max(0, Math.round(Number(source.nativeHeight) || 0)),
    fps,
    durationSeconds: Math.max(0, Number(durationSeconds) || 0),
  };
};

const projectClipFromLive = (clip: ClipNode): ProjectClip | null => {
  if (!clip || typeof clip.id !== "string" || !clip.id) return null;
  if (typeof clip.mediaId !== "string" || !clip.mediaId) return null;
  if (!EFFECT_ORDER.includes(clip.effect)) return null;
  return {
    id: clip.id,
    mediaId: clip.mediaId,
    effect: clip.effect,
    from: Math.max(0, Math.round(Number(clip.from) || 0)),
    to: Math.max(1, Math.round(Number(clip.to) || 1)),
    rate: clamp(Number(clip.rate) || 0.5, 0.1, 4),
    duration: clamp(Math.round(Number(clip.duration) || 45), 1, 300),
    flowScale: clamp(Number(clip.flowScale ?? 0.65), 0, 2),
    flowAnchor: clamp(Number(clip.flowAnchor ?? 1), 0, 1),
    flowWindow: clamp(Math.round(Number(clip.flowWindow ?? 2)), 1, 6),
    repeat: clamp(Math.round(Number(clip.repeat) || 1), 1, 10),
    keepKeys: clip.keepKeys === true,
    reverse: clip.reverse === true,
  };
};

const lastRenderFromLive = (
  result: OutputResult | null | undefined,
): ProjectLastRender | null => {
  if (!result || typeof result !== "object") return null;
  if (!Number.isFinite(Number(result.version))) return null;
  return {
    version: Math.max(1, Math.round(Number(result.version) || 1)),
    seconds: Math.max(0, Number(result.seconds) || 0),
    frames: Math.max(0, Math.round(Number(result.frames) || 0)),
    width: Math.max(0, Math.round(Number(result.width) || 0)),
    height: Math.max(0, Math.round(Number(result.height) || 0)),
    clipCount: Math.max(0, Math.round(Number(result.clipCount) || 0)),
    signature: typeof result.signature === "string" ? result.signature : "",
    createdAt: Math.max(0, Math.round(Number(result.createdAt) || 0)),
  };
};

/** 把编辑器状态转换成可序列化的工程对象（不包含 File / Blob / 帧数据） */
export const serializeProject = (
  input: ProjectSerializeInput,
  options?: { savedAt?: number | string },
): ProjectEnvelopeV1 => {
  const rawSavedAt = options?.savedAt;
  const savedAt =
    typeof rawSavedAt === "string" && rawSavedAt
      ? rawSavedAt
      : typeof rawSavedAt === "number" && Number.isFinite(rawSavedAt)
        ? new Date(rawSavedAt).toISOString()
        : new Date().toISOString();

  const seenSourceIds = new Set<string>();
  const sources: ProjectSource[] = [];
  for (const source of input.sources ?? []) {
    if (!source || source.generated || source.status === "error") continue;
    const item = projectSourceFromLive(source);
    if (!item || seenSourceIds.has(item.id)) continue;
    seenSourceIds.add(item.id);
    sources.push(item);
  }

  const seenClipIds = new Set<string>();
  const clips: ProjectClip[] = [];
  for (const clip of input.clips ?? []) {
    if (!seenSourceIds.has(clip?.mediaId)) continue;
    const item = projectClipFromLive(clip);
    if (!item || seenClipIds.has(item.id)) continue;
    seenClipIds.add(item.id);
    clips.push(item);
  }

  let selectedId: SelectedId = null;
  if (input.selectedId === "output") selectedId = "output";
  else if (
    typeof input.selectedId === "string" &&
    seenClipIds.has(input.selectedId)
  ) {
    selectedId = input.selectedId;
  }

  const width = even(clamp(Math.round(Number(input.width) || 1920), 2, 8192));
  const height = even(
    clamp(Math.round(Number(input.height) || 1080), 2, 8192),
  );

  return {
    format: PROJECT_FORMAT,
    schemaVersion: 1,
    savedAt,
    app: { name: APP_NAME, version: APP_VERSION },
    project: {
      name: cleanString(input.name, DEFAULT_PROJECT_NAME, 120),
      output: { width, height },
      sources,
      clips,
      selectedId,
      lastRender: lastRenderFromLive(input.result),
    },
  };
};

export const serializeProjectToText = (
  input: ProjectSerializeInput,
  options?: { savedAt?: number | string; pretty?: boolean },
): string => {
  const obj = serializeProject(input, options);
  return options?.pretty === false
    ? JSON.stringify(obj)
    : JSON.stringify(obj, null, 2);
};

/** 用于比较“是否有未保存改动”的稳定签名（不包含 savedAt） */
export const projectSignature = (input: ProjectSerializeInput): string => {
  const obj = serializeProject(input, {
    savedAt: "1970-01-01T00:00:00.000Z",
  });
  return JSON.stringify(obj.project);
};


const migrateLegacyDraftToV1 = (
  raw: RawRecord,
  _warnings: string[],
): RawRecord => {
  const legacySources = own(raw, "sources");
  const legacyClips = own(raw, "clips");
  const legacyWidth = own(raw, "width");
  const legacyHeight = own(raw, "height");
  const legacyOutputResult = own(raw, "outputResult");
  const rawSavedAt = own(raw, "savedAt");
  const savedAt =
    typeof rawSavedAt === "number" && Number.isFinite(rawSavedAt)
      ? new Date(rawSavedAt).toISOString()
      : new Date().toISOString();

  const sourceList = Array.isArray(legacySources)
    ? legacySources.map((entry) => {
        if (!isRecord(entry)) return entry;
        const frames = Number(own(entry, "frames")) || 0;
        return {
          ...entry,
          fileSize: own(entry, "fileSize") ?? 0,
          lastModified: own(entry, "lastModified") ?? 0,
          mime: own(entry, "mime") ?? "",
          fps: own(entry, "fps") ?? 30,
          durationSeconds:
            own(entry, "durationSeconds") ?? Number((frames / 30).toFixed(3)),
        };
      })
    : legacySources;

  const clipList = Array.isArray(legacyClips)
    ? legacyClips.map((entry) => (isRecord(entry) ? { ...entry } : entry))
    : legacyClips;

  const project: RawRecord = {
    name:
      typeof own(raw, "name") === "string"
        ? own(raw, "name")
        : DEFAULT_PROJECT_NAME,
    output: { width: legacyWidth, height: legacyHeight },
    sources: sourceList === undefined ? [] : sourceList,
    clips: clipList === undefined ? [] : clipList,
    selectedId: own(raw, "selectedId") ?? null,
    lastRender: legacyOutputResult ?? null,
  };

  return {
    format: PROJECT_FORMAT,
    schemaVersion: 1,
    savedAt,
    app: { name: APP_NAME, version: APP_VERSION },
    project,
  };
};

type Migration = {
  from: number;
  to: number;
  migrate: (raw: RawRecord, warnings: string[]) => RawRecord;
};

/** 逐版本升级管线：以后新增 schema v2 时只需在这里追加一段迁移 */
const MIGRATIONS: Migration[] = [
  { from: 0, to: 1, migrate: migrateLegacyDraftToV1 },
];

export type MigrateSuccess = {
  ok: true;
  raw: RawRecord;
  fromVersion: number;
  migratedFrom?: number;
  warnings: string[];
};

export const migrateProjectRaw = (
  raw: unknown,
): MigrateSuccess | ParseFailure => {
  if (!isRecord(raw)) {
    return fail("INVALID_ROOT", "工程文件顶层应为一个 JSON 对象。");
  }
  const warnings: string[] = [];
  const rawFormat = own(raw, "format");
  let version: number;
  let migratedFrom: number | undefined;

  if (typeof rawFormat === "string") {
    if (rawFormat !== PROJECT_FORMAT) {
      return fail(
        "BAD_FORMAT",
        `这不是 datamoshhhhh 工程文件（format 应为「${PROJECT_FORMAT}」）。`,
        "format",
      );
    }
    const sv = own(raw, "schemaVersion");
    if (typeof sv !== "number" || !Number.isInteger(sv) || sv < 1) {
      return fail(
        "INVALID_SCHEMA_VERSION",
        "工程文件缺少有效的 schemaVersion（必须是正整数）。",
        "schemaVersion",
      );
    }
    if (sv > CURRENT_SCHEMA_VERSION) {
      return fail(
        "SCHEMA_TOO_NEW",
        `此工程由更新版本保存（schemaVersion ${sv}，当前支持 ${CURRENT_SCHEMA_VERSION}），请升级 datamoshhhhh 后再打开。`,
        "schemaVersion",
      );
    }
    version = sv;
  } else if (rawFormat === undefined) {
    const looksLegacy =
      hasOwn(raw, "sources") ||
      hasOwn(raw, "clips") ||
      hasOwn(raw, "width") ||
      hasOwn(raw, "height") ||
      hasOwn(raw, "outputResult");
    if (!looksLegacy) {
      return fail(
        "MISSING_FORMAT",
        "工程文件缺少 format 字段，这不是 datamoshhhhh 工程文件。",
        "format",
      );
    }
    version = 0;
    migratedFrom = 0;
  } else {
    return fail(
      "BAD_FORMAT",
      "工程文件的 format 字段无效，这不是 datamoshhhhh 工程文件。",
      "format",
    );
  }

  let currentRaw = raw;
  let currentVersion = version;
  while (currentVersion < CURRENT_SCHEMA_VERSION) {
    const migration = MIGRATIONS.find((m) => m.from === currentVersion);
    if (!migration) {
      return fail(
        "NO_MIGRATION",
        `无法从 schemaVersion ${currentVersion} 升级到当前版本 ${CURRENT_SCHEMA_VERSION}。`,
        "schemaVersion",
      );
    }
    currentRaw = migration.migrate(currentRaw, warnings);
    if (migratedFrom === undefined) migratedFrom = currentVersion;
    currentVersion = migration.to;
  }

  return {
    ok: true,
    raw: currentRaw,
    fromVersion: version,
    ...(migratedFrom !== undefined ? { migratedFrom } : {}),
    warnings,
  };
};

const numberField = (
  obj: RawRecord,
  key: string,
  path: string,
  opts: {
    fallback: number;
    min?: number;
    max?: number;
    integer?: boolean;
    warnings: string[];
  },
): number | ParseFailure => {
  const raw = own(obj, key);
  if (raw === undefined || raw === null) return opts.fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return fail(
      "INVALID_FIELD",
      `字段 ${path} 必须是有效数字。`,
      path,
    );
  }
  let value = opts.integer ? Math.round(raw) : raw;
  const min = opts.min ?? -Infinity;
  const max = opts.max ?? Infinity;
  const clamped = clamp(value, min, max);
  if (clamped !== value) {
    addWarning(opts.warnings, `字段 ${path} 超出范围，已调整到 ${clamped}。`);
    value = clamped;
  }
  return value;
};

const stringField = (
  obj: RawRecord,
  key: string,
  path: string,
  opts: { fallback?: string; required?: boolean; maxLen?: number },
): string | ParseFailure => {
  const raw = own(obj, key);
  if (raw === undefined || raw === null) {
    if (opts.required) {
      return fail("MISSING_FIELD", `工程文件缺少必填字段 ${path}。`, path);
    }
    return opts.fallback ?? "";
  }
  if (typeof raw !== "string") {
    return fail("INVALID_FIELD", `字段 ${path} 必须是字符串。`, path);
  }
  const value = raw.trim();
  if (!value) {
    if (opts.required) {
      return fail("MISSING_FIELD", `字段 ${path} 不能为空。`, path);
    }
    return opts.fallback ?? "";
  }
  return opts.maxLen ? value.slice(0, opts.maxLen) : value;
};

const validateV1 = (
  raw: RawRecord,
  warnings: string[],
): ParseResult => {
  collectUnknownKeys(
    raw,
    new Set(["format", "schemaVersion", "savedAt", "app", "project"]),
    "",
    warnings,
  );

  const rawProject = own(raw, "project");
  if (!isRecord(rawProject)) {
    return fail(
      "MISSING_PROJECT",
      "工程文件缺少 project 对象，无法读取工程内容。",
      "project",
    );
  }
  collectUnknownKeys(
    rawProject,
    new Set([
      "name",
      "output",
      "sources",
      "clips",
      "selectedId",
      "lastRender",
    ]),
    "project",
    warnings,
  );

  const nameRaw = own(rawProject, "name");
  let name = DEFAULT_PROJECT_NAME;
  if (typeof nameRaw === "string") {
    name = cleanString(nameRaw, DEFAULT_PROJECT_NAME, 120);
  } else if (nameRaw !== undefined && nameRaw !== null) {
    addWarning(warnings, "字段 project.name 不是字符串，已使用默认工程名。");
  }

  const rawOutput = own(rawProject, "output");
  let width = 1920;
  let height = 1080;
  if (rawOutput !== undefined && rawOutput !== null) {
    if (!isRecord(rawOutput)) {
      return fail(
        "INVALID_FIELD",
        "字段 project.output 必须是包含分辨率的对象。",
        "project.output",
      );
    }
    collectUnknownKeys(
      rawOutput,
      new Set(["width", "height"]),
      "project.output",
      warnings,
    );
    const w = numberField(rawOutput, "width", "project.output.width", {
      fallback: 1920,
      min: 2,
      max: 8192,
      integer: true,
      warnings,
    });
    if (typeof w === "object" && w !== null && "ok" in w) return w;
    const h = numberField(rawOutput, "height", "project.output.height", {
      fallback: 1080,
      min: 2,
      max: 8192,
      integer: true,
      warnings,
    });
    if (typeof h === "object" && h !== null && "ok" in h) return h;
    width = even(w as number);
    height = even(h as number);
  }

  const rawSources = own(rawProject, "sources");
  if (!Array.isArray(rawSources)) {
    return fail(
      "MISSING_FIELD",
      "工程文件缺少字段 project.sources（应为素材数组）。",
      "project.sources",
    );
  }
  const sources: ProjectSource[] = [];
  const sourceIds = new Set<string>();
  for (let i = 0; i < rawSources.length; i++) {
    const path = `project.sources[${i}]`;
    const entry = rawSources[i];
    if (!isRecord(entry)) {
      return fail(
        "INVALID_FIELD",
        `字段 ${path} 必须是素材对象。`,
        path,
      );
    }
    collectUnknownKeys(
      entry,
      new Set([
        "id",
        "name",
        "originalName",
        "fileSize",
        "lastModified",
        "mime",
        "frames",
        "width",
        "height",
        "nativeWidth",
        "nativeHeight",
        "fps",
        "durationSeconds",
      ]),
      path,
      warnings,
    );
    const id = stringField(entry, "id", `${path}.id`, {
      required: true,
      maxLen: 200,
    });
    if (typeof id !== "string") return id;
    if (sourceIds.has(id)) {
      return fail(
        "DUPLICATE_SOURCE_ID",
        `素材 id 重复：${id}`,
        `${path}.id`,
      );
    }
    sourceIds.add(id);
    const sName = stringField(entry, "name", `${path}.name`, {
      fallback: "视频.mp4",
      maxLen: 200,
    });
    if (typeof sName !== "string") return sName;
    const originalName = stringField(
      entry,
      "originalName",
      `${path}.originalName`,
      { fallback: sName, maxLen: 200 },
    );
    if (typeof originalName !== "string") return originalName;
    const mime = stringField(entry, "mime", `${path}.mime`, {
      fallback: "",
      maxLen: 120,
    });
    if (typeof mime !== "string") return mime;

    const nums: Array<[keyof ProjectSource, string, number, number, number]> =
      [
        ["fileSize", "fileSize", 0, 0, 1e15],
        ["lastModified", "lastModified", 0, 0, 1e15],
        ["frames", "frames", 0, 0, 10000000],
        ["width", "width", 0, 0, 16384],
        ["height", "height", 0, 0, 16384],
        ["nativeWidth", "nativeWidth", 0, 0, 16384],
        ["nativeHeight", "nativeHeight", 0, 0, 16384],
        ["fps", "fps", 30, 1, 240],
        ["durationSeconds", "durationSeconds", 0, 0, 1e7],
      ];
    const vals: Record<string, number> = {};
    for (const [dest, key, fallback, min, max] of nums) {
      const v = numberField(entry, key, `${path}.${key}`, {
        fallback,
        min,
        max,
        integer: !["fps", "durationSeconds"].includes(key),
        warnings,
      });
      if (typeof v === "object" && v !== null && "ok" in v) return v;
      vals[dest as string] = v as number;
    }

    sources.push({
      id,
      name: sName,
      originalName,
      fileSize: vals.fileSize,
      lastModified: vals.lastModified,
      mime,
      frames: vals.frames,
      width: vals.width,
      height: vals.height,
      nativeWidth: vals.nativeWidth,
      nativeHeight: vals.nativeHeight,
      fps: vals.fps,
      durationSeconds: vals.durationSeconds,
    });
  }

  const rawClips = own(rawProject, "clips");
  if (!Array.isArray(rawClips)) {
    return fail(
      "MISSING_FIELD",
      "工程文件缺少字段 project.clips（应为片段数组）。",
      "project.clips",
    );
  }
  const framesById = new Map(sources.map((s) => [s.id, s.frames]));
  const clips: ProjectClip[] = [];
  const clipIds = new Set<string>();
  for (let i = 0; i < rawClips.length; i++) {
    const path = `project.clips[${i}]`;
    const entry = rawClips[i];
    if (!isRecord(entry)) {
      return fail(
        "INVALID_FIELD",
        `字段 ${path} 必须是片段对象。`,
        path,
      );
    }
    collectUnknownKeys(
      entry,
      new Set([
        "id",
        "mediaId",
        "effect",
        "from",
        "to",
        "rate",
        "duration",
        "flowScale",
        "flowAnchor",
        "flowWindow",
        "repeat",
        "keepKeys",
        "reverse",
      ]),
      path,
      warnings,
    );
    const id = stringField(entry, "id", `${path}.id`, {
      required: true,
      maxLen: 200,
    });
    if (typeof id !== "string") return id;
    if (clipIds.has(id)) {
      return fail("DUPLICATE_CLIP_ID", `片段 id 重复：${id}`, `${path}.id`);
    }
    clipIds.add(id);

    const mediaId = stringField(entry, "mediaId", `${path}.mediaId`, {
      required: true,
      maxLen: 200,
    });
    if (typeof mediaId !== "string") return mediaId;
    if (!sourceIds.has(mediaId)) {
      return fail(
        "UNKNOWN_SOURCE",
        `片段引用的素材不存在（mediaId：${mediaId}）。`,
        `${path}.mediaId`,
      );
    }

    const rawEffect = own(entry, "effect");
    if (typeof rawEffect !== "string") {
      return fail(
        "MISSING_FIELD",
        `工程文件缺少字段 ${path}.effect。`,
        `${path}.effect`,
      );
    }
    if (!EFFECT_ORDER.includes(rawEffect as Effect)) {
      return fail(
        "INVALID_EFFECT",
        `片段效果无效：${rawEffect.slice(0, 40)}（只支持 copy / glide / stretch / flow）。`,
        `${path}.effect`,
      );
    }
    const effect = rawEffect as Effect;

    const rawKeepKeys = own(entry, "keepKeys");
    if (
      rawKeepKeys !== undefined &&
      rawKeepKeys !== null &&
      typeof rawKeepKeys !== "boolean"
    ) {
      return fail(
        "INVALID_FIELD",
        `字段 ${path}.keepKeys 必须是布尔值。`,
        `${path}.keepKeys`,
      );
    }
    const rawReverse = own(entry, "reverse");
    if (
      rawReverse !== undefined &&
      rawReverse !== null &&
      typeof rawReverse !== "boolean"
    ) {
      return fail(
        "INVALID_FIELD",
        `字段 ${path}.reverse 必须是布尔值。`,
        `${path}.reverse`,
      );
    }

    const frames = Math.max(1, framesById.get(mediaId) ?? 1);
    const numDefaults: Array<[string, number, number, number, boolean]> = [
      ["from", 0, 0, frames - 1, true],
      ["to", frames, 1, frames, true],
      ["rate", 0.5, 0.1, 4, false],
      ["duration", 45, 1, 300, true],
      ["flowScale", 0.65, 0, 2, false],
      ["flowAnchor", 1, 0, 1, false],
      ["flowWindow", 2, 1, 6, true],
      ["repeat", 1, 1, 10, true],
    ];
    const values: Record<string, number> = {};
    for (const [key, fallback, min, max, integer] of numDefaults) {
      const v = numberField(entry, key, `${path}.${key}`, {
        fallback,
        min,
        max,
        integer,
        warnings,
      });
      if (typeof v === "object" && v !== null && "ok" in v) return v;
      values[key] = v as number;
    }

    const baseClip: ClipNode = {
      id,
      mediaId,
      effect,
      from: values.from,
      to: values.to,
      rate: values.rate,
      duration: values.duration,
      flowScale: values.flowScale,
      flowAnchor: values.flowAnchor,
      flowWindow: values.flowWindow,
      repeat: values.repeat,
      keepKeys: rawKeepKeys === true,
      reverse: rawReverse === true,
    };
    const normalized = normalizeClip(baseClip, frames);
    clips.push({
      id: normalized.id,
      mediaId: normalized.mediaId,
      effect: normalized.effect,
      from: normalized.from,
      to: normalized.to,
      rate: normalized.rate,
      duration: normalized.duration,
      flowScale: normalized.flowScale,
      flowAnchor: normalized.flowAnchor,
      flowWindow: normalized.flowWindow,
      repeat: normalized.repeat,
      keepKeys: normalized.keepKeys,
      reverse: normalized.reverse,
    });
  }

  const rawSelected = own(rawProject, "selectedId");
  let selectedId: SelectedId = null;
  if (rawSelected === undefined || rawSelected === null) {
    selectedId = null;
  } else if (typeof rawSelected !== "string") {
    return fail(
      "INVALID_FIELD",
      "字段 project.selectedId 必须是字符串或 null。",
      "project.selectedId",
    );
  } else if (rawSelected === "output" || clipIds.has(rawSelected)) {
    selectedId = rawSelected;
  } else if (rawSelected === "") {
    selectedId = null;
  } else {
    addWarning(warnings, "选中项引用的片段不存在，已清除选中状态。");
    selectedId = null;
  }

  let lastRender: ProjectLastRender | null = null;
  const rawLastRender = own(rawProject, "lastRender");
  if (rawLastRender !== undefined && rawLastRender !== null) {
    if (!isRecord(rawLastRender)) {
      addWarning(warnings, "字段 project.lastRender 不是对象，已忽略成片记录。");
    } else {
      const versionRaw = own(rawLastRender, "version");
      if (
        typeof versionRaw !== "number" ||
        !Number.isFinite(versionRaw) ||
        versionRaw < 1
      ) {
        addWarning(warnings, "字段 project.lastRender.version 无效，已忽略成片记录。");
      } else {
        collectUnknownKeys(
          rawLastRender,
          new Set([
            "version",
            "seconds",
            "frames",
            "width",
            "height",
            "clipCount",
            "signature",
            "createdAt",
          ]),
          "project.lastRender",
          warnings,
        );
        const lrNum = (
          key: string,
          fallback: number,
          min: number,
          max: number,
          integer: boolean,
        ) => {
          const v = numberField(
            rawLastRender,
            key,
            `project.lastRender.${key}`,
            { fallback, min, max, integer, warnings },
          );
          return typeof v === "number" ? v : fallback;
        };
        const signatureRaw = own(rawLastRender, "signature");
        lastRender = {
          version: Math.max(1, Math.round(versionRaw)),
          seconds: lrNum("seconds", 0, 0, 1e7, false),
          frames: lrNum("frames", 0, 0, 1e9, true),
          width: lrNum("width", width, 0, 8192, true),
          height: lrNum("height", height, 0, 8192, true),
          clipCount: lrNum("clipCount", clips.length, 0, 1e6, true),
          signature: typeof signatureRaw === "string" ? signatureRaw.slice(0, 2000) : "",
          createdAt: lrNum("createdAt", 0, 0, 1e15, true),
        };
      }
    }
  }

  return {
    ok: true,
    state: {
      name,
      width,
      height,
      sources,
      clips,
      selectedId,
      lastRender,
    },
    warnings,
  };
};

/**
 * 解析并校验工程 JSON（同时支持旧版草稿格式的读取迁移）。
 * 成功返回可安全使用的规范状态；失败返回结构化中文错误，不抛异常。
 */
export const parseProject = (input: string | unknown): ParseResult => {
  let raw: unknown = input;
  if (typeof input === "string") {
    const text = input.trim();
    if (!text) {
      return fail("EMPTY_FILE", "工程文件是空的，无法读取。");
    }
    try {
      raw = JSON.parse(text) as unknown;
    } catch (e) {
      const detail =
        e instanceof Error ? e.message.slice(0, 160) : "JSON 解析失败";
      return fail(
        "INVALID_JSON",
        "工程文件不是有效的 JSON，内容可能已损坏。",
        undefined,
        detail,
      );
    }
  }
  if (!isRecord(raw)) {
    return fail("INVALID_ROOT", "工程文件顶层应为一个 JSON 对象。");
  }

  const migrated = migrateProjectRaw(raw);
  if (!migrated.ok) return migrated;

  const validated = validateV1(migrated.raw, migrated.warnings);
  if (!validated.ok) return validated;

  return {
    ok: true,
    state: validated.state,
    ...(migrated.migratedFrom !== undefined
      ? { migratedFrom: migrated.migratedFrom }
      : {}),
    warnings: migrated.warnings,
  };
};

export const projectErrorText = (error: ProjectError) => {
  const path = error.path ? `（字段：${error.path}）` : "";
  return `${error.message}${path}`;
};
