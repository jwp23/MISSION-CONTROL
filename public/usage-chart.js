import { useState } from "react";
import { formatCost, formatTokens } from "./format.mjs";
import { usageSummary } from "./period-labels.mjs";
import { PLOT_LEFT, PLOT_RIGHT, useElementSize, ChartTooltip, useDragSelect, DragBand, PeriodLabels } from "./chart-parts.js";

// `data` holds one point per `unit` ('day', 'week' or 'month').
export function UsageChart({ data, unit, title, onSelectRange }) {
  const [tooltip, setTooltip] = useState(null);

  const [svgRef, { width: W, height: H }] = useElementSize();
  const padL = PLOT_LEFT, padR = PLOT_RIGHT, padT = 8, padB = 20;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const ds = useDragSelect(padL, plotW, data ? data.length : 0, (a, b) => onSelectRange(data[a].start, data[b].end));

  if (!data || data.length === 0) return null;

  const maxTokens = Math.max(...data.map(d => d.tokens), 1);
  const maxCost = Math.max(...data.map(d => d.cost), 0.01);

  const xAt = (i) => padL + (data.length === 1 ? plotW / 2 : (i / (data.length - 1)) * plotW);
  const yTokens = (v) => padT + plotH - (v / maxTokens) * plotH;
  const yCost = (v) => padT + plotH - (v / maxCost) * plotH;

  // Build SVG path (smooth curve via catmull-rom-ish approach, or just polyline)
  const tokenPoints = data.map((d, i) => `${xAt(i)},${yTokens(d.tokens)}`);
  const costPoints = data.map((d, i) => `${xAt(i)},${yCost(d.cost)}`);

  const tokenLine = tokenPoints.join(' ');
  const costLine = costPoints.join(' ');

  // Area fill paths; a single point has no width to fill
  const tokenArea = `M${tokenPoints[0]} ${tokenPoints.join(' L')} L${xAt(data.length - 1)},${padT + plotH} L${padL},${padT + plotH} Z`;
  const costArea = `M${costPoints[0]} ${costPoints.join(' L')} L${xAt(data.length - 1)},${padT + plotH} L${padL},${padT + plotH} Z`;

  // Y-axis ticks for tokens (kept low so the larger label font doesn't crowd gridlines)
  const yTicks = 3;
  const tokenStep = maxTokens / yTicks;

  return (
    <div className="chart-wrapper">
      <div className="chart-header">
        <div className="chart-title">{title}</div>
        <div className="chart-legend">
          <span className="legend-item">
            <span className="legend-dot" style={{background: '#ff6b35'}}></span> tokens
          </span>
          <span className="legend-item">
            <span className="legend-dot" style={{background: '#4da6ff'}}></span> cost
          </span>
        </div>
      </div>
      <svg className="chart-svg" ref={svgRef} aria-label={title}
        onMouseDown={ds.onMouseDown} onMouseMove={ds.onMouseMove} onMouseUp={ds.onMouseUp}
        onMouseLeave={() => { setTooltip(null); ds.onCancel(); }}>
        {/* Y-axis gridlines + labels */}
        {Array.from({length: yTicks + 1}, (_, i) => {
          const val = tokenStep * i;
          const y = yTokens(val);
          return (
            <g key={i}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--border)" strokeWidth="0.5" />
              <text x={padL - 4} y={y + 4} textAnchor="end" className="chart-axis-label">
                {formatTokens(val)}
              </text>
            </g>
          );
        })}
        {/* Token area + line */}
        {data.length > 1 && <path d={tokenArea} fill="#ff6b35" opacity="0.1" />}
        <polyline points={tokenLine} fill="none" stroke="#ff6b35" strokeWidth="1.5" />
        {data.map((d, i) => (
          <circle key={d.start} cx={xAt(i)} cy={yTokens(d.tokens)} r="2.5" fill="#ff6b35"
            onMouseEnter={(e) => setTooltip({
              x: e.clientX, y: e.clientY,
              text: usageSummary(unit, d, `${formatTokens(d.tokens)} tokens, ${formatCost(d.cost)} (${d.sessions} sessions)`)
            })}
          />
        ))}
        {/* Cost area + line */}
        {data.length > 1 && <path d={costArea} fill="#4da6ff" opacity="0.08" />}
        <polyline points={costLine} fill="none" stroke="#4da6ff" strokeWidth="1.5" strokeDasharray="3,2" />
        {data.map((d, i) => (
          <circle key={d.start} cx={xAt(i)} cy={yCost(d.cost)} r="2" fill="#4da6ff"
            onMouseEnter={(e) => setTooltip({
              x: e.clientX, y: e.clientY,
              text: usageSummary(unit, d, `${formatCost(d.cost)} cost, ${formatTokens(d.tokens)} tokens`)
            })}
          />
        ))}
        {/* X-axis labels */}
        <PeriodLabels data={data} unit={unit} plotW={plotW} xAt={xAt} y={H - 5} />
        <DragBand drag={ds.drag} top={padT} height={plotH} />
      </svg>
      {tooltip && (
        <ChartTooltip at={tooltip}>{tooltip.text}</ChartTooltip>
      )}
    </div>
  );
}
