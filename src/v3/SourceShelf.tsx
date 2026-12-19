import { clamp, sanitizeDetail, type ClipNode, type SourceNode } from "./model";

const PINK_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z/D/PwAG/gL+kr3ExQAAABBkZUJHRDI1N0RGRDMwMTRDOTQyNjg5W1gAAAAASUVORK5CYII=";

export const SourceShelf = ({
  width,
  height,
  sources,
  selectedClip,
  importNotice,
  onAddClick,
  onAddClip,
  onInsertAfterSelected,
  onDelete,
  onRetry,
  onRebind,
}: {
  width: number;
  height: number;
  sources: SourceNode[];
  selectedClip: ClipNode | null;
  importNotice: string;
  onAddClick: () => void;
  onAddClip: (mediaId: string) => void;
  onInsertAfterSelected: (mediaId: string) => void;
  onDelete: (mediaId: string) => void;
  onRetry: (mediaId: string) => void;
  onRebind: (mediaId: string) => void;
}) => {
  const count = sources.filter((s) => !s.generated).length;

  return (
    <aside className="panel sources-panel" aria-label="素材库">
      <div className="panel-head">
        <div className="panel-title">
          素材库 <span className="count-chip">{count}</span>
        </div>
      </div>
      <div className="sources-body">
        <button className="btn primary import-btn" type="button" onClick={onAddClick}>
          ＋ 添加视频
        </button>
        <div className="source-hint">
          选择视频文件，或把视频拖进页面任意处。素材只是来源，不直接进成片。
        </div>
        {importNotice && <div className="source-hint warn">{importNotice}</div>}

        {sources.length === 0 ? (
          <div className="source-empty">还没有素材<br />点上方「添加视频」开始</div>
        ) : (
          sources.map((source) => {
            const busy =
              source.status === "queued" || source.status === "converting";
            const mismatch =
              source.status === "ready" &&
              !source.generated &&
              (source.width !== width || source.height !== height);
            const pct = Math.round(clamp(source.conversionProgress, 0, 1) * 100);
            const seconds =
              source.frames * (source.pkts[0]?.duration ?? 1 / 30);

            return (
              <div
                key={source.id}
                className={`media-card ${
                  source.status === "error"
                    ? "is-error"
                    : source.status === "unbound"
                      ? "is-warning"
                      : mismatch
                        ? "is-mismatch"
                        : ""
                }`}
                data-media-card={source.id}
              >
                <div className="media-thumb">
                  <img
                    src={source.poster || PINK_PNG}
                    alt=""
                    draggable={false}
                    style={{
                      aspectRatio:
                        source.width > 0 && source.height > 0
                          ? `${source.width} / ${source.height}`
                          : "16 / 9",
                    }}
                  />
                </div>
                <div className="media-main">
                  <div className="media-name" title={source.name}>
                    {source.name}
                    {source.generated && (
                      <span className="badge neutral media-gen">光流中间产物</span>
                    )}
                  </div>

                  {busy ? (
                    <>
                      <div className="progress-track">
                        <span style={{ width: `${pct}%` }} />
                      </div>
                      <div className="media-status">
                        {source.stage || "处理中…"}（{pct}%）
                      </div>
                      <div className="media-actions">
                        <button
                          className="btn small danger"
                          type="button"
                          onClick={() => onDelete(source.id)}
                        >
                          取消并移除
                        </button>
                      </div>
                    </>
                  ) : source.status === "error" ? (
                    <>
                      <div className="media-status err">
                        {source.conversionError || "转换失败，换一个视频再试"}
                      </div>
                      {source.conversionErrorDetail && (
                        <details className="media-detail">
                          <summary>技术详情</summary>
                          <div>{sanitizeDetail(source.conversionErrorDetail)}</div>
                        </details>
                      )}
                      <div className="media-status">
                        <span className="badge err">不可用</span>{" "}
                        <span className="faint">不影响其他素材添加片段</span>
                      </div>
                      <div className="media-actions">
                        {source.file && (
                          <button
                            className="btn small"
                            type="button"
                            onClick={() => onRetry(source.id)}
                          >
                            重试
                          </button>
                        )}
                        <button
                          className="btn small"
                          type="button"
                          onClick={() => onDelete(source.id)}
                        >
                          删除
                        </button>
                      </div>
                    </>
                  ) : source.status === "unbound" ? (
                    <>
                      <div className="media-meta">
                        {source.frames > 0
                          ? `${source.frames} 帧 · ${seconds.toFixed(2)} 秒 · ${source.width}×${source.height}`
                          : "刷新后文件尚未重新绑定"}
                      </div>
                      <div className="media-status">
                        <span className="badge warn">需重新绑定</span>{" "}
                        <span className="faint">刷新后请重新选择原视频</span>
                      </div>
                      <div className="media-actions">
                        <button
                          className="btn small primary"
                          type="button"
                          onClick={() => onRebind(source.id)}
                        >
                          重新选择文件
                        </button>
                        <button
                          className="btn small"
                          type="button"
                          onClick={() => onDelete(source.id)}
                        >
                          删除
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="media-meta">
                        {source.frames} 帧 · {seconds.toFixed(2)} 秒 ·{" "}
                        {source.width}×{source.height}
                      </div>
                      <div className="media-status">
                        {mismatch ? (
                          <>
                            <span className="badge warn">需重新处理</span>{" "}
                            <span className="faint mono">
                              目标 {width}×{height}
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="badge ok">已就绪</span>{" "}
                            <span className="faint">可接到链上</span>
                          </>
                        )}
                      </div>
                      <div className="media-actions">
                        <button
                          className="btn small primary"
                          type="button"
                          title="用这段素材在链尾添加一个片段节点"
                          onClick={() => onAddClip(source.id)}
                        >
                          ＋ 接到链尾
                        </button>
                        {selectedClip && (
                          <button
                            className="btn small"
                            type="button"
                            title="插入到当前选中片段之后"
                            onClick={() => onInsertAfterSelected(source.id)}
                          >
                            插入所选后
                          </button>
                        )}
                        <button
                          className="btn small"
                          type="button"
                          aria-label={`删除素材 ${source.name}`}
                          onClick={() => onDelete(source.id)}
                        >
                          删除
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}

        {sources.some((s) => !s.generated) && (
          <div className="callout info">
            <span>
              <strong>素材只是来源，不直接进成片。</strong>{" "}
              每个「接到链尾」都会生成一个片段节点；坏素材只禁用自己那一条按钮，不影响其他素材。
            </span>
          </div>
        )}
      </div>
    </aside>
  );
};
