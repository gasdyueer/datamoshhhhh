import { useEffect, useId, useRef, useState } from "react";

import { clamp, formatFieldValue } from "./model";

export const ParamField = ({
  field,
  label,
  value,
  min,
  max,
  step = 1,
  hint,
  onChange,
  disabled,
}: {
  field: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  hint: string;
  onChange: (value: number) => void;
  disabled?: boolean;
}) => {
  const id = useId();
  const [draft, setDraft] = useState(() => formatFieldValue(field, value));
  const [note, setNote] = useState("");
  const focusedRef = useRef(false);
  const noteTimerRef = useRef<number | null>(null);
  const integer = step >= 1 && Number.isInteger(step);
  const safeMax = Math.max(min, max);
  const fmt = (v: number) => formatFieldValue(field, v);

  useEffect(() => {
    if (!focusedRef.current) setDraft(fmt(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, field]);

  useEffect(
    () => () => {
      if (noteTimerRef.current) window.clearTimeout(noteTimerRef.current);
    },
    [],
  );

  const showNote = (text: string) => {
    setNote(text);
    if (noteTimerRef.current) window.clearTimeout(noteTimerRef.current);
    noteTimerRef.current = window.setTimeout(() => setNote(""), 4500);
  };
  const clearNote = () => {
    if (noteTimerRef.current) window.clearTimeout(noteTimerRef.current);
    noteTimerRef.current = null;
    setNote("");
  };

  const normalize = (raw: number) =>
    clamp(integer ? Math.round(raw) : raw, min, safeMax);

  const commit = (raw: number, clampNote: boolean) => {
    const nextValue = normalize(raw);
    const wasClamped = Math.abs(nextValue - raw) > 1e-9;
    if (wasClamped && clampNote) {
      showNote(`已调整到 ${fmt(nextValue)}（范围 ${fmt(min)}–${fmt(safeMax)}）`);
    } else if (!wasClamped) {
      clearNote();
    }
    if (nextValue !== value) onChange(nextValue);
    return nextValue;
  };

  return (
    <div className={`param ${note ? "is-clamped" : ""}`}>
      <div className="param-head">
        <label htmlFor={id}>{label}</label>
        <input
          id={id}
          type="number"
          inputMode="decimal"
          value={draft}
          min={min}
          max={safeMax}
          step={step}
          disabled={disabled}
          aria-label={`${label}（数字输入）`}
          onFocus={() => {
            focusedRef.current = true;
          }}
          onChange={(evt) => {
            const raw = evt.target.value;
            setDraft(raw);
            const trimmed = raw.trim();
            if (trimmed === "" || trimmed.endsWith(".")) return;
            const num = Number(trimmed);
            if (!Number.isFinite(num)) return;
            if (num >= min && num <= safeMax) {
              const rounded = integer ? Math.round(num) : num;
              if (rounded >= min && rounded <= safeMax) {
                clearNote();
                if (rounded !== value) onChange(rounded);
              }
            }
          }}
          onBlur={() => {
            focusedRef.current = false;
            const trimmed = draft.trim();
            const num = trimmed === "" ? NaN : Number(trimmed);
            if (!Number.isFinite(num)) {
              showNote(`请输入数字（范围 ${fmt(min)}–${fmt(safeMax)}）`);
              setDraft(fmt(value));
              return;
            }
            const nextValue = commit(num, true);
            setDraft(fmt(nextValue));
          }}
          onKeyDown={(evt) => {
            if (evt.key === "Enter") {
              (evt.target as HTMLInputElement).blur();
            } else if (evt.key === "Escape") {
              setDraft(fmt(value));
              clearNote();
              (evt.target as HTMLInputElement).blur();
            }
          }}
        />
      </div>
      <input
        type="range"
        min={min}
        max={safeMax}
        step={step}
        value={clamp(value, min, safeMax)}
        disabled={disabled}
        aria-label={`${label}（滑块）`}
        onChange={(evt) => {
          const num = evt.target.valueAsNumber;
          if (!Number.isFinite(num)) return;
          const nextValue = normalize(num);
          clearNote();
          setDraft(fmt(nextValue));
          if (nextValue !== value) onChange(nextValue);
        }}
      />
      <div className="param-hint">
        <span className={`param-note ${note ? "warn" : ""}`}>
          {note || hint}
        </span>
        <span className="param-range">
          {fmt(min)}–{fmt(safeMax)}
        </span>
      </div>
    </div>
  );
};
