import {
  parseProject,
  projectErrorText,
  sanitizeProjectFileName,
  serializeProject,
  PROJECT_FILE_EXTENSION,
  type ParseSuccess,
  type ProjectError,
  type ProjectSerializeInput,
} from "./projectFile";

type PermissionState = "granted" | "denied" | "prompt";

export type FsWritable = {
  write(data: string | Blob | BufferSource): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
};

export type FsFileHandle = {
  name?: string;
  getFile(): Promise<File>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<FsWritable>;
  queryPermission?: (descriptor?: {
    mode?: "read" | "readwrite";
  }) => Promise<PermissionState>;
  requestPermission?: (descriptor?: {
    mode?: "read" | "readwrite";
  }) => Promise<PermissionState>;
};

type SavePickerOptions = {
  suggestedName?: string;
  types?: Array<{
    description?: string;
    accept: Record<string, string[]>;
  }>;
  excludeAcceptAllOption?: boolean;
};

type OpenPickerOptions = {
  multiple?: boolean;
  types?: Array<{
    description?: string;
    accept: Record<string, string[]>;
  }>;
  excludeAcceptAllOption?: boolean;
};

type WindowWithFsa = Window & {
  showSaveFilePicker?: (options?: SavePickerOptions) => Promise<FsFileHandle>;
  showOpenFilePicker?: (options?: OpenPickerOptions) => Promise<FsFileHandle[]>;
};

const PROJECT_PICKER_TYPES = [
  {
    description: "datamoshhhhh 工程文件",
    accept: { "application/json": [".json", PROJECT_FILE_EXTENSION] },
  },
];

export const supportsFileSystemAccess = () => {
  const w = window as WindowWithFsa;
  return (
    typeof w.showSaveFilePicker === "function" ||
    typeof w.showOpenFilePicker === "function"
  );
};

export const isProjectFileName = (name: string) =>
  /\.(dmproj\.json|dmproj|json)$/i.test(name.trim());

export const isAbortLike = (e: unknown) => {
  if (!e || typeof e !== "object") return false;
  const name = (e as { name?: string }).name;
  return name === "AbortError" || name === "NotAllowedError";
};

/** 先 serialize 一次并回读校验，确保写出去的内容一定能被 parseProject 读回 */
export const buildVerifiedProjectText = (
  input: ProjectSerializeInput,
): { ok: true; text: string; savedAt: string } | { ok: false; error: ProjectError } => {
  try {
    const obj = serializeProject(input);
    const text = JSON.stringify(obj, null, 2);
    const verified = parseProject(text);
    if (!verified.ok) {
      return {
        ok: false,
        error: {
          ...verified.error,
          message: `工程序列化后回读校验失败：${verified.error.message}`,
        },
      };
    }
    return { ok: true, text, savedAt: obj.savedAt };
  } catch (e) {
    return {
      ok: false,
      error: {
        code: "SERIALIZE_FAILED",
        message: "工程序列化失败，未写入任何文件。",
        detail: e instanceof Error ? e.message : String(e),
      },
    };
  }
};

export const projectDownloadName = (projectName: string) =>
  `${sanitizeProjectFileName(projectName)}${PROJECT_FILE_EXTENSION}`;

const triggerDownload = (text: string, fileName: string) => {
  const blob = new Blob([text], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }, 1000);
};

const ensureWritePermission = async (handle: FsFileHandle) => {
  try {
    if (handle.queryPermission) {
      const state = await handle.queryPermission({ mode: "readwrite" });
      if (state === "granted") return true;
    }
    if (handle.requestPermission) {
      const state = await handle.requestPermission({ mode: "readwrite" });
      return state === "granted";
    }
  } catch {
    return false;
  }
  return true;
};

const writeHandleAtomic = async (handle: FsFileHandle, text: string) => {
  const writable = await handle.createWritable({ keepExistingData: false });
  try {
    await writable.write(text);
    // close() 才把 swap 临时文件原子替换到目标文件；失败/中止时原文件保持不变
    await writable.close();
  } catch (e) {
    try {
      await writable.abort?.(e);
    } catch {
      /* ignore */
    }
    throw e;
  }
};

export type SaveProjectResult =
  | {
      ok: true;
      method: "fsa" | "download";
      fileName: string;
      savedAt: string;
      handle?: FsFileHandle;
      notice?: string;
    }
  | { ok: false; cancelled?: boolean; error: ProjectError };

export const saveProjectWithFileSystem = async (opts: {
  input: ProjectSerializeInput;
  handle?: FsFileHandle | null;
  saveAs?: boolean;
}): Promise<SaveProjectResult> => {
  const built = buildVerifiedProjectText(opts.input);
  if (!built.ok) return { ok: false, error: built.error };
  const fileName = projectDownloadName(opts.input.name);
  const w = window as WindowWithFsa;
  const picker = w.showSaveFilePicker;

  if (typeof picker === "function") {
    let handle = !opts.saveAs && opts.handle ? opts.handle : null;
    if (!handle) {
      try {
        handle = await picker({
          suggestedName: fileName,
          types: PROJECT_PICKER_TYPES,
          excludeAcceptAllOption: false,
        });
      } catch (e) {
        if (isAbortLike(e)) {
          return {
            ok: false,
            cancelled: true,
            error: { code: "CANCELLED", message: "已取消保存。" },
          };
        }
        // 选择器不可用（如权限/安全上下文限制）时降级到下载，并明确告知
        handle = null;
      }
    }
    if (handle) {
      const permitted = await ensureWritePermission(handle);
      if (!permitted) {
        return {
          ok: false,
          error: {
            code: "PERMISSION_DENIED",
            message: "没有写入该工程文件的权限，原文件未被修改。",
          },
        };
      }
      try {
        await writeHandleAtomic(handle, built.text);
        return {
          ok: true,
          method: "fsa",
          fileName: handle.name || fileName,
          savedAt: built.savedAt,
          handle,
        };
      } catch (e) {
        return {
          ok: false,
          error: {
            code: "WRITE_FAILED",
            message:
              "保存工程文件失败，原文件已保留未被破坏；请重试或另存为。",
            detail: e instanceof Error ? e.message : String(e),
          },
        };
      }
    }
  }

  // 降级：Blob 下载。下载无法保证原子覆盖原文件，但发送前已做序列化回读校验。
  try {
    triggerDownload(built.text, fileName);
  } catch (e) {
    return {
      ok: false,
      error: {
        code: "DOWNLOAD_FAILED",
        message: "浏览器下载工程文件失败。",
        detail: e instanceof Error ? e.message : String(e),
      },
    };
  }
  return {
    ok: true,
    method: "download",
    fileName,
    savedAt: built.savedAt,
    notice: `当前浏览器不支持原子覆盖保存，已改为下载「${fileName}」；下载方式无法保证原子覆盖原工程文件。`,
  };
};

export type OpenPickerResult =
  | { ok: true; file: File; handle: FsFileHandle }
  | { ok: false; unsupported?: boolean; cancelled?: boolean; error?: ProjectError };

export const openProjectWithPicker = async (): Promise<OpenPickerResult> => {
  const w = window as WindowWithFsa;
  if (typeof w.showOpenFilePicker !== "function") {
    return { ok: false, unsupported: true };
  }
  let handles: FsFileHandle[];
  try {
    handles = await w.showOpenFilePicker({
      multiple: false,
      types: PROJECT_PICKER_TYPES,
      excludeAcceptAllOption: false,
    });
  } catch (e) {
    if (isAbortLike(e)) {
      return { ok: false, cancelled: true };
    }
    return {
      ok: false,
      unsupported: true,
      error: {
        code: "OPEN_PICKER_FAILED",
        message: "无法打开系统文件选择器，已改用文件选择框。",
        detail: e instanceof Error ? e.message : String(e),
      },
    };
  }
  const handle = handles[0];
  if (!handle) return { ok: false, cancelled: true };
  try {
    const file = await handle.getFile();
    return { ok: true, file, handle };
  } catch (e) {
    return {
      ok: false,
      error: {
        code: "READ_FAILED",
        message: "读取工程文件失败。",
        detail: e instanceof Error ? e.message : String(e),
      },
    };
  }
};

export const readAndParseProjectFile = async (
  file: File,
): Promise<{ ok: true; parsed: ParseSuccess; fileName: string } | { ok: false; error: ProjectError }> => {
  let text: string;
  try {
    text = await file.text();
  } catch (e) {
    return {
      ok: false,
      error: {
        code: "READ_FAILED",
        message: "读取工程文件失败，请确认文件可访问。",
        detail: e instanceof Error ? e.message : String(e),
      },
    };
  }
  let parsed: ParseSuccess | { ok: false; error: ProjectError };
  try {
    parsed = parseProject(text);
  } catch (e) {
    parsed = {
      ok: false,
      error: {
        code: "PARSE_CRASH",
        message: "解析工程文件时出现异常，内容可能已损坏。",
        detail: e instanceof Error ? e.message : String(e),
      },
    };
  }
  if (!parsed.ok) {
    return {
      ok: false,
      error: {
        ...parsed.error,
        message: `${projectErrorText(parsed.error)}`,
      },
    };
  }
  return { ok: true, parsed, fileName: file.name };
};
