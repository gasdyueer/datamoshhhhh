import { useEffect, useRef } from "react";

import {
  clipStats,
  COMMON_DOCS,
  EFFECTS,
  formatSeconds,
  totalStats,
  type ClipNode,
  type OutputNode,
  type SourceNode,
} from "./model";

const PINK_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z/D/PwAG/gL+kr3ExQAAABBkZUJHRDI1N0RGRDMwMTRDOTQyNjg5W1gAAAAASUVORK5CYII=";

const VideoFrame = ({ src, time }: { src: string; time: number }) => {
  const ref = useRef<HTMLVideoElement | null>(null);
  const apply = () => {
    const el = ref.current;
    if (!el) return;
    const t = Number.isFinite(time) ? Math.max(0, time) : 0;
    try {
      if (Math.abs(el.currentTime - t) > 0.005) el.currentTime = t;
    } catch {
      /* seek 尚未就绪时忽略 */
    }
  };
  useEffect(apply, [time, src]);
  return (
    <video
      ref={ref}
      src={src}
      muted
      playsInline
      preload="metadata"
      onLoadedMetadata={apply}
    />
  );
};

export const Inspector = ({
  selectedClip,
  selectedIndex,
  clips,
  sources,
  width,
  height,
  selectedId,
  output,
  flowOnline,
  flowChecking,
  flowReason,
  canRender,
  renderBlockReason,
  downloadName,
  onSelectOutput,
  onMove,
  onDuplicate,
  onDelete,
  onEffect,
  onCheckFlow,
  onShowFlowSteps,
  onRender,
}: {
  selectedClip: ClipNode | null;
  selectedIndex: number;
  clips: ClipNode[];
  sources: SourceNode[];
  width: number;
  height: number;
  selectedId: string | "output" | null;
  output: OutputNode;
  flowOnline: boolean;
  flowChecking: boolean;
  flowReason: string;
  canRender: boolean;
  renderBlockReason: string;
  downloadName: string;
  onSelectOutput: () => void;
  onMove: (id: string, dir: -1 | 1) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
  onEffect: (id: string, effect: ClipNode["effect"]) => void;
  onCheckFlow: () => void;
  onShowFlowSteps: () => void;
  onRender: () => void;
}) => {
  if (selectedClip) {
    const clip = selectedClip;
    const source = sources.find((s) => s.id === clip.mediaId);
    const stats = clipStats(clip, source);
    const doc = EFFECTS[clip.effect];
    const frames = Math.max(1, source?.frames || 1);
    const avgDur = source?.pkts[0]?.duration ?? 1 / 30;
    const srcTime = (frame: number) => formatSeconds(frame * avgDur);
    const reversed = clip.reverse === true;
    const flowOffline = clip.effect === "flow" && !flowOnline;
    // 预览显示成片第一帧对应的源帧：倒放时是源区间最后一帧 to-1
    const firstOutputFrame =
      reversed && clip.effect !== "glide" ? clip.to - 1 : clip.from;
    const srcFrameTime = firstOutputFrame * avgDur;

    let startSeconds = 0;
    for (let i = 0; i < selectedIndex && i < clips.length; i++) {
      const c = clips[i];
      startSeconds += clipStats(
        c,
        sources.find((s) => s.id === c.mediaId),
      ).seconds;
    }

    const rangeUi =
      clip.effect === "glide" ? (
        <div className="range-block">
          <div className="range-labels">
            <span>
              冻结帧 <b>{clip.from}</b>
              {reversed ? " · 倒放" : ""}
            </span>
            <span>
              冻结 <b>{clip.duration}</b> 帧
            </span>
          </div>
          <div className="range-track">
            <span
              className="range-mark"
              style={{
                left: `${frames > 1 ? (clip.from / (frames - 1)) * 100 : 0}%`,
              }}
            />
          </div>
          <div className="range-sub">
            <span>
              第 {clip.from} 帧 · {srcTime(clip.from)} 秒
            </span>
            <span>输出约 {formatSeconds(stats.seconds)} 秒</span>
          </div>
        </div>
      ) : (
        <div className="range-block">
          <div className="range-labels">
            {reversed ? (
              <>
                <span>
                  倒放起点 <b>{clip.to - 1}</b> 帧 ·{" "}
                  {srcTime(clip.to - 1)}s
                </span>
                <span>
                  倒放终点 <b>{clip.from}</b> 帧 · {srcTime(clip.from)}s
                </span>
              </>
            ) : (
              <>
                <span>
                  起点 <b>{clip.from}</b> 帧 · {srcTime(clip.from)}s
                </span>
                <span>
                  终点 <b>{clip.to}</b> 帧 · {srcTime(clip.to)}s
                </span>
              </>
            )}
          </div>
          <div className="range-track">
            <span
              className="range-fill"
              style={{
                left: `${(clip.from / frames) * 100}%`,
                width: `${Math.max(
                  0.5,
                  ((clip.to - clip.from) / frames) * 100,
                )}%`,
              }}
            />
          </div>
          <div className="range-sub">
            <span>
              取 [{clip.from}, {clip.to}){reversed ? "（倒序）" : ""} ·{" "}
              {clip.to - clip.from} 帧
            </span>
            <span>
              {reversed
                ? `输出：源 ${clip.to - 1} → ${clip.from}`
                : "半开区间，终点不含"}
            </span>
          </div>
        </div>
      );

    return (
      <aside className="panel inspector-panel" aria-label="检查器与预览">
        <div className="panel-head">
          <div className="panel-title">
            检查器 <span className="count-chip">片段 {selectedIndex + 1}</span>
          </div>
          <span className="badge neutral">点击链上卡片切换</span>
        </div>
        <div className="insp-body">
          <div className="insp-preview">
            {source && source.status === "ready" && source.url ? (
              <VideoFrame src={source.url} time={srcFrameTime} />
            ) : (
              <img src={source?.poster || PINK_PNG} alt="" />
            )}
            <span className="insp-overlay tl">{doc.name}</span>
            <span className="insp-overlay tr">
              示意预览{reversed ? " · 倒放" : ""}
            </span>
            <span className="insp-overlay bl">
              {clip.effect === "glide"
                ? `源帧 ${clip.from}（冻结${reversed ? " · 倒放" : ""}）`
                : reversed
                  ? `倒放首帧 · 源帧 ${clip.to - 1}`
                  : `源帧 ${clip.from}`}
            </span>
          </div>
          <div className="preview-note">
            示意预览只显示源帧位置，成片效果以渲染为准。
          </div>

          {flowOffline && (
            <div className="callout warn">
              <div>
                <strong>
                  {flowChecking
                    ? "正在检测 WebGPU 光流引擎…"
                    : "光流引擎不可用，当前预览只是原素材示意。"}
                </strong>
                {!flowChecking && flowReason ? `（${flowReason}）` : ""}
              </div>
              <div className="callout-actions">
                <button
                  type="button"
                  className="btn small"
                  disabled={flowChecking}
                  onClick={onCheckFlow}
                >
                  重新检测
                </button>
                <button
                  type="button"
                  className="btn small"
                  onClick={onShowFlowSteps}
                >
                  引擎说明
                </button>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => onEffect(clip.id, "glide")}
                >
                  先改成滞留帧
                </button>
              </div>
            </div>
          )}

          {rangeUi}

          <div className="insp-grid">
            <div className="insp-kv">
              <span className="k">素材</span>
              <span className="v">{source?.name ?? "缺失素材"}</span>
            </div>
            <div className="insp-kv">
              <span className="k">效果</span>
              <span className="v">{doc.name}</span>
            </div>
            <div className="insp-kv">
              <span className="k">播放方向</span>
              <span className="v">
                {reversed
                  ? clip.effect === "glide"
                    ? "倒放（冻结帧不变）"
                    : `倒放（源 ${clip.to - 1} → ${clip.from}）`
                  : clip.effect === "glide"
                    ? "正向"
                    : `正向（源 ${clip.from} → ${clip.to - 1}）`}
              </span>
            </div>
            <div className="insp-kv">
              <span className="k">本段时长（含重复）</span>
              <span className="v mono">
                {formatSeconds(stats.seconds)} 秒 · {stats.totalFrames} 帧
              </span>
            </div>
            <div className="insp-kv">
              <span className="k">保留关键帧</span>
              <span className="v">
                {clip.keepKeys ? "保留（形变更轻）" : "丢弃（撕裂最强）"}
              </span>
            </div>
            <div className="insp-kv">
              <span className="k">整个片段重复</span>
              <span className="v mono">× {clip.repeat}</span>
            </div>
            <div className="insp-kv">
              <span className="k">成片内位置</span>
              <span className="v mono">
                {startSeconds.toFixed(2)} –{" "}
                {(startSeconds + stats.seconds).toFixed(2)} 秒
              </span>
            </div>
          </div>

          <details className="doc-card" open>
            <summary>{doc.name} · 原理与怎么调</summary>
            <div className="doc-summary">{doc.summary}</div>
            <dl>
              {[...doc.params, ...COMMON_DOCS].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
            <div className="doc-tip">怎么调：{doc.tip}</div>
          </details>

          <div className="insp-actions">
            <button
              type="button"
              className="btn small"
              disabled={selectedIndex === 0}
              onClick={() => onMove(clip.id, -1)}
            >
              ↑ 上移
            </button>
            <button
              type="button"
              className="btn small"
              disabled={selectedIndex === clips.length - 1}
              onClick={() => onMove(clip.id, 1)}
            >
              ↓ 下移
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => onDuplicate(clip.id)}
            >
              复制
            </button>
            <button
              type="button"
              className="btn small danger"
              onClick={() => onDelete(clip.id)}
            >
              删除
            </button>
          </div>
        </div>
      </aside>
    );
  }

  if (selectedId === "output") {
    const stats = totalStats(clips, sources);
    const result = output.result;
    const resultFileUrl =
      result && !result.restoredNoFile && result.url ? result.url : "";
    return (
      <aside className="panel inspector-panel" aria-label="检查器与预览">
        <div className="panel-head">
          <div className="panel-title">
            检查器 <span className="count-chip">输出节点</span>
          </div>
        </div>
        <div className="insp-body">
          <div className="insp-preview">
            {resultFileUrl ? (
              <video src={resultFileUrl} controls muted playsInline />
            ) : (
              <div className="insp-placeholder">
                还没有成片 · 点链尾「渲染视频」
              </div>
            )}
            <span className="insp-overlay tl">
              成片{result ? ` v${result.version}` : ""}
            </span>
            <span className="insp-overlay tr">输出预览</span>
          </div>
          <div className="insp-grid">
            <div className="insp-kv">
              <span className="k">总时长（约）</span>
              <span className="v mono">{formatSeconds(stats.seconds)} 秒</span>
            </div>
            <div className="insp-kv">
              <span className="k">总帧数</span>
              <span className="v mono">{stats.frames} 帧</span>
            </div>
            <div className="insp-kv">
              <span className="k">分辨率</span>
              <span className="v mono">
                {width}×{height}
              </span>
            </div>
            <div className="insp-kv">
              <span className="k">片段数</span>
              <span className="v mono">{clips.length}</span>
            </div>
          </div>
          <div className="callout info">
            <span>
              <strong>输出节点就是链尾。</strong>{" "}
              无需手动连线：链上所有片段按顺序汇入这里；渲染进度、取消与旧成片都留在这个节点里。
            </span>
          </div>
          <div className="insp-actions">
            <button
              type="button"
              className="btn small primary"
              disabled={!canRender}
              title={canRender ? "渲染视频" : renderBlockReason}
              onClick={onRender}
            >
              渲染视频
            </button>
            {resultFileUrl ? (
              <a
                className="btn small"
                href={resultFileUrl}
                download={downloadName}
              >
                下载视频
              </a>
            ) : (
              <span className="muted small-note">暂无成片文件</span>
            )}
          </div>
          <button
            type="button"
            className="btn small ghost"
            onClick={onSelectOutput}
          >
            在链上定位输出节点
          </button>
        </div>
      </aside>
    );
  }

  return (
    <aside className="panel inspector-panel" aria-label="检查器与预览">
      <div className="panel-head">
        <div className="panel-title">检查器</div>
      </div>
      <div className="insp-body">
        <div className="insp-empty">
          <div className="callout info">
            <span>点击链上任意片段，查看源帧预览、区间和效果说明。</span>
          </div>
          <div className="tips-card">
            <h3>这条链怎么用</h3>
            <ul>
              <li>
                <b>添加</b>：左侧素材卡点「接到链尾」，或在连接线中间点「＋
                插入」。
              </li>
              <li>
                <b>调参</b>：效果切换和滑条/数字都写在节点卡片里，改完立刻更新成片时长。
              </li>
              <li>
                <b>重排</b>：点卡片上的 <span className="mono">↑ ↓</span>
                ，链会自动重排连线。
              </li>
              <li>
                <b>渲染</b>：链尾输出节点显示总时长、阻断项与分阶段进度，可随时取消。
              </li>
              <li>
                <b>恢复</b>：编辑会自动存草稿，刷新后恢复时间线与参数；素材文件需要重新选择绑定。
              </li>
            </ul>
          </div>
          <div className="tips-card">
            <h3>为什么不做自由 2D 画布？</h3>
            <ul>
              <li>
                渲染器只支持一条串行链路，自由连线不能带来分支表达力，只会制造连错、断线、缩放迷路。
              </li>
              <li>
                连线在这里只做<b>视觉提示</b>（系统自动维护、不可拉断），顺序用插入点和 ↑↓ 调整。
              </li>
              <li>
                卡片内嵌参数 + 固定自动布局，任何屏幕宽度下都能找到节点。
              </li>
            </ul>
          </div>
        </div>
      </div>
    </aside>
  );
};
