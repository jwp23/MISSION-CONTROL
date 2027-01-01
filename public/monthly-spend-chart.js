import { useState } from "react";
import { labelIntervalFor } from "./chart-layout.mjs";
import { formatCost } from "./format.mjs";
import { MONTHS } from "./period-labels.mjs";
import { PLOT_LEFT, PLOT_RIGHT, LABEL_WIDTHS, useElementSize, ChartTooltip, useDragSelect, DragBand } from "./chart-parts.js";

export function MonthlySpendChart({ data, title, onSelectRange }) {
  const [tooltip, setTooltip] = useState(null);

  const [svgRef, { width: W, height: H }] = useElementSize();
  const padL = PLOT_LEFT, padR = PLOT_RIGHT, padT = 18, padB = 20;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const lastDay = (ym) => { const [y, m] = ym.split('-').map(Number); return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; };
  const ds = useDragSelect(padL, plotW, data ? data.length : 0, (a, b) => onSelectRange(`${data[a].month}-01`, lastDay(data[b].month)), { mode: 'band' });

  if (!data || data.length === 0) return null;

  const maxCost = Math.max(...data.map(d => d.cost), 150); // At least 150 so $100 line is visible
  const yScale = (v) => padT + plotH - (v / maxCost) * plotH;

  const barWidth = Math.min(plotW / data.length * 0.6, 80);
  const barGap = plotW / data.length;
  const labelInterval = labelIntervalFor(data.length, plotW, LABEL_WIDTHS.month);

  const xAt = (i) => padL + barGap * i + barGap / 2;

  // Y-axis ticks — target ~4 gridlines regardless of scale so the labels
  // don't crowd the axis.
  const niceStep = (raw) => {
    const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
    const norm = raw / magnitude;
    let niceNorm;
    if (norm <= 1) niceNorm = 1;
    else if (norm <= 2) niceNorm = 2;
    else if (norm <= 5) niceNorm = 5;
    else niceNorm = 10;
    return niceNorm * magnitude;
  };
  const yStep = niceStep(maxCost / 4);
  const yTicks = [];
  for (let v = 0; v <= maxCost; v += yStep) yTicks.push(v);

  // Format month label
  const monthLabel = (m) => {
    const [y, mo] = m.split('-');
    return data.length > 12 ? `${MONTHS[Number.parseInt(mo) - 1]} '${y.slice(2)}` : MONTHS[Number.parseInt(mo) - 1];
  };

  return (
    <div className="chart-wrapper">
      <div className="chart-header">
        <div className="chart-title">{title}</div>
        <div className="chart-legend">
          <span className="legend-item">
            <span className="legend-dot" style={{background: 'var(--amber)'}}></span> spend
          </span>
          <span className="legend-item" style={{color: 'var(--green)'}}>--- $100/mo Max Plan</span>
        </div>
      </div>
      <svg className="chart-svg" ref={svgRef} aria-label={title}
        onMouseDown={ds.onMouseDown} onMouseMove={ds.onMouseMove} onMouseUp={ds.onMouseUp}
        onMouseLeave={() => { setTooltip(null); ds.onCancel(); }}>
        {/* Y-axis gridlines + labels */}
        {yTicks.map(v => (
          <g key={v}>
            <line x1={padL} y1={yScale(v)} x2={W - padR} y2={yScale(v)} stroke="var(--border)" strokeWidth="0.5" />
            <text x={padL - 4} y={yScale(v) + 4} textAnchor="end" className="chart-axis-label">
              ${v}
            </text>
          </g>
        ))}
        {/* $100 reference line */}
        <line x1={padL} y1={yScale(100)} x2={W - padR} y2={yScale(100)}
          stroke="var(--green)" strokeWidth="1" strokeDasharray="4,3" />
        <text x={W - padR + 4} y={yScale(100) + 4} className="chart-axis-label" textAnchor="start" style={{fill: 'var(--green)'}}>
          $100
        </text>
        {/* Bars */}
        {data.map((d, i) => {
          const barH = (d.cost / maxCost) * plotH;
          return (
            <g key={d.month}>
              <rect
                x={xAt(i) - barWidth / 2}
                y={yScale(d.cost)}
                width={barWidth}
                height={barH}
                fill="var(--amber)"
                opacity="0.6"
                rx="1"
                onMouseEnter={(e) => setTooltip({
                  x: e.clientX, y: e.clientY,
                  text: `${monthLabel(d.month)} ${d.month.split('-')[0]}: ${formatCost(d.cost)} (${d.sessions} sessions)`
                })}
              />
              {/* Value label above bar */}
              {i % labelInterval === 0 && <text x={xAt(i)} y={yScale(d.cost) - 4} textAnchor="middle"
                className="chart-axis-label" style={{fill: 'var(--amber)', fontWeight: 600}}>
                {formatCost(d.cost)}
              </text>}
            </g>
          );
        })}
        {/* X-axis labels */}
        {data.map((d, i) => (
          i % labelInterval === 0 ? (
            <text key={d.month} x={xAt(i)} y={H - 5} textAnchor="middle" className="chart-label">
              {monthLabel(d.month)}
            </text>
          ) : null
        ))}
        <DragBand drag={ds.drag} top={padT} height={plotH} />
      </svg>
      {tooltip && (
        <ChartTooltip at={tooltip}>{tooltip.text}</ChartTooltip>
      )}
    </div>
  );
}
