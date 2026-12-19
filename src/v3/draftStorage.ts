import { DRAFT_KEY } from "./model";
import {
  parseProject,
  serializeProject,
  type ParseResult,
  type ProjectError,
  type ProjectSerializeInput,
  type ProjectState,
} from "./projectFile";

/** 双槽 + 临时键：cur 是当前草稿，prev 是上一份可用备份，tmp 只用于写入校验 */
export const DRAFT_PREV_KEY = `${DRAFT_KEY}:prev`;
export const DRAFT_TMP_KEY = `${DRAFT_KEY}:tmp`;

export type DraftReadResult =
  | { status: "empty" }
  | {
      status: "ok";
      state: ProjectState;
      migratedFrom?: number;
      warnings: string[];
    }
  | {
      status: "recovered-backup";
      state: ProjectState;
      currentError: ProjectError;
      migratedFrom?: number;
      warnings: string[];
    }
  | { status: "corrupt"; error: ProjectError };

export type DraftWriteResult =
  | { ok: true; savedAt: number; migratedFrom?: number }
  | { ok: false; error: ProjectError };

const storage = (): Storage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

const parseRawResult = (raw: string): ParseResult => {
  try {
    return parseProject(raw);
  } catch {
    return {
      ok: false,
      error: {
        code: "PARSE_CRASH",
        message: "工程文件解析失败，内容可能已损坏。",
      },
    };
  }
};

/** 读取草稿：cur 损坏时回退 prev（上一份可用备份），都损坏才报损坏 */
export const readDraft = (): DraftReadResult => {
  const ls = storage();
  if (!ls) return { status: "empty" };

  let curRaw: string | null = null;
  let prevRaw: string | null = null;
  try {
    curRaw = ls.getItem(DRAFT_KEY);
    prevRaw = ls.getItem(DRAFT_PREV_KEY);
  } catch {
    return { status: "empty" };
  }
  if (!curRaw && !prevRaw) return { status: "empty" };

  let currentError: ProjectError | null = null;
  if (curRaw) {
    const parsed = parseRawResult(curRaw);
    if (parsed.ok) {
      return {
        status: "ok",
        state: parsed.state,
        ...(parsed.migratedFrom !== undefined
          ? { migratedFrom: parsed.migratedFrom }
          : {}),
        warnings: parsed.warnings,
      };
    }
    currentError = parsed.error;
  } else {
    currentError = {
      code: "MISSING_CURRENT",
      message: "当前草稿槽不存在。",
    };
  }

  if (prevRaw) {
    const parsedBackup = parseRawResult(prevRaw);
    if (parsedBackup.ok) {
      return {
        status: "recovered-backup",
        state: parsedBackup.state,
        currentError: currentError ?? {
          code: "CORRUPT_CURRENT",
          message: "当前草稿内容已损坏。",
        },
        ...(parsedBackup.migratedFrom !== undefined
          ? { migratedFrom: parsedBackup.migratedFrom }
          : {}),
        warnings: parsedBackup.warnings,
      };
    }
    // prev 也坏了：优先报告更像原因的错误
    const backupError = parsedBackup.error;
    return {
      status: "corrupt",
      error: {
        code: "DRAFT_CORRUPT",
        message: `当前草稿与备份草稿都已损坏，无法恢复（当前：${currentError?.message ?? "未知错误"}；备份：${backupError.message}）。`,
      },
    };
  }

  return {
    status: "corrupt",
    error: {
      code: currentError?.code ?? "DRAFT_CORRUPT",
      message: `检测到上次草稿，但内容已损坏，无法恢复（${currentError?.message ?? "未知错误"}）。`,
    },
  };
};

/**
 * 原子写草稿：
 * 1) 序列化并回读校验；2) 写 tmp 并回读校验；3) cur 校验通过才轮换到 prev；4) 写入 cur 并确认。
 */
export const writeDraftAtomic = (
  input: ProjectSerializeInput,
): DraftWriteResult => {
  const ls = storage();
  if (!ls) {
    return {
      ok: false,
      error: { code: "STORAGE_UNAVAILABLE", message: "本地存储不可用。" },
    };
  }
  const now = Date.now();
  let text: string;
  try {
    const fileObj = serializeProject(input, { savedAt: now });
    text = JSON.stringify(fileObj);
    const verified = parseProject(text);
    if (!verified.ok) {
      return { ok: false, error: verified.error };
    }
  } catch (e) {
    return {
      ok: false,
      error: {
        code: "SERIALIZE_FAILED",
        message: "草稿序列化失败。",
        detail: e instanceof Error ? e.message : String(e),
      },
    };
  }

  try {
    ls.setItem(DRAFT_TMP_KEY, text);
    const tmpRaw = ls.getItem(DRAFT_TMP_KEY);
    if (!tmpRaw) {
      return {
        ok: false,
        error: { code: "TMP_WRITE_FAILED", message: "临时草稿写入失败。" },
      };
    }
    const tmpCheck = parseRawResult(tmpRaw);
    if (!tmpCheck.ok) {
      try {
        ls.removeItem(DRAFT_TMP_KEY);
      } catch {
        /* ignore */
      }
      return { ok: false, error: tmpCheck.error };
    }

    let curRaw: string | null = null;
    try {
      curRaw = ls.getItem(DRAFT_KEY);
    } catch {
      curRaw = null;
    }
    if (curRaw) {
      const curCheck = parseRawResult(curRaw);
      // 只有当前槽本身是可用草稿时才轮换到 prev，避免把坏内容覆盖到好备份上
      if (curCheck.ok) {
        ls.setItem(DRAFT_PREV_KEY, curRaw);
      }
    }

    ls.setItem(DRAFT_KEY, text);
    const finalRaw = ls.getItem(DRAFT_KEY);
    if (finalRaw !== text) {
      return {
        ok: false,
        error: {
          code: "CUR_WRITE_FAILED",
          message: "草稿写入后校验不一致，可能存储空间不足。",
        },
      };
    }
    try {
      ls.removeItem(DRAFT_TMP_KEY);
    } catch {
      /* ignore */
    }
    return {
      ok: true,
      savedAt: now,
      ...(tmpCheck.migratedFrom !== undefined
        ? { migratedFrom: tmpCheck.migratedFrom }
        : {}),
    };
  } catch (e) {
    try {
      ls.removeItem(DRAFT_TMP_KEY);
    } catch {
      /* ignore */
    }
    return {
      ok: false,
      error: {
        code: "STORAGE_ERROR",
        message: "写入本地草稿失败（可能是浏览器禁用了本地存储或空间不足）。",
        detail: e instanceof Error ? e.message : String(e),
      },
    };
  }
};

export const clearDraftStorage = () => {
  const ls = storage();
  if (!ls) return;
  for (const key of [DRAFT_KEY, DRAFT_PREV_KEY, DRAFT_TMP_KEY]) {
    try {
      ls.removeItem(key);
    } catch {
      /* ignore */
    }
  }
};
