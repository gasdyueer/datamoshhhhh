import { useEffect, useState } from "react";
import { VIDEO_CODECS, type VideoCodec } from "mediabunny";

import { NumberInput } from "./NumberInput";
import {
  formatSeconds,
  RESOLUTIONS,
  sanitizeDetail,
  timelineSignature,
  totalStats,
  type ClipNode,
  type OutputNode as OutputNodeState,
  type SourceNode,
} from "./model";

const CODEC_LABELS: Record<string, string> = {
  avc: "H.264（最兼容，推荐）",
  hevc: "H.265（更小，兼容性一般）",
  vp9: "WebM/VP9（网页常用）",
  av1: "AV1（新，编码慢）",
  vp8: "VP8（旧网页格式）",
  prores: "ProRes（仅部分浏览器支持）",
};

export const OutputNode = ({
  width,
  height,
  clips,
  sources,
  selected,
  output,
  flowOnline,
  flowChecking,
  flowReason,
  mismatchedCount,
  unboundCount,
  resizing,
  canRender,
  renderBlockReason,
  reEncodeCodec,
  onReEncodeCodecChange,
  downloadName,
  onSelect,
  onResolutionChange,
  onResizeAll,
  onRender,
  onCancelRender,
  onReencode,
  onCheckFlow,
  onShowFlowSteps,
  onRebindFiles,
}: {
  width: number;
  height: number;
  clips: ClipNode[];
  sources: SourceNode[];
  selected: boolean;
  output: OutputNodeState;
  flowOnline: boolean;
  flowChecking: boolean;
  flowReason: string;
  mismatchedCount: number;
  unboundCount: number;
  resizing: { active: boolean; done: number; total: number };
  canRender: boolean;
  renderBlockReason: string;
  reEncodeCodec: VideoCodec;
  onReEncodeCodecChange: (codec: VideoCodec) => void;
  downloadName: string;
  onSelect: () => void;
  onResolutionChange: (w: number, h: number) => void;
  onResizeAll: () => void;
  onRender: () => void;
  onCancelRender: () => void;
  onReencode: () => void;
  onCheckFlow: () => void;
  onShowFlowSteps: () => void;
  onRebindFiles: () => void;
}) => {
  const stats = totalStats(clips, sources);
  const flowClipCount = clips.filter((c) => c.effect === "flow").length;
  const blockedFlow = flowClipCount > 0 && !flowOnline;
  const preset = RESOLUTIONS.find((r) => r.w === width && r.h === height);
  const [customOpen, setCustomOpen] = useState(!preset);
  const [customWidth, setCustomWidth] = useState(width);
  const [customHeight, setCustomHeight] = useState(height);
  useEffect(() => {
    setCustomWidth(width);
    setCustomHeight(height);
  }, [width, height]);
  const showCustom = customOpen || !preset;
  const resValue = showCustom ? "custom" : (preset?.value ?? "custom");
  const rendering = output.status === "rendering";
  const pct = Math.round(Math.min(1, Math.max(0, output.progress)) * 100);
  const inFlow = output.stageKind === "flow";
  const inWrite = output.stageKind === "write";
  const result = output.result;
  const stale =
    !!result && result.signature !== timelineSignature(width, height, clips);
  const resultFileGone = !!result && (result.restoredNoFile || !result.url);

  let resultBadge: { cls: string; text: string } | null = null;
  if (result) {
    if (rendering) {
      resultBadge = { cls: "info", text: "正在生成新版本 · 旧成片保留" };
    } else if (resultFileGone) {
      resultBadge = { cls: "warn", text: "刷新后文件已失效 · 需重新渲染" };
    } else if (stale) {
      resultBadge = { cls: "warn", text: "时间线已改动 · 可重新渲染" };
    } else {
      resultBadge = { cls: "ok", text: "最新" };
    }
  }

  return (
    <article
      className={`node output-node ${selected ? "selected" : ""}`}
      data-node="output"
      tabIndex={0}
      aria-label="输出节点：成片"
      onClick={(evt) => {
        const target = evt.target as HTMLElement;
        if (
          target.closest(
            "button,input,select,textarea,a,label,summary,details,video",
          )
        ) {
          return;
        }
        onSelect();
      }}
    >
      <span className="node-port top" />
      <div className="node-head">
        <span className="node-index">输出</span>
        <span className="node-title">成片 · MP4</span>
        <span className="dur-badge">{clips.length} 个片段</span>
        <div className="node-actions node-tail">链尾 · 自动汇入</div>
      </div>

      <div className="output-body">
        <div className="output-top">
          <label htmlFor="resolutionSelect">分辨率</label>
          <select
            id="resolutionSelect"
            value={resValue}
            disabled={rendering || resizing.active || output.reencoding}
            onChange={(evt) => {
              const v = evt.target.value;
              if (v === "custom") {
                setCustomOpen(true);
                return;
              }
              const r = RESOLUTIONS.find((x) => x.value === v);
              if (r) {
                setCustomOpen(false);
                onResolutionChange(r.w, r.h);
              }
            }}
          >
            {RESOLUTIONS.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
            <option value="custom">自定义…</option>
          </select>
          <span className="muted small-note">
            首次渲染前先确定输出规格，避免二次转码
          </span>
        </div>

        {showCustom && (
          <div className="inline-space resolution-custom">
            <span>自定义</span>
            <NumberInput
              value={customWidth}
              onChange={(v) => {
                const w = Math.max(2, Math.round(v / 2) * 2);
                setCustomWidth(w);
                onResolutionChange(w, height);
              }}
              min={2}
              step={2}
            />
            <span>×</span>
            <NumberInput
              value={customHeight}
              onChange={(v) => {
                const h = Math.max(2, Math.round(v / 2) * 2);
                setCustomHeight(h);
                onResolutionChange(width, h);
              }}
              min={2}
              step={2}
            />
            <span className="muted small-note">H.264 需要偶数边长</span>
          </div>
        )}

        <div className="total-block">
          <div>
            <div className="total-label">成片总时长（约）</div>
            <span className="total-time">{formatSeconds(stats.seconds)} 秒</span>
          </div>
          <span className="total-meta">
            成片约 {stats.frames} 帧 · {clips.length} 个片段 · {width}×{height}
          </span>
        </div>

        {blockedFlow && (
          <div className="callout warn">
            <div>
              <strong>{flowClipCount} 个光流片段需要 WebGPU 光流引擎。</strong>{" "}
              {flowChecking
                ? "正在检测 WebGPU…"
                : `${flowReason || "当前浏览器不支持 WebGPU"}。`}{" "}
              其他效果可以正常渲染；启用 WebGPU 或把这些片段改成其他效果即可。
            </div>
            <div className="callout-actions">
              <button
                type="button"
                className="btn small"
                disabled={flowChecking}
                onClick={onCheckFlow}
              >
                {flowChecking ? "检测中…" : "重新检测"}
              </button>
              <button
                type="button"
                className="btn small"
                onClick={onShowFlowSteps}
              >
                引擎说明
              </button>
            </div>
          </div>
        )}

        {(mismatchedCount > 0 || resizing.active) && (
          <div className="callout warn">
            <div>
              <strong>
                {mismatchedCount > 0
                  ? `${mismatchedCount} 个素材的尺寸与导出分辨率不一致。`
                  : `正在按 ${width}×${height} 重新处理素材…`}
              </strong>{" "}
              当前目标 {width}×{height}。
            </div>
            <div className="callout-actions">
              <button
                type="button"
                className="btn small primary"
                disabled={resizing.active || rendering}
                onClick={onResizeAll}
              >
                {resizing.active
                  ? `正在重新处理 ${resizing.done}/${resizing.total}…`
                  : `按 ${width}×${height} 重新处理 ${mismatchedCount} 个素材`}
              </button>
            </div>
          </div>
        )}

        {unboundCount > 0 && (
          <div className="callout warn">
            <div>
              <strong>{unboundCount} 个素材需要重新选择原文件。</strong>{" "}
              刷新后浏览器无法保留视频文件，重新绑定后才能继续渲染。
            </div>
            <div className="callout-actions">
              <button
                type="button"
                className="btn small primary"
                onClick={onRebindFiles}
              >
                重新绑定文件
              </button>
            </div>
          </div>
        )}

        {output.error && (
          <div className="callout err">
            <div>
              <strong>渲染失败。</strong> {output.error}
            </div>
            {output.errorDetail && (
              <details className="media-detail">
                <summary>技术详情</summary>
                <div>{sanitizeDetail(output.errorDetail)}</div>
              </details>
            )}
          </div>
        )}

        {rendering ? (
          <div className="render-progress" data-render-progress>
            <div className="render-stages">
              {output.usedFlow && (
                <span
                  className={`stage-item ${
                    inFlow ? "active" : inWrite || pct >= 100 ? "done" : ""
                  }`}
                >
                  <span className="sdot" />
                  光流计算
                </span>
              )}
              <span
                className={`stage-item ${
                  inWrite && pct < 100 ? "active" : pct >= 100 ? "done" : ""
                }`}
              >
                <span className="sdot" />
                写入 MP4
              </span>
            </div>
            <div className="progress-line">
              <div
                className="progress-bar"
                role="progressbar"
                aria-label="渲染进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct}
              >
                <span style={{ width: `${pct}%` }} />
              </div>
              <span className="progress-pct">{pct}%</span>
            </div>
            <div className="progress-meta">
              <span>{output.stage || "准备中…"}</span>
              <button
                type="button"
                className="btn small danger"
                disabled={output.cancelling}
                onClick={onCancelRender}
              >
                {output.cancelling ? "正在取消…" : "取消渲染"}
              </button>
            </div>
            {result && (
              <div className="progress-meta">
                <span>
                  上一次成片 v{result.version} 仍保留，完成后才会替换。
                </span>
              </div>
            )}
          </div>
        ) : (
          <>
            {output.status === "cancelled" && !output.error && (
              <div className="callout info">
                <span>
                  <strong>已取消渲染。</strong>
                  {result
                    ? ` 上一次成片 v${result.version} 仍保留，可继续下载。`
                    : " 时间线内容没有变化。"}
                </span>
              </div>
            )}
            <div className="render-row">
              <button
                type="button"
                className="btn primary big"
                disabled={!canRender}
                title={
                  canRender
                    ? "把链上的片段按顺序渲染成一个 mp4"
                    : renderBlockReason
                }
                onClick={onRender}
              >
                渲染视频
              </button>
              <span className="hint">
                {canRender
                  ? result
                    ? `完成后生成 v${result.version + 1}，旧成片保留到完成`
                    : "按链上顺序串行渲染 · 可随时取消"
                  : renderBlockReason}
              </span>
            </div>
          </>
        )}

        {result && (
          <div className="result-card">
            <div className="result-info">
              <div className="result-title">
                成片 v{result.version}
                {resultBadge && (
                  <span className={`badge ${resultBadge.cls}`}>
                    {resultBadge.text}
                  </span>
                )}
              </div>
              <div className="result-meta">
                {formatSeconds(result.seconds)} 秒 · {result.frames} 帧 ·{" "}
                {result.width}×{result.height} · {result.clipCount} 个片段
              </div>
              {!resultFileGone && result.url && (
                <video
                  className="result-video"
                  src={result.url}
                  controls
                  muted
                  playsInline
                />
              )}
              <div className="result-actions">
                {!resultFileGone && result.url ? (
                  <a
                    className="btn small primary"
                    href={result.url}
                    download={downloadName}
                  >
                    下载视频
                  </a>
                ) : (
                  <span className="muted small-note">
                    刷新后成片文件需重新渲染后下载
                  </span>
                )}
              </div>
              {!resultFileGone && result.url && (
                <details className="reencode">
                  <summary>导出打不开？重新编码</summary>
                  <div className="reencode-body">
                    <select
                      aria-label="重新编码使用的编码器"
                      value={reEncodeCodec}
                      disabled={rendering || output.reencoding}
                      onChange={(evt) =>
                        onReEncodeCodecChange(evt.target.value as VideoCodec)
                      }
                    >
                      {VIDEO_CODECS.map((codec) => (
                        <option key={codec} value={codec}>
                          {CODEC_LABELS[codec] ?? codec}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn small"
                      disabled={rendering || output.reencoding}
                      onClick={onReencode}
                    >
                      {output.reencoding ? "重新编码中…" : "重新编码"}
                    </button>
                    {output.reencoding && (
                      <span className="muted small-note">
                        {Math.round(output.reencodeProgress * 100)}%
                      </span>
                    )}
                  </div>
                  {output.reencodeError && (
                    <div className="text-error reencode-error">
                      重新编码失败：{output.reencodeError}。原成片仍可下载。
                    </div>
                  )}
                  {output.reencodeErrorDetail && (
                    <details className="media-detail">
                      <summary>技术详情</summary>
                      <div>{sanitizeDetail(output.reencodeErrorDetail)}</div>
                    </details>
                  )}
                </details>
              )}
            </div>
          </div>
        )}
      </div>
      <span className="node-port bottom" />
    </article>
  );
};
