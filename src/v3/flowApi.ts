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
};

export const checkFlowHealth = async (): Promise<FlowHealth> => {
  try {
    const res = await fetch(`${BASE}/health`);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      return { ok: false, error: j.error ?? `HTTP ${res.status}` };
    }
    return (await res.json()) as FlowHealth;
  } catch (e) {
    return { ok: false, error: `${e}` };
  }
};

/** 把浏览器里的文件交给后端（后端只能按路径读盘）。 */
export const uploadForFlow = async (file: File): Promise<string> => {
  const res = await fetch(`${BASE}/upload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Filename": encodeURIComponent(file.name),
    },
    body: file,
  });
  if (!res.ok) {
    throw new Error(`上传失败：HTTP ${res.status}`);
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
export const runFlowDatamosh = async (req: FlowRequest): Promise<Blob> => {
  const res = await fetch(`${BASE}/datamosh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...req, mode: "compose", fill: 1.0 }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`光流渲染失败：HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return await res.blob();
};
