import { ParamField } from "./ParamField";
import {
  clipStats,
  COMMON_DOCS,
  EFFECT_ORDER,
  EFFECTS,
  formatSeconds,
  type ClipNode,
  type Effect,
  type SourceNode,
} from "./model";

const PINK_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z/D/PwAG/gL+kr3ExQAAABBkZUJHRDI1N0RGRDMwMTRDOTQyNjg5W1gAAAAASUVORK5CYII=";

export type ParamKey =
  | "from"
  | "to"
  | "rate"
  | "duration"
  | "flowScale"
  | "flowAnchor"
  | "flowWindow"
  | "repeat";

export const ClipNodeCard = ({
  clip,
  index,
  clipCount,
  source,
  sources,
  width,
  height,
  selected,
  flowOnline,
  flowChecking,
  flowReason,
  onSelect,
  onEffect,
  onParam,
  onKeepKeys,
  onReverse,
  onMediaChange,
  onMove,
  onDuplicate,
  onDelete,
  onCheckFlow,
  onShowFlowSteps,
}: {
  clip: ClipNode;
  index: number;
  clipCount: number;
  source: SourceNode | undefined;
  sources: SourceNode[];
  width: number;
  height: number;
  selected: boolean;
  flowOnline: boolean;
  flowChecking: boolean;
  flowReason: string;
  onSelect: (id: string) => void;
  onEffect: (id: string, effect: Effect) => void;
  onParam: (id: string, field: ParamKey, value: number) => void;
  onKeepKeys: (id: string, checked: boolean) => void;
  onReverse: (id: string, checked: boolean) => void;
  onMediaChange: (id: string, mediaId: string) => void;
  onMove: (id: string, dir: -1 | 1) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
  onCheckFlow: () => void;
  onShowFlowSteps: () => void;
}) => {
  const frames = Math.max(1, source?.frames || 1);
  const stats = clipStats(clip, source);
  const doc = EFFECTS[clip.effect];
  const reversed = clip.reverse === true;
  const flowOffline = clip.effect === "flow" && !flowOnline;
  // 倒放时成片第一帧是源区间的最后一帧 to-1（仍是半开区间 [from, to)）
  const firstOutputFrame =
    reversed && clip.effect !== "glide" ? clip.to - 1 : clip.from;
  const warning =
    index === 0 &&
    clip.effect !== "flow" &&
    source &&
    source.pkts.length > 0 &&
    source.pkts[firstOutputFrame]?.type !== "key"
      ? reversed
        ? "倒放首帧不是关键帧，成片会自动补上最近的关键帧（可能多出几帧）。"
        : "片段不是从关键帧开始的，成片会自动补上最近的关键帧。"
      : "";

  const options = sources.filter(
    (s) => !s.generated || s.id === clip.mediaId,
  );
  const selectedSourceMissing =
    !!clip.mediaId && !options.some((s) => s.id === clip.mediaId);

  const chips = EFFECT_ORDER.map((id) => {
    const isFlow = id === "flow";
    const offline = isFlow && !flowOnline;
    return (
      <button
        key={id}
        type="button"
        className={`effect-chip ${clip.effect === id ? "active" : ""}`}
        title={EFFECTS[id].short}
        aria-pressed={clip.effect === id}
        onClick={() => onEffect(clip.id, id)}
      >
        {EFFECTS[id].name}
        {offline && (
          <span
            className="chip-dot"
            title={
              flowChecking
                ? "正在检测 WebGPU 光流引擎"
                : flowReason || "需要支持 WebGPU 的浏览器"
            }
          />
        )}
      </button>
    );
  });

  const fromLabel =
    clip.effect === "glide"
      ? "冻结帧"
      : reversed
        ? "起点帧（倒放末帧）"
        : "起点帧";
  const fromHint =
    clip.effect === "glide"
      ? reversed
        ? "冻结这一帧（倒放对单帧冻结无影响）"
        : "冻结这一帧，整段从这里展开"
      : reversed
        ? "源范围起点（含），倒放时这是成片最后一帧"
        : "从这一帧开始（含）";

  const params = (
    <>
      <ParamField
        field="from"
        label={fromLabel}
        value={clip.from}
        min={0}
        max={Math.max(0, frames - 1)}
        step={1}
        hint={fromHint}
        onChange={(v) => onParam(clip.id, "from", v)}
      />
      {clip.effect === "glide" ? (
        <ParamField
          field="duration"
          label="冻结帧数"
          value={clip.duration}
          min={1}
          max={300}
          step={1}
          hint="推荐 30–60，太多容易糊成色块"
          onChange={(v) => onParam(clip.id, "duration", v)}
        />
      ) : (
        <ParamField
          field="to"
          label={
            reversed ? "终点帧（不含）· 倒放首帧+1" : "终点帧（不含）"
          }
          value={clip.to}
          min={clip.from + 1}
          max={frames}
          step={1}
          hint={
            reversed
              ? `倒放首帧是源第 ${clip.to - 1} 帧（不含终点帧，可取到最后一帧）`
              : "到这一帧结束（不含）"
          }
          onChange={(v) => onParam(clip.id, "to", v)}
        />
      )}
      {clip.effect === "stretch" && (
        <ParamField
          field="rate"
          label="变速倍率"
          value={clip.rate}
          min={0.1}
          max={4}
          step={0.05}
          hint="推荐 0.3–0.6 慢放 / 1.5–3 快进"
          onChange={(v) => onParam(clip.id, "rate", v)}
        />
      )}
      {clip.effect === "flow" && (
        <>
          <ParamField
            field="flowScale"
            label="推移倍率"
            value={clip.flowScale}
            min={0}
            max={2}
            step={0.05}
            hint="0.4–1.0 比较自然"
            onChange={(v) => onParam(clip.id, "flowScale", v)}
          />
          <ParamField
            field="flowAnchor"
            label="锁定镜头"
            value={clip.flowAnchor}
            min={0}
            max={1}
            step={0.1}
            hint="手持给 1，固定机位给 0"
            onChange={(v) => onParam(clip.id, "flowAnchor", v)}
          />
          <ParamField
            field="flowWindow"
            label="时窗"
            value={clip.flowWindow}
            min={1}
            max={6}
            step={1}
            hint="1–2 稳定，3 以上更碎"
            onChange={(v) => onParam(clip.id, "flowWindow", v)}
          />
        </>
      )}
      <ParamField
        field="repeat"
        label="整段重复（次）"
        value={clip.repeat}
        min={1}
        max={10}
        step={1}
        hint="整段再播几遍（1–10）"
        onChange={(v) => onParam(clip.id, "repeat", v)}
      />
    </>
  );

  const rangeUi =
    clip.effect === "glide" ? (
      <>
        <div className="mini-range">
          <span
            className="mini-range-mark"
            style={{
              left: `${frames > 1 ? (clip.from / (frames - 1)) * 100 : 0}%`,
            }}
          />
        </div>
        <div className="mini-range-labels">
          <span>
            冻结第 {clip.from} 帧{reversed ? " · 倒放" : ""}
          </span>
          <span>{clip.duration} 帧</span>
        </div>
      </>
    ) : (
      <>
        <div className="mini-range">
          <span
            className="mini-range-fill"
            style={{
              left: `${(clip.from / frames) * 100}%`,
              width: `${Math.max(1, ((clip.to - clip.from) / frames) * 100)}%`,
            }}
          />
        </div>
        <div className="mini-range-labels">
          <span>
            {reversed
              ? `倒放 ${clip.to - 1} → ${clip.from}`
              : clip.from}
          </span>
          <span>
            {clip.to} / {frames} 帧
          </span>
        </div>
      </>
    );

  return (
    <article
      className={`node clip-node ${selected ? "selected" : ""}`}
      data-clip-id={clip.id}
      tabIndex={0}
      aria-label={`片段 ${index + 1}：${source?.name ?? "素材缺失"}，${doc.name}`}
      onClick={(evt) => {
        const target = evt.target as HTMLElement;
        if (
          target.closest(
            "button,input,select,textarea,a,label,summary,details",
          )
        ) {
          return;
        }
        onSelect(clip.id);
      }}
      onKeyDown={(evt) => {
        if (evt.target !== evt.currentTarget) return;
        if (evt.key === "Enter" || evt.key === " ") {
          evt.preventDefault();
          onSelect(clip.id);
        }
      }}
    >
      <span className="node-port top" />
      <div className="node-head">
        <span className="node-index">片段 {index + 1}</span>
        <span className="node-title" title={source?.name}>
          {source?.name ?? "素材缺失"}
        </span>
        <span className="dur-badge">{formatSeconds(stats.seconds)} 秒</span>
        <div className="node-actions">
          <button
            type="button"
            className="icon-btn"
            title="上移片段"
            aria-label="上移片段"
            disabled={index === 0}
            onClick={() => onMove(clip.id, -1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="icon-btn"
            title="下移片段"
            aria-label="下移片段"
            disabled={index === clipCount - 1}
            onClick={() => onMove(clip.id, 1)}
          >
            ↓
          </button>
          <button
            type="button"
            className="icon-btn"
            title="复制片段"
            aria-label="复制片段"
            onClick={() => onDuplicate(clip.id)}
          >
            ⧉
          </button>
          <button
            type="button"
            className="icon-btn danger"
            title="删除片段"
            aria-label="删除片段"
            onClick={() => onDelete(clip.id)}
          >
            ✕
          </button>
        </div>
      </div>

      <div className="node-body">
        <div className="node-preview">
          <div className="node-thumb">
            <img
              src={source?.poster || PINK_PNG}
              alt=""
              draggable={false}
            />
            <span
              className={`thumb-badge ${flowOffline ? "warn" : ""}`}
            >
              {doc.name}
              {reversed ? " · 倒放" : ""}
              {flowOffline ? " · 待WebGPU" : ""}
            </span>
          </div>
          {rangeUi}
          {reversed && clip.effect !== "glide" && (
            <div className="reverse-info">
              倒放输出：源帧 {clip.to - 1} → {clip.from}（共{" "}
              {clip.to - clip.from} 帧）
            </div>
          )}
          <div className="preview-note">
            {reversed
              ? "源帧示意 · 倒放按源区间 [from, to) 逆序输出"
              : "源帧示意 · 选中后在右侧查看区间"}
          </div>
        </div>

        <div className="node-controls">
          <div className="control-row">
            <label htmlFor={`media-${clip.id}`}>素材</label>
            <select
              id={`media-${clip.id}`}
              value={clip.mediaId}
              onChange={(evt) => onMediaChange(clip.id, evt.target.value)}
            >
              {selectedSourceMissing && (
                <option value={clip.mediaId}>素材缺失（请重新选择）</option>
              )}
              {options.map((m) => {
                const mismatch =
                  m.status === "ready" &&
                  (m.width !== width || m.height !== height);
                const suffix =
                  m.status === "error"
                    ? "（不可用）"
                    : m.status === "unbound"
                      ? "（需重新绑定文件）"
                      : m.status === "queued" || m.status === "converting"
                        ? "（处理中）"
                        : mismatch
                          ? "（需重新处理）"
                          : "";
                return (
                  <option
                    key={m.id}
                    value={m.id}
                    disabled={m.status !== "ready" && m.id !== clip.mediaId}
                  >
                    {m.name}
                    {suffix}
                  </option>
                );
              })}
            </select>
          </div>

          <div className="effect-chips" role="group" aria-label="效果类型">
            {chips}
          </div>

          {flowOffline && (
            <div className="callout warn">
              <div>
                <strong>
                  {flowChecking
                    ? "正在检测 WebGPU 光流引擎…"
                    : "光流引擎不可用。"}
                </strong>{" "}
                这个片段选了「光流推移」，需要浏览器支持 WebGPU 并在本地加载光流模型；其他效果不受影响。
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

          <div className="params-grid">{params}</div>

          <div className="common-row">
            <button
              type="button"
              className={`reverse-toggle ${reversed ? "active" : ""}`}
              aria-pressed={reversed}
              data-reverse={reversed ? "on" : "off"}
              title={
                reversed
                  ? `倒放已开启：成片按源帧 ${clip.to - 1} → ${clip.from} 输出，点击切回正向`
                  : "开启倒放：仍取 [起点, 终点)，但输出顺序反转"
              }
              onClick={() => onReverse(clip.id, !reversed)}
            >
              <span className="reverse-mark" aria-hidden="true">
                ⇄
              </span>
              倒放
              <span className="reverse-state">{reversed ? "开" : "关"}</span>
            </button>
            <label className="checkbox-field">
              <input
                type="checkbox"
                checked={clip.keepKeys}
                onChange={(evt) => onKeepKeys(clip.id, evt.target.checked)}
              />
              保留关键帧
            </label>
            <span className="muted small-note">
              不勾：丢掉关键帧，撕裂最强
            </span>
          </div>

          <details className="doc-inline">
            <summary>
              {doc.name}：{doc.short} · 展开怎么调
            </summary>
            <div className="doc-inline-body">
              <div>{doc.summary}</div>
              {[...doc.params, ...COMMON_DOCS].map(([k, v]) => (
                <div key={k}>
                  <b>{k}</b>：{v}
                </div>
              ))}
              <div>怎么调：{doc.tip}</div>
            </div>
          </details>
        </div>
      </div>

      <div className="node-foot">
        {clip.effect === "flow" ? (
          <span className="foot-warn">
            光流将{reversed ? "倒放" : ""}计算 {clip.to - clip.from} 帧（约{" "}
            {formatSeconds((clip.to - clip.from) / 30)} 秒），可缓存复用
          </span>
        ) : warning ? (
          <span className="foot-warn">{warning}</span>
        ) : (
          <span>{doc.short}</span>
        )}
        <span className="foot-out">
          本段约 {formatSeconds(stats.seconds)} 秒 · {stats.totalFrames} 帧
          {reversed ? " · 倒放" : ""}
          {clip.repeat > 1 ? `（重复 ${clip.repeat} 次）` : ""}
        </span>
      </div>
      <span className="node-port bottom" />
    </article>
  );
};

