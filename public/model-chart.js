import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import { areaRuns, hoverBands } from "./chart-layout.mjs";
import { formatShare, formatTokens } from "./format.mjs";
import { splitModels } from "./model-series.mjs";
import { usageSummary } from "./period-labels.mjs";
import { PLOT_LEFT, PLOT_RIGHT, useElementSize, ChartTooltip, useDragSelect, DragBand, PeriodLabels } from "./chart-parts.js";

// How many models the legend may name; one line keeps the height for the plot.
const LEGEND_LIMIT = 6;

// One-line legend: the top models by average daily share that fit, then "+N" for
// every model not named on the line, which opens a floating list of all of them.
function ModelLegend({ models }) {
  const lineRef = useRef(null);
  const [named, setNamed] = useState(0);
  const [listAt, setListAt] = useState(null);

  // Items that don't fit wrap onto rows the line clips away.
  const countNamed = useCallback(() => {
    const items = [...lineRef.current.querySelectorAll('[data-model]')];
    setNamed(items.filter(el => el.offsetTop === lineRef.current.firstElementChild.offsetTop).length);
  }, []);
  useLayoutEffect(countNamed);
  useEffect(() => {
    const observer = new ResizeObserver(countNamed);
    observer.observe(lineRef.current);
    return () => observer.disconnect();
  }, [countNamed]);

  const unnamed = models.length - named;
  const openBelow = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    setListAt({ top: r.bottom + 4, right: document.documentElement.clientWidth - r.right });
  };

  return (
    <div className="chart-legend model-legend">
      <div className="legend-line" ref={lineRef}>
        {models.slice(0, LEGEND_LIMIT).map(m => (
          <span className="legend-item" data-model key={m.name}>
            <span className="legend-dot" style={{background: m.color}}></span>
            {m.name}
          </span>
        ))}
      </div>
      <button type="button" className="legend-more" popoverTarget="model-list" onClick={openBelow}
        aria-label={`Show all ${models.length} models`}
        style={{ visibility: unnamed > 0 ? 'visible' : 'hidden' }}>
        +{unnamed}
      </button>
      <div id="model-list" popover="auto" className="model-list" style={listAt}>
        <table>
          <thead>
            <tr><th>Model</th><th>Avg daily share</th><th>Tokens</th></tr>
          </thead>
          <tbody>
            {models.map(m => (
              <tr key={m.name}>
                <td><span className="legend-dot" style={{background: m.color}}></span>{' '}{m.name}</td>
                <td>{formatShare(m.share)}</td>
                <td>{formatTokens(m.tokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// `data` holds one point per `unit`; `days` holds the same usage per day, because the
// legend ranks models by their daily share whatever the points cover.
export function ModelChart({ data, unit, days, title, onSelectRange }) {
  const [tooltip, setTooltip] = useState(null);

  const [svgRef, { width: W, height: H }] = useElementSize();
  const padL = PLOT_LEFT, padR = PLOT_RIGHT, padT = 8, padB = 20;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const ds = useDragSelect(padL, plotW, data ? data.length : 0, (a, b) => onSelectRange(data[a].start, data[b].end));
  const split = useMemo(() => splitModels(data.map(({ start, models }) => ({ date: start, models }))), [data]);
  const legendModels = useMemo(() => splitModels(days).models, [days]);

  if (data.length === 0) return null;

  const xAt = (i) => padL + (data.length === 1 ? plotW / 2 : (i / (data.length - 1)) * plotW);
  const yAt = (pct) => padT + plotH - (pct / 100) * plotH;

  // Stack one area per model, bottom to top, broken where there is no usage.
  const runs = areaRuns(split.days.map(d => d.total > 0), padL, plotW);
  const stacked = split.days.map(() => 0);
  const areas = split.order.map(name => {
    const bottom = [...stacked];
    split.days.forEach((d, i) => { stacked[i] += d.models.find(m => m.name === name)?.share ?? 0; });
    const path = runs.map(run => {
      const corners = (heights) => run.map(({ index, x }) => `${x},${yAt(heights[index])}`);
      return `M${corners(stacked).join(' L')} L${corners(bottom).toReversed().join(' L')} Z`;
    }).join(' ');
    return { name, path };
  });

  const bands = hoverBands(data.length, padL, plotW);
  return (
    <div className="chart-wrapper">
      <div className="chart-header">
        <div className="chart-title">{title}</div>
        <ModelLegend models={legendModels} />
      </div>
      <svg className="chart-svg" ref={svgRef} aria-label={title}
        onMouseDown={ds.onMouseDown} onMouseMove={ds.onMouseMove} onMouseUp={ds.onMouseUp}
        onMouseLeave={() => { setTooltip(null); ds.onCancel(); }}>
        {/* Y-axis gridlines */}
        {[0, 50, 100].map(pct => (
          <g key={pct}>
            <line x1={padL} y1={yAt(pct)} x2={W - padR} y2={yAt(pct)} stroke="var(--border)" strokeWidth="0.5" />
            <text x={padL - 4} y={yAt(pct) + 4} textAnchor="end" className="chart-axis-label">
              {pct}%
            </text>
          </g>
        ))}
        {/* Stacked areas */}
        {areas.map(({ name, path }) => (
          <path key={name} d={path} fill={split.colors[name]} opacity="0.75" />
        ))}
        {/* Hover targets */}
        {split.days.map((d, i) => (
          <rect key={d.date} x={bands[i].x} y={padT} width={bands[i].width} height={plotH}
            fill="transparent" cursor="pointer"
            onMouseMove={(e) => setTooltip({ x: e.clientX, y: e.clientY, label: usageSummary(unit, data[i], `${formatTokens(d.total)} tokens`), usage: d })}
          />
        ))}
        {/* X-axis labels */}
        <PeriodLabels data={data} unit={unit} plotW={plotW} xAt={xAt} y={H - 5} />
        <DragBand drag={ds.drag} top={padT} height={plotH} />
      </svg>
      {tooltip && (
        <ChartTooltip at={tooltip}>
          <div>{tooltip.label}</div>
          {tooltip.usage.models.map(m => (
            <div className="tooltip-model" key={m.name}>
              <span className="legend-dot" style={{background: m.color}}></span>
              <span>{m.name}</span>
              <span className="tooltip-share">{formatShare(m.share)}</span>
            </div>
          ))}
        </ChartTooltip>
      )}
    </div>
  );
}
