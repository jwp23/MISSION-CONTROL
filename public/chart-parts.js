import { useState, useLayoutEffect, useCallback, useRef } from "react";
import { labelIntervalFor } from "./chart-layout.mjs";
import { axisLabel } from "./period-labels.mjs";

// The charts share their side margins so that days line up from chart to chart.
// Labels are centered on their point, so each margin holds half of the widest one.
export const PLOT_LEFT = 56, PLOT_RIGHT = 48;

// Widest x-axis labels in px, with a gap: "12/30", "Week of 12/30" and "Dec '26".
export const LABEL_WIDTHS = { day: 46, week: 104, month: 54 };

// Rendered size of an element, for drawing a chart 1:1 in px: text keeps its size
// and nothing is stretched, whatever shape the panel has.
export function useElementSize() {
  const [size, setSize] = useState({ width: 600, height: 120 }); // until measured
  const ref = useCallback((el) => {
    const measure = () => {
      const { width, height } = el.getBoundingClientRect();
      setSize({ width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

// Floats beside the pointer, kept inside the window. `at` is {x, y} in client px.
export function ChartTooltip({ at, children }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const { width, height } = el.getBoundingClientRect();
    const right = at.x + 10;
    const left = right + width > window.innerWidth ? at.x - 10 - width : right;
    el.style.left = `${Math.max(0, left)}px`;
    el.style.top = `${Math.max(0, Math.min(at.y - 30, window.innerHeight - height))}px`;
  });
  return <div className="chart-tooltip" ref={ref}>{children}</div>;
}

// mode 'point' maps x to the nearest of `count` evenly-spaced points (plotW / (count-1)
// spacing) — matches charts that plot vertices, e.g. UsageChart/ModelChart.
// mode 'band' maps x to the band it falls in (plotW / count spacing) — matches charts
// that render bars centered in equal-width bands, e.g. MonthlySpendChart. Using 'point'
// mode against a bar chart systematically misattributes x positions near band edges,
// since bar centers (plotW/count spacing) don't line up with point positions
// (plotW/(count-1) spacing).
export function useDragSelect(padL, plotW, count, onDone, { mode = 'point' } = {}) {
  const [drag, setDrag] = useState(null); // {x0, x1} in svg units
  const toIdx = (x) => mode === 'band'
    ? Math.max(0, Math.min(count - 1, Math.floor((x - padL) / (plotW / count))))
    : Math.max(0, Math.min(count - 1, Math.round(((x - padL) / plotW) * (count - 1))));
  const svgX = (e) => {
    const svg = e.currentTarget.ownerSVGElement || e.currentTarget;
    const ctm = svg.getScreenCTM();
    if (!ctm) return 0;
    return new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse()).x;
  };
  return {
    drag,
    onMouseDown: (e) => setDrag({ x0: svgX(e), x1: svgX(e) }),
    onMouseMove: (e) => drag && setDrag({ ...drag, x1: svgX(e) }),
    onMouseUp: () => {
      if (drag && Math.abs(drag.x1 - drag.x0) > 4) {
        const [a, b] = [toIdx(Math.min(drag.x0, drag.x1)), toIdx(Math.max(drag.x0, drag.x1))];
        onDone(a, b);
      }
      setDrag(null);
    },
    onCancel: () => setDrag(null),
  };
}

// The range being dragged out over a plot; `drag` is null when there is none.
export function DragBand({ drag, top, height }) {
  if (!drag) return null;
  return <rect x={Math.min(drag.x0, drag.x1)} y={top} width={Math.abs(drag.x1 - drag.x0)} height={height}
    fill="var(--blue)" opacity="0.15" stroke="var(--blue)" strokeWidth="0.5" />;
}

// X-axis labels for one point per `unit`, leaving out those that would overlap.
export function PeriodLabels({ data, unit, plotW, xAt, y }) {
  const interval = labelIntervalFor(data.length, plotW, LABEL_WIDTHS[unit]);
  return data.map((d, i) => i % interval === 0 && (
    <text key={d.start} x={xAt(i)} y={y} textAnchor="middle" className="chart-label">{axisLabel(unit, d)}</text>
  ));
}
