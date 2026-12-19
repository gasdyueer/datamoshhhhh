/**
 * 光流 datamosh 后端调用封装。
 *
 * 后端是 flow_dmosh/server.py（Python + RIFE + ffmpeg），
 * 经 vite 代理挂在 /flow-api 下。
 *
 * 计算在本机 python 进程里跑，因为浏览器里没法直接调 RIFE；
 * 生成好的片段再读回来，当作普通素材塞进时间线。
 */

const BASE = "/flow-api";

export type FlowHealth = {
  ok: boolean;
  device?: string;
  rife?: string;
  error?: string;
  detail?: string;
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

export const checkFlowHealth = async (
  signal?: AbortSignal,
): Promise<FlowHealth> => {
  try {
    const res = await fetch(`${BASE}/health`, { signal });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      const raw = (j as { error?: string }).error ?? `HTTP ${res.status}`;
      return {
        ok: false,
        error:
          res.status >= 500
            ? "光流后端未启动或无法连接"
            : "光流后端返回异常",
        detail: raw,
      };
    }
    return (await res.json()) as FlowHealth;
  } catch (e) {
    if (isAbortError(e)) {
      return { ok: false, error: "检测已取消", detail: "aborted" };
    }
    return {
      ok: false,
      error: "光流后端未启动或无法连接",
      detail: e instanceof Error ? e.message : String(e),
    };
  }
};

/** 把浏览器里的文件交给后端（后端只能按路径读盘）。 */
export const uploadForFlow = async (
  file: File,
  signal?: AbortSignal,
): Promise<string> => {
  let res: Response;
  try {
    res = await fetch(`${BASE}/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Filename": encodeURIComponent(file.name),
      },
      body: file,
      signal,
    });
  } catch (e) {
    if (isAbortError(e)) throw e;
    throw new FlowRequestError(
      "上传素材到光流后端失败，请确认本机后端已启动。",
      e instanceof Error ? e.message : String(e),
    );
  }
  if (!res.ok) {
    throw new FlowRequestError(
      res.status === 502 || res.status === 503
        ? "光流后端未启动或无法连接。"
        : "上传素材到光流后端失败。",
      `HTTP ${res.status}`,
    );
  }
  const { path } = (await res.json()) as { path: string };
  return path;
};

export type FlowRequest = {
  source: string;
  in_frame: number;
  out_frame: number;
  width: number;
  height: number;
  fps: number;
  warp_scale: number;
  anchor: number;
  window: number;
};

/** 跑一次光流 datamosh，返回 mp4 的 Blob。 */
export const runFlowDatamosh = async (
  req: FlowRequest,
  signal?: AbortSignal,
): Promise<Blob> => {
  let res: Response;
  try {
    res = await fetch(`${BASE}/datamosh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...req, mode: "compose", fill: 1.0 }),
      signal,
    });
  } catch (e) {
    if (isAbortError(e)) throw e;
    throw new FlowRequestError(
      "连接光流后端失败，请确认本机后端已启动。",
      e instanceof Error ? e.message : String(e),
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let friendly = "光流计算失败。";
    if (res.status === 502 || res.status === 503) {
      friendly = "光流后端未启动或无法连接。";
    } else if (res.status === 500) {
      friendly = "光流计算失败，可能是帧范围超出素材长度或时窗过大。";
    }
    throw new FlowRequestError(friendly, `HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return await res.blob();
};
