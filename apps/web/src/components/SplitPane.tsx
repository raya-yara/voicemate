import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { read, write } from "../storage";

const MIN = 25;
const MAX = 70;
const DEFAULT = 38;
const clamp = (value: number) => Math.min(MAX, Math.max(MIN, value));

function saved(): number {
  const value = Number(read("split") ?? NaN);
  return Number.isFinite(value) ? clamp(value) : DEFAULT;
}

export function SplitPane({ left, right, showing }: { left: ReactNode; right: ReactNode; showing: "chat" | "browser" }) {
  const root = useRef<HTMLDivElement>(null);
  const [percent, setPercent] = useState(saved);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!dragging) write("split", String(percent));
  }, [dragging, percent]);

  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };
  const move = (event: PointerEvent) => {
    const box = root.current?.getBoundingClientRect();
    if (!dragging || !box?.width) return;
    setPercent(clamp(((event.clientX - box.left) / box.width) * 100));
  };
  const onKey = (event: KeyboardEvent) => {
    const next = { ArrowLeft: percent - 2, ArrowRight: percent + 2, Home: MIN, End: MAX }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setPercent(clamp(next));
  };

  return (
    <div ref={root} className="split" data-dragging={dragging} data-showing={showing}
      style={{ gridTemplateColumns: `minmax(0, ${percent}fr) 9px minmax(0, ${100 - percent}fr)` }}>
      {left}
      <div className="divider" role="separator" tabIndex={0} aria-label="Resize panels" aria-orientation="vertical"
        aria-valuemin={MIN} aria-valuemax={MAX} aria-valuenow={Math.round(percent)}
        title="Drag to resize. Double-click to reset."
        onPointerDown={start} onPointerMove={move} onLostPointerCapture={() => setDragging(false)}
        onDoubleClick={() => setPercent(DEFAULT)} onKeyDown={onKey} />
      {right}
    </div>
  );
}
