import React, { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import { createRoot } from "react-dom/client";
import { accessNotice } from "./access-notice.mjs";
import { beadView } from "./bead-view.mjs";
import { areaRuns, hoverBands, labelIntervalFor } from "./chart-layout.mjs";
import { jsonBody } from "./json-body.mjs";
import { shortModel, splitModels } from "./model-series.mjs";
import { MONTHS, axisLabel, usageSummary } from "./period-labels.mjs";
import { failedFigures, figureText, selectionLoads } from "./selection-figures.mjs";
import { createSessionList, measuredText, wipCountsByProject } from "./session-list.mjs";

// --- Utility Functions ---

function formatTokens(n) {
  if (!n) return '0';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
  return n.toString();
}

function formatCost(n) {
  if (!n) return '$0.00';
  if (n >= 100) return '$' + n.toFixed(0);
  return '$' + n.toFixed(2);
}

function formatCount(n) {
  return n || 0;
}

function formatDuration(ms) {
  if (!ms) return '0m';
  const totalMin = Math.round(ms / 60000);
  if (totalMin < 60) return totalMin + 'm';
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (mins === 0) return hours + 'h';
  return hours + 'h ' + mins + 'm';
}

function formatDate(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const month = (d.getMonth() + 1).toString().padStart(2, '0');
  const day = d.getDate().toString().padStart(2, '0');
  const hours = d.getHours().toString().padStart(2, '0');
  const mins = d.getMinutes().toString().padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day} ${hours}:${mins}`;
}

// Accessibility props for clickable non-form elements: keyboard activation +
// button role so they work for screen readers and tabbing.
function clickableProps(onActivate) {
  return {
    role: 'button',
    tabIndex: 0,
    onClick: onActivate,
    onKeyDown: (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onActivate(e);
      }
    },
  };
}

// Collapsed state of a panel, remembered across reloads under `key`.
// `defaultCollapsed` is called when nothing is stored yet.
function useStoredCollapse(key, defaultCollapsed) {
  const [collapsed, setCollapsed] = useState(() => {
    const stored = localStorage.getItem(key);
    return stored === null ? defaultCollapsed() : stored === 'true';
  });
  const store = (next) => {
    localStorage.setItem(key, String(next));
    setCollapsed(next);
  };
  return [collapsed, store];
}

// --- Chart Components ---

// The charts share their side margins so that days line up from chart to chart.
// Labels are centered on their point, so each margin holds half of the widest one.
const PLOT_LEFT = 56, PLOT_RIGHT = 48;

// Widest x-axis labels in px, with a gap: "12/30", "Week of 12/30" and "Dec '26".
const LABEL_WIDTHS = { day: 46, week: 104, month: 54 };

// Rendered size of an element, for drawing a chart 1:1 in px: text keeps its size
// and nothing is stretched, whatever shape the panel has.
function useElementSize() {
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
function ChartTooltip({ at, children }) {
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

function formatShare(share) {
  return share < 1 ? '<1%' : `${share.toFixed(0)}%`;
}

// mode 'point' maps x to the nearest of `count` evenly-spaced points (plotW / (count-1)
// spacing) — matches charts that plot vertices, e.g. LineChart/ModelChart.
// mode 'band' maps x to the band it falls in (plotW / count spacing) — matches charts
// that render bars centered in equal-width bands, e.g. MonthlySpendChart. Using 'point'
// mode against a bar chart systematically misattributes x positions near band edges,
// since bar centers (plotW/count spacing) don't line up with point positions
// (plotW/(count-1) spacing).
function useDragSelect(padL, plotW, count, onDone, { mode = 'point' } = {}) {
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

// `data` holds one point per `unit` ('day', 'week' or 'month').
function LineChart({ data, unit, title, onSelectRange }) {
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

  const labelInterval = labelIntervalFor(data.length, plotW, LABEL_WIDTHS[unit]);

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
        {data.map((d, i) => (
          i % labelInterval === 0 ? (
            <text key={d.start} x={xAt(i)} y={H - 5} textAnchor="middle" className="chart-label">
              {axisLabel(unit, d)}
            </text>
          ) : null
        ))}
        {ds.drag && <rect x={Math.min(ds.drag.x0, ds.drag.x1)} y={padT} width={Math.abs(ds.drag.x1 - ds.drag.x0)} height={plotH} fill="var(--blue)" opacity="0.15" stroke="var(--blue)" strokeWidth="0.5" />}
      </svg>
      {tooltip && (
        <ChartTooltip at={tooltip}>{tooltip.text}</ChartTooltip>
      )}
    </div>
  );
}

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
function ModelChart({ data, unit, days, title, onSelectRange }) {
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
  const labelInterval = labelIntervalFor(data.length, plotW, LABEL_WIDTHS[unit]);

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
        {data.map((d, i) => (
          i % labelInterval === 0 ? (
            <text key={d.start} x={xAt(i)} y={H - 5} textAnchor="middle" className="chart-label">
              {axisLabel(unit, d)}
            </text>
          ) : null
        ))}
        {ds.drag && <rect x={Math.min(ds.drag.x0, ds.drag.x1)} y={padT} width={Math.abs(ds.drag.x1 - ds.drag.x0)} height={plotH} fill="var(--blue)" opacity="0.15" stroke="var(--blue)" strokeWidth="0.5" />}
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

function MonthlySpendChart({ data, title, onSelectRange }) {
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
        {ds.drag && <rect x={Math.min(ds.drag.x0, ds.drag.x1)} y={padT} width={Math.abs(ds.drag.x1 - ds.drag.x0)} height={plotH} fill="var(--blue)" opacity="0.15" stroke="var(--blue)" strokeWidth="0.5" />}
      </svg>
      {tooltip && (
        <ChartTooltip at={tooltip}>{tooltip.text}</ChartTooltip>
      )}
    </div>
  );
}

// Takes the place of a chart whose data could not be loaded.
function FailedChart({ title }) {
  return (
    <div className="chart-wrapper">
      <div className="chart-header"><div className="chart-title">{title}</div></div>
      <div className="chart-load-error" role="alert">Could not be loaded</div>
    </div>
  );
}

// `usage` and `monthlyStats` are { error } if their request failed.
// `fill` stretches the charts over the free height instead of their minimum.
function ChartsPanel({ usage, monthlyStats, onSelectRange, fill }) {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <>
      <div className="charts-toggle" {...clickableProps(() => setCollapsed(!collapsed))}>
        <span className={`charts-toggle-arrow ${collapsed ? 'collapsed' : ''}`}>▼</span>
        <span>ACTIVITY</span>
      </div>
      {!collapsed && (
        <div className={`charts-panel ${fill ? 'fill' : ''}`}>
          <div className="charts-container">
            {usage.error
              ? <FailedChart title="USAGE OVER TIME" />
              : <LineChart data={usage.points} unit={usage.unit} title="USAGE OVER TIME" onSelectRange={onSelectRange} />}
            {usage.error
              ? <FailedChart title="MODEL SPLIT" />
              : <ModelChart data={usage.points} unit={usage.unit} days={usage.days} title="MODEL SPLIT" onSelectRange={onSelectRange} />}
            {monthlyStats.error
              ? <FailedChart title="MONTHLY SPEND vs MAX PLAN" />
              : <MonthlySpendChart data={monthlyStats} title="MONTHLY SPEND vs MAX PLAN" onSelectRange={onSelectRange} />}
          </div>
        </div>
      )}
    </>
  );
}

// One bead number: a loading mark until it is known, a dash when it cannot be.
function BeadNumber({ value, loading, title }) {
  if (loading) return <output className="loading-pulse bead-number bead-loading" aria-label="Loading bead counts">···</output>;
  if (value === null) return <span className="bead-number" title={title}>—</span>;
  return <span className="bead-number">{value}</span>;
}

function BeadCount({ view, value }) {
  return <BeadNumber value={value} loading={view.state === 'loading'} title={view.title} />;
}

function BeadCost({ view }) {
  return <BeadNumber value={view.cost === null ? null : formatCost(view.cost)}
    loading={view.state === 'loading' || view.costLoading} title={view.title} />;
}

// All answer from the last refresh of the index, which loading the projects runs, so call only after that.
function loadSessionHealth(setWipSessions, setDuplicates, setUnreadable) {
  fetch('/api/wip').then(jsonBody).then(setWipSessions).catch(console.error);
  fetch('/api/duplicates').then(jsonBody).then(setDuplicates).catch(() => setDuplicates([]));
  fetch('/api/unreadable').then(jsonBody).then(setUnreadable).catch(console.error);
}

// --- Components ---

// Session ids are UUIDs, so one shared across machines is never coincidence: a
// transcript history was copied. The dashboard credits the copy's sessions to
// the machine that owns them; the copy itself has to be fixed in the mirror.
function MirrorWarning({ duplicates }) {
  if (!duplicates || duplicates.length === 0) return null;
  return (
    <output className="mirror-warning">
      <span className="mirror-warning-tag">MIRROR</span>
      <span className="mirror-warning-body">
        {duplicates.map(d => (
          <span className="mirror-warning-line" key={`${d.machine}/${d.shadowedBy}`}>
            <strong>{d.machine}</strong> holds a copy of {d.sessionCount.toLocaleString()}{' '}
            {d.sessionCount === 1 ? 'session' : 'sessions'} belonging to <strong>{d.shadowedBy}</strong>,
            so its totals are not its own. Remove {d.machine} from your agent-downlink mirror.
          </span>
        ))}
      </span>
    </output>
  );
}

// Not remembered when dismissed, so it is back on the next page load while access is missing.
function AccessSnackbar({ notice, onDismiss }) {
  if (!notice) return null;
  return (
    <output className="snackbar">
      <span className="snackbar-tag">NO ACCESS</span>
      <span className="snackbar-body">
        {notice.message}
        {notice.paths.map(path => <span className="snackbar-path" key={path}>{path}</span>)}
      </span>
      <button type="button" className="snackbar-dismiss" aria-label="Dismiss" onClick={onDismiss}>✕</button>
    </output>
  );
}

function formatPercent(value) {
  return value == null ? '–' : `${Math.round(value)}%`;
}

function TopBar({ stats, searchQuery, onSearch, wipFilter, onToggleWip, wipCount, timeRange, onClearRange, bead, machines, selectedMachine, onSelectMachine, planUsage }) {
  return (
    <div className="top-bar">
      <span className="top-bar-title">CC-MISSION-CONTROL</span>
      <div className="top-bar-stats">
        <span className="stat-item">
          <span className="stat-label">Projects</span>
          <span className="stat-value green">{figureText(stats, 'projectCount', formatCount)}</span>
        </span>
        <span className="stat-item">
          <span className="stat-label">Sessions</span>
          <span className="stat-value">{figureText(stats, 'sessionCount', formatCount)}</span>
        </span>
        <span className="stat-item money">
          <span className="stat-label">Est. Cost</span>
          <span className="stat-value cost">{figureText(stats, 'totalCost', formatCost)}</span>
        </span>
        <span className="stat-item">
          <span className="stat-label">Time Saved</span>
          <span className="stat-value time">{figureText(stats, 'timeSavedMs', formatDuration)}</span>
        </span>
        <span className="stat-item">
          <span className="stat-label">Multiplier</span>
          <span className="stat-value">{figureText(stats, 'multiplier', n => `${n || '-'}x`)}</span>
        </span>
        {planUsage && (
          <span className="stat-item" title={`Claude plan limits used, as of ${new Date(planUsage.sampledAt).toLocaleString()}`}>
            <span className="stat-label">Plan 5h / 7d</span>
            <span className="stat-value">{formatPercent(planUsage.fiveHour)} / {formatPercent(planUsage.sevenDay)}</span>
          </span>
        )}
        {bead && (
          <span className="stat-item money" title={bead.title}>
            <span className="stat-label">{bead.label}</span>
            <span className="stat-value cost"><BeadCost view={bead} /></span>
          </span>
        )}
      </div>
      <div className="top-bar-controls">
        {(timeRange.from || timeRange.to) && (
          <button type="button" className="timerange-chip" onClick={onClearRange}>
            {timeRange.from} → {timeRange.to} ✕
          </button>
        )}
        {machines.length > 0 && (
          <select className="machine-select" value={selectedMachine || ''} onChange={(e) => onSelectMachine(e.target.value || null)} title="Scope the dashboard to one machine">
            <option value="">All machines</option>
            {machines.map(m => <option key={m.machine} value={m.machine}>{m.machine}</option>)}
          </select>
        )}
        <button
          type="button"
          className={`wip-filter-btn ${wipFilter ? 'active' : ''}`}
          onClick={onToggleWip}
        >
          WIP{wipCount > 0 ? ` (${wipCount})` : ''}
        </button>
        <input
          className="search-input"
          type="text"
          placeholder="Search sessions..."
          value={searchQuery}
          onChange={(e) => onSearch(e.target.value)}
        />
      </div>
    </div>
  );
}

// `failed` says that the projects could not be loaded for the selected machine, so the
// counts in `projects` are not its own.
function Sidebar({ projects, failed, selectedProject, onSelect, activeSessions, wipCounts }) {
  const activeProjects = new Set(activeSessions.map(s => s.cwd));

  const totalSessions = projects.reduce((sum, p) => sum + p.sessionCount, 0);

  return (
    <div className="sidebar">
      <div className="sidebar-header">Projects</div>
      <div
        className={`project-item all-projects ${selectedProject === '__all__' ? 'active' : ''}`}
        {...clickableProps(() => onSelect('__all__'))}
      >
        <span className="project-dot" style={{background: 'var(--green)'}}></span>
        <span className="project-name" style={{fontWeight: 600}}>All Projects</span>
        <span className="project-count">{failed ? '—' : totalSessions}</span>
      </div>
      <div className="sidebar-divider"></div>
      {projects.map(p => {
        let dotClass = '';
        if (activeProjects.has(p.localPath)) dotClass = 'active';
        else if (p.sessionCount > 0) dotClass = 'has-sessions';
        const wip = wipCounts[p.key] || 0;

        return (
          <div
            key={p.key}
            className={`project-item ${selectedProject === p.key ? 'active' : ''}`}
            {...clickableProps(() => onSelect(p.key))}
          >
            <span className={`project-dot ${dotClass}`}></span>
            <span className="project-name">{p.name}</span>
            <span className="project-count">
              {failed ? '—' : p.sessionCount}{wip > 0 ? <span className="wip-count"> ({wip} WIP)</span> : ''}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function StatusDot({ sessionId, status, onChange }) {
  const handleClick = (e) => {
    e.stopPropagation();
    // Cycle: null -> wip -> complete -> null
    let next;
    if (!status) next = 'wip';
    else if (status === 'wip') next = 'complete';
    else next = null;
    fetch(`/api/sessions/${sessionId}/status`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: next })
    })
      .then(r => r.json())
      .then(() => onChange(next))
      .catch(console.error);
  };

  const APPEARANCE = {
    wip: { cls: 'status-dot wip', title: 'WIP — click to mark complete' },
    complete: { cls: 'status-dot complete', title: 'Complete — click to clear' },
  };
  const { cls, title } = APPEARANCE[status] || { cls: 'status-dot', title: 'Click to mark WIP' };
  const label = status === 'complete' ? '\u2713' : '';

  return (
    <span className={cls} {...clickableProps(handleClick)} title={title}>{label}</span>
  );
}

function EditableSummary({ sessionId, sessionName, summary, source, onSave }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(summary || '');
  const inputRef = useRef(null);

  // Double-clicking to edit should leave the cursor in the field
  useLayoutEffect(() => {
    if (editing) inputRef.current.focus();
  }, [editing]);

  const handleSave = () => {
    setEditing(false);
    if (value !== (summary || '')) {
      onSave(sessionId, value);
    }
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        className="summary-edit-input"
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={handleSave}
        onKeyDown={(e) => {
          if (e.key === 'Enter') handleSave();
          if (e.key === 'Escape') {
            setValue(summary || '');
            setEditing(false);
          }
        }}
      />
    );
  }

  return (
    <span
      className="summary-text"
      onDoubleClick={() => { setValue(summary || ''); setEditing(true); }}
      title={sessionName ? `${sessionName}\n\nDouble-click to edit summary` : 'Double-click to edit'}
    >
      {source === 'cowork' && <span className="source-pill">COWORK</span>}
      {sessionName && <span className="summary-name">{sessionName}</span>}
      {sessionName && summary && <span className="summary-sep"> · </span>}
      {summary || (sessionName ? '' : '(no summary)')}
    </span>
  );
}

const COLUMNS = [
  {
    key: 'status', label: '', className: 'col-status', prio: 1, sortField: null,
    render: (s, ctx) => (
      s.sessionId && <StatusDot sessionId={s.sessionId} status={s.status} onChange={(status) => ctx.onStatusChange(s, status)} />
    )
  },
  {
    key: 'created', label: 'Created', className: 'col-date', prio: 1, sortField: 'firstTimestamp',
    render: (s) => formatDate(s.firstTimestamp),
    title: (s) => s.firstTimestamp ? new Date(s.firstTimestamp).toLocaleString() : undefined
  },
  {
    key: 'lastActive', label: 'Last Active', className: 'col-date', prio: 3, sortField: 'lastTimestamp',
    render: (s) => formatDate(s.lastTimestamp),
    title: (s) => s.lastTimestamp ? new Date(s.lastTimestamp).toLocaleString() : undefined
  },
  {
    key: 'sessionid', label: '', className: 'col-sessionid', prio: 2, sortField: null,
    render: (s, ctx) => (
      s.sessionId && (
        <button
          type="button"
          className={`sessionid-btn ${s.sessionName ? 'named' : ''} ${ctx.copied === s.sessionId ? 'copied' : ''}`}
          onClick={(e) => { e.stopPropagation(); ctx.handleCopyId(s.sessionId); }}
          title={s.sessionName ? `${s.sessionName}\n${s.sessionId}` : s.sessionId}
        >
          {ctx.copied === s.sessionId ? 'copied' : 'sessionid'}
        </button>
      )
    )
  },
  {
    key: 'actions', label: '', className: 'col-actions', prio: 1, sortField: null,
    render: (s, ctx) => (
      s.sessionId && (() => {
        const msg = ctx.restoreMsg?.sessionId === s.sessionId ? ctx.restoreMsg : null;
        const isRestoring = ctx.restoring === s.sessionId;

        if (msg?.type === 'error') {
          return <button type="button" className="restore-btn restore-error-btn"
            title={msg.text}
            onClick={(e) => { e.stopPropagation(); ctx.setRestoreMsg(null); }}
          >Error</button>;
        }

        if (msg?.type === 'partial') {
          return <button type="button" className={`restore-btn restore-copy-btn${msg.copied ? ' copied' : ''}`}
            title={`Click to copy: ${msg.text}`}
            onClick={(e) => {
              e.stopPropagation();
              navigator.clipboard.writeText(msg.text).then(() => {
                ctx.setRestoreMsg({ ...msg, copied: true });
                setTimeout(() => ctx.setRestoreMsg(null), 2000);
              }).catch(console.error);
            }}
          >{msg.copied ? 'Copied!' : 'Copy Cmd'}</button>;
        }

        const localPath = ctx.localPathFor(s);
        const isLocal = s.machine === null || s.machine === ctx.localMachine;
        // Cowork ran inside the Desktop app's VM; there is nothing to resume in a terminal
        if (!isLocal || !localPath || s.source === 'cowork') return null;
        return <button
          type="button"
          className={`restore-btn ${isRestoring ? 'restoring' : ''}`}
          onClick={(e) => { e.stopPropagation(); ctx.handleRestore(s.sessionId, localPath); }}
          title={`Resume session\n${s.sessionId}`}
          disabled={isRestoring}
        >{isRestoring ? '...' : 'Launch'}</button>;
      })()
    )
  },
  {
    key: 'project', label: 'Project', className: 'col-project', prio: 1, sortField: 'projectName',
    // A session known only from history.jsonl has no project to select
    render: (s, ctx) => s.projectKey ? (
      <span className={`project-link ${s.projectName?.includes('/') ? 'is-path' : ''}`} {...clickableProps((e) => { e.stopPropagation(); ctx.onSelectProject?.(s.projectKey); })}>
        <bdi>{s.projectName || '-'}</bdi>
      </span>
    ) : '-',
    title: (s) => s.projectName
  },
  {
    key: 'machine', label: 'Machine', className: 'col-machine', prio: 3, sortField: 'machine',
    render: (s) => s.machine || ''
  },
  {
    key: 'summary', label: 'Summary / Session Name', className: 'col-summary', prio: 1, sortField: 'summary',
    render: (s, ctx) => <EditableSummary sessionId={s.sessionId} sessionName={s.sessionName} summary={s.summary} source={s.source} onSave={ctx.onSummaryEdit} />
  },
  {
    key: 'model', label: 'Model', className: 'col-model', prio: 2, sortField: 'primaryModel',
    render: (s) => shortModel(s.primaryModel)
  },
  {
    key: 'subs', label: 'Subs', className: 'col-subs', prio: 3, sortField: 'subagentCount',
    render: (s) => s.subagentCount > 0 ? s.subagentCount : ''
  },
  {
    key: 'tokens', label: 'Tokens', className: 'col-tokens', prio: 2, sortField: 'totalTokens',
    render: (s) => measuredText(s.totalTokens, formatTokens)
  },
  {
    key: 'cost', label: 'Cost', className: 'col-cost', prio: 1, sortField: 'totalCost',
    render: (s) => measuredText(s.totalCost, formatCost)
  },
  {
    key: 'duration', label: 'Duration', className: 'col-duration', prio: 3, sortField: 'durationMs',
    render: (s) => measuredText(s.durationMs, formatDuration)
  },
  {
    key: 'turns', label: 'Turns', className: 'col-turns', prio: 3, sortField: 'turnCount',
    render: (s) => measuredText(s.turnCount, String)
  }
];

// Placed after the last row; calls onNear once that is about to scroll into view.
function ListEnd({ onNear }) {
  const ref = useRef(null);
  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) onNear(); },
      { root: ref.current.closest('.session-table-container'), rootMargin: '0px 0px 600px 0px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return <div className="session-list-end" ref={ref}></div>;
}

function LoadError({ message, onRetry }) {
  return (
    <div className="session-load-error" role="alert">
      <span>{message}</span>
      <button type="button" onClick={onRetry}>Retry</button>
    </div>
  );
}

function SessionTable({ list, sortField, sortDir, onSort, onStatusChange, onSummaryEdit, showProject, showMachine, onSelectProject, localMachine, localPathFor }) {
  const [restoring, setRestoring] = useState(null);
  const [restoreMsg, setRestoreMsg] = useState(null);
  const [copied, setCopied] = useState(null);

  const handleSort = (field) => {
    if (sortField === field) {
      onSort(field, sortDir === 'asc' ? 'desc' : 'asc');
    } else {
      onSort(field, 'desc');
    }
  };

  const handleRestore = (sessionId, cwd) => {
    if (!sessionId || !cwd) return;
    setRestoring(sessionId);
    setRestoreMsg(null);
    fetch(`/api/restore/${sessionId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd })
    })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          setRestoreMsg({ sessionId, type: 'error', text: data.error });
        } else if (data.partial && data.resumeCommand) {
          setRestoreMsg({ sessionId, type: 'partial', text: data.resumeCommand });
        }
        setTimeout(() => setRestoring(null), 2000);
      })
      .catch(() => {
        setRestoreMsg({ sessionId, type: 'error', text: 'Network error launching terminal' });
        setRestoring(null);
      });
  };

  const handleCopyId = (sessionId) => {
    navigator.clipboard.writeText(sessionId).then(() => {
      setCopied(sessionId);
      setTimeout(() => setCopied(null), 1500);
    }).catch(console.error);
  };

  const arrow = (field) => {
    if (sortField !== field) return '';
    return sortDir === 'asc' ? ' ▲' : ' ▼';
  };

  const columns = COLUMNS.filter(c => (c.key !== 'project' || showProject) && (c.key !== 'machine' || showMachine));

  const ctx = {
    onStatusChange, onSummaryEdit, onSelectProject,
    restoring, restoreMsg, copied,
    setRestoreMsg, handleRestore, handleCopyId,
    localMachine, localPathFor
  };

  let end = null;
  if (list.loading) {
    end = <div className="session-list-loading"><span className="loading-pulse">Loading more sessions...</span></div>;
  } else if (list.error) {
    end = <LoadError message="More sessions could not be loaded" onRetry={list.loadMore} />;
  } else if (list.rows.length < list.total) {
    end = <ListEnd onNear={list.loadMore} />;
  }

  return (
    <div className="session-table-container">
      <table className="session-table">
        <thead>
          <tr>
            {columns.map(c => (
              <th
                key={c.key}
                className={`${c.className} prio-${c.prio}`}
                onClick={c.sortField ? () => handleSort(c.sortField) : undefined}
              >
                {c.label}{c.sortField ? arrow(c.sortField) : ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {list.rows.map((s, i) => (
            <tr key={`${s.sessionId}-${i}`}>
              {columns.map(c => (
                <td key={c.key} className={`${c.className} prio-${c.prio}`} title={c.title ? c.title(s) : undefined}>
                  {c.render(s, ctx)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {end}
    </div>
  );
}

function Rollup({ aggregate, bead, machines }) {
  const [collapsed, setCollapsed] = useStoredCollapse('rollupCollapsed',
    () => window.matchMedia('(max-height: 820px), (max-width: 1100px)').matches);

  if (!aggregate) return null;

  const models = Object.entries(aggregate.tokensByModel || {});
  const subModels = Object.entries(aggregate.subagentTokensByModel || {});
  const subCountByModel = aggregate.subagentCountByModel || {};
  const totalTokens = models.reduce((sum, [, m]) => sum + m.input + m.output + m.cacheRead + m.cacheWrite, 0);
  const totalSubTokens = subModels.reduce((sum, [, m]) => sum + m.input + m.output + m.cacheRead + m.cacheWrite, 0);
  const totalSubCost = subModels.reduce((sum, [, m]) => sum + m.cost, 0);

  return (
    <>
      <div className="rollup-toggle" {...clickableProps(() => setCollapsed(!collapsed))}>
        <span className={`rollup-toggle-arrow ${collapsed ? 'collapsed' : ''}`}>▼</span>
        <span>ROLLUP</span>
        {collapsed && (
          <span className="rollup-digest">
            {aggregate.error ? '—' : formatTokens(totalTokens)} tok · {figureText(aggregate, 'totalSubagentCount', formatCount)} subs
            {bead && (
              <>
                {' · beads '}<BeadCount view={bead} value={bead.state === 'ready' ? `${bead.closed}/${bead.created}` : null} />
                {' · $/bead '}<BeadCost view={bead} />
              </>
            )}
            {' · '}{figureText(aggregate, 'totalDurationMs', formatDuration)}
          </span>
        )}
      </div>
      {!collapsed && (
        <div className="rollup">
        <div className="rollup-section">
          <div className="rollup-title">Tokens by Model</div>
          <div className="rollup-list">
            {aggregate.error && '—'}
            {models.map(([model, tokens]) => {
              const modelTotal = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
              const pct = totalTokens > 0 ? (modelTotal / totalTokens * 100) : 0;
              return (
                <div className="model-bar" key={model}>
                  <div className="model-bar-track">
                    <div className="model-bar-fill" style={{ width: Math.max(pct, 1) + '%' }}></div>
                  </div>
                  <span className="model-bar-label">
                    <span className="model-name">{shortModel(model)}</span> {formatTokens(modelTotal)} ({pct.toFixed(0)}%) <span className="rollup-value cost">{formatCost(tokens.cost)}</span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
        {aggregate.totalSubagentCount > 0 && (
          <div className="rollup-section">
            <div className="rollup-title">Subagents</div>
            <div className="subagent-summary">
              {aggregate.totalSubagentCount} subagent{aggregate.totalSubagentCount !== 1 ? 's' : ''} · {formatTokens(totalSubTokens)} tokens · {formatCost(totalSubCost)}
            </div>
            <div className="rollup-list">
              {subModels.map(([model, tokens]) => {
                const modelTotal = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
                const count = subCountByModel[model] || 0;
                return (
                  <div className="subagent-model-row" key={model}>
                    <span className="model-name">{shortModel(model)}</span> {count} subagent{count !== 1 ? 's' : ''} · {formatTokens(modelTotal)} · <span className="rollup-value cost">{formatCost(tokens.cost)}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {bead && (
          <div className="rollup-section">
            <div className="rollup-title">Beads</div>
            <div><span className="rollup-label">Closed</span> <span className="rollup-value"><BeadCount view={bead} value={bead.closed} /></span></div>
            <div><span className="rollup-label">Created</span> <span className="rollup-value"><BeadCount view={bead} value={bead.created} /></span></div>
            <div><span className="rollup-label">{bead.label.toLowerCase()}</span> <span className="rollup-value cost"><BeadCost view={bead} /></span></div>
          </div>
        )}
        <div className="rollup-section">
          <div className="rollup-title">Totals</div>
          <div><span className="rollup-label">Input</span> <span className="rollup-value">{figureText(aggregate, 'totalInputTokens', formatTokens)}</span></div>
          <div><span className="rollup-label">Output</span> <span className="rollup-value">{figureText(aggregate, 'totalOutputTokens', formatTokens)}</span></div>
          <div><span className="rollup-label">Cache Read</span> <span className="rollup-value">{figureText(aggregate, 'totalCacheReadTokens', formatTokens)}</span></div>
          <div><span className="rollup-label">Cache Write</span> <span className="rollup-value">{figureText(aggregate, 'totalCacheWriteTokens', formatTokens)}</span></div>
          <div><span className="rollup-label">Tool Calls</span> <span className="rollup-value">{figureText(aggregate, 'totalToolCalls', formatCount)}</span></div>
        </div>
        <div className="rollup-section">
          <div className="rollup-title">Time</div>
          <div><span className="rollup-label">Claude Time</span> <span className="rollup-value time">{figureText(aggregate, 'totalDurationMs', formatDuration)}</span></div>
          <div><span className="rollup-label">Est. Manual</span> <span className="rollup-value cost">{figureText(aggregate, 'totalDurationMs', ms => formatDuration(ms * 8))}</span></div>
          <div><span className="rollup-label">Time Saved</span> <span className="rollup-value green">{figureText(aggregate, 'timeSavedMs', formatDuration)}</span></div>
        </div>
        {machines.length > 0 && (
          <div className="rollup-section">
            <div className="rollup-title">By Machine</div>
            {machines.map(m => (
              <div key={m.machine}>
                <span className="rollup-label">{m.machine}</span>{' '}
                <span className="rollup-value">{m.sessionCount} sess</span> · {formatTokens(m.aggregate.totalInputTokens + m.aggregate.totalOutputTokens + m.aggregate.totalCacheReadTokens + m.aggregate.totalCacheWriteTokens)} · {m.aggregate.totalSubagentCount} subs · <span className="rollup-value cost">{formatCost(m.aggregate.totalCost)}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      )}
    </>
  );
}

function BottomBar({ activeSessions }) {
  return (
    <div className="bottom-bar">
      <span>
        {activeSessions.length > 0 ? (
          <span className="active-indicator">
            ● ACTIVE: {activeSessions.map(s =>
              `${s.cwd.split('/').pop()} (pid:${s.pid})`
            ).join(' | ')}
          </span>
        ) : (
          <span>No active sessions</span>
        )}
      </span>
      <span>CC-MISSION-CONTROL v0.1.0</span>
    </div>
  );
}

// --- Main App ---

// '' when no window is set, else a from/to query fragment prefixed with sep ('?' or '&')
function rangeQuery(timeRange, sep) {
  const parts = [];
  if (timeRange.from) parts.push(`from=${encodeURIComponent(timeRange.from)}`);
  if (timeRange.to) parts.push(`to=${encodeURIComponent(timeRange.to)}`);
  return sep + parts.join('&');
}

async function fetchSessionPage(query, offset) {
  const response = await fetch(`/api/sessions?${query}&offset=${offset}`);
  return jsonBody(response);
}

// The rows for `query`, starting again from the first page whenever it changes.
// Layout effects, so rows of the previous query are never painted under the new one.
function useSessionList(query) {
  const [state, setState] = useState({ rows: [], total: null, loading: true, error: null });
  const list = useRef(null);
  useLayoutEffect(() => {
    list.current = createSessionList({ fetchPage: fetchSessionPage, onChange: setState });
    return () => list.current.close();
  }, []);
  useLayoutEffect(() => { list.current.show(query); }, [query]);
  useEffect(() => { if (state.error) console.error('Failed to load sessions:', state.error); }, [state.error]);
  return {
    ...state,
    loadMore: () => list.current.loadMore(),
    update: (sessionId, changes) => list.current.update(sessionId, changes),
  };
}

// Mounted only while the table is shown, so a folded table requests and holds no rows.
function SessionsPane({ query, onStatusChange, tableProps }) {
  const list = useSessionList(query);

  const handleStatusChange = (session, status) => {
    list.update(session.sessionId, { status });
    onStatusChange(session, status);
  };

  const handleSummaryEdit = (sessionId, summary) => {
    fetch(`/api/sessions/${sessionId}/summary`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary })
    })
      .then(r => r.json())
      .then(() => list.update(sessionId, { summary }))
      .catch(console.error);
  };

  let table;
  if (list.rows.length > 0) {
    table = <SessionTable list={list} {...tableProps}
      onStatusChange={handleStatusChange} onSummaryEdit={handleSummaryEdit} />;
  } else if (list.loading) {
    table = <div className="loading"><span className="loading-pulse">Loading sessions...</span></div>;
  } else if (list.error) {
    table = <LoadError message="Sessions could not be loaded" onRetry={list.loadMore} />;
  } else {
    table = <div className="empty-state">No sessions found</div>;
  }
  return <div className="sessions-pane">{table}</div>;
}

// Summarizes the current view and folds the sessions table beneath it.
function ContentHeader({ title, figures, tableShown, onToggleTable }) {
  return (
    <div className="content-header" {...clickableProps(onToggleTable)} aria-expanded={tableShown}>
      <span className="content-title">
        <span className={`charts-toggle-arrow ${tableShown ? '' : 'collapsed'}`}>▼</span>
        <span>{title}</span>
      </span>
      <div className="content-stats">
        <span>Sessions: <strong>{figureText(figures, 'sessionCount', formatCount)}</strong></span>
        <span>Cost: <strong style={{color: 'var(--amber)'}}>{figureText(figures, 'totalCost', formatCost)}</strong></span>
        <span>Time: <strong style={{color: 'var(--blue)'}}>{figureText(figures, 'totalDurationMs', formatDuration)}</strong></span>
      </div>
    </div>
  );
}

function App() {
  const [projects, setProjects] = useState([]);
  const [projectsFailed, setProjectsFailed] = useState(false);
  const [selectedProject, setSelectedProject] = useState(null);
  const [stats, setStats] = useState({});
  const [usage, setUsage] = useState({ unit: 'day', points: [], days: [] });
  const [monthlyStats, setMonthlyStats] = useState([]);
  const [activeSessions, setActiveSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchText, setSearchText] = useState(''); // searchQuery, once typing pauses
  const [sortField, setSortField] = useState('firstTimestamp');
  const [sortDir, setSortDir] = useState('desc');
  const [wipFilter, setWipFilter] = useState(false);
  const [wipSessions, setWipSessions] = useState({});
  const [timeRange, setTimeRange] = useState({ from: null, to: null });
  const [beadsStats, setBeadsStats] = useState(null);
  const [globalBeads, setGlobalBeads] = useState(null);
  // Spend behind $/Bead: null until it arrives for the current selection, NaN if it failed
  const [spend, setSpend] = useState(null);
  const [projectSpend, setProjectSpend] = useState(null);
  const [localSpend, setLocalSpend] = useState(null);
  const [localProjectSpend, setLocalProjectSpend] = useState(null);
  const [projectStats, setProjectStats] = useState(null);
  const [selectedMachine, setSelectedMachine] = useState(null);
  const [machines, setMachines] = useState([]);
  const [duplicates, setDuplicates] = useState([]);
  const [unreadable, setUnreadable] = useState([]);
  const [dismissedPaths, setDismissedPaths] = useState([]);
  const [planUsage, setPlanUsage] = useState(null);
  const [sessionsCollapsed, setSessionsCollapsed] = useStoredCollapse('sessionsCollapsed', () => true);
  const [filterShowsSessions, setFilterShowsSessions] = useState(false);

  // Searching or filtering shows the table without changing the stored choice.
  const sessionsShown = !sessionsCollapsed || filterShowsSessions;
  const applyFilters = (query, wip) => {
    setSearchQuery(query);
    setWipFilter(wip);
    setFilterShowsSessions(query.trim() !== '' || wip);
  };
  const tableToggle = {
    tableShown: sessionsShown,
    onToggleTable: () => {
      setSessionsCollapsed(sessionsShown);
      setFilterShowsSessions(false);
    },
  };

  const localMachine = stats.localMachine ?? null;

  // One query-string builder so every fetch carries the same scope
  const scopeQS = (sep, { project = true, machine = true, range = true } = {}) => {
    // The server draws day and month boundaries in the viewer's time zone
    const parts = [`tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`];
    if (project && selectedProject && selectedProject !== '__all__') parts.push(`project=${encodeURIComponent(selectedProject)}`);
    if (machine && selectedMachine) parts.push(`machine=${encodeURIComponent(selectedMachine)}`);
    if (range) {
      const rangePart = rangeQuery(timeRange, '');
      if (rangePart) parts.push(rangePart);
    }
    return parts.length ? sep + parts.join('&') : '';
  };

  // Load projects on mount and when the machine scope changes
  useEffect(() => {
    const loads = selectionLoads();
    loads.load(
      fetch(`/api/projects${scopeQS('?', { project: false, range: false })}`)
        .then(jsonBody),
      data => {
        setProjects(data);
        setProjectsFailed(false);
        setLoading(false);
        setSelectedProject(prev => prev && data.some(p => p.key === prev) ? prev : '__all__');
        loadSessionHealth(setWipSessions, setDuplicates, setUnreadable);
      },
      err => {
        console.error('Failed to load projects:', err);
        setProjectsFailed(true);
        setLoading(false);
      });
    return loads.end;
  }, [selectedMachine]);

  // Poll active sessions
  useEffect(() => {
    const poll = setInterval(() => {
      fetch('/api/active').then(jsonBody).then(setActiveSessions).catch(() => {});
    }, 5000);
    fetch('/api/active').then(jsonBody).then(setActiveSessions).catch(() => {});

    return () => clearInterval(poll);
  }, []);

  // Clear time range on Esc (ignored inside inputs/textareas, and when no window is set)
  useEffect(() => {
    const h = (e) => {
      if (e.key !== 'Escape') return;
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      setTimeRange(r => (r.from || r.to) ? { from: null, to: null } : r);
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  // Load stats + chart data when project or time range changes
  useEffect(() => {
    if (!selectedProject) return;
    const loads = selectionLoads();
    const load = (url, onData, onFailed) => loads.load(
      fetch(url)
        .then(jsonBody),
      onData, onFailed);

    const loadStats = (url, setData, setCost) => load(url,
      data => { setData(data); setCost(data.totalCost ?? Number.NaN); },
      err => {
        console.error(err);
        setData(failedFigures);
        setCost(Number.NaN);
      });

    const loadChart = (url, setData) => load(url, setData, err => {
      console.error(err);
      setData({ error: true });
    });

    setSpend(null);
    setProjectSpend(null);
    setBeadsStats(null);
    setGlobalBeads(null);
    loadStats(`/api/stats${scopeQS('?', { project: false })}`, setStats, setSpend);

    // Fetch project-scoped, windowed stats for the project view's Rollup + header
    // (currentProject.aggregate is computed once at scan time and ignores the time window)
    setProjectStats(null);
    if (selectedProject !== '__all__') loadStats(`/api/stats${scopeQS('?')}`, setProjectStats, setProjectSpend);
    loadChart(`/api/usage-stats${scopeQS('?')}`, setUsage);
    loadChart(`/api/monthly-stats${scopeQS('?')}`, setMonthlyStats);
    load(`/api/machines${scopeQS('?', { machine: false })}`, setMachines, () => setMachines([]));
    load(`/api/beads${scopeQS('?', { machine: false })}`, setBeadsStats, () => setBeadsStats({ error: true }));
    load(`/api/beads${scopeQS('?', { project: false, machine: false })}`, setGlobalBeads, () => setGlobalBeads({ error: true }));
    load('/api/plan-usage', setPlanUsage, () => setPlanUsage(null));

    return loads.end;
  }, [selectedProject, selectedMachine, timeRange.from, timeRange.to]);

  // Local-machine spend: separate effect so its dependency on localMachine
  // (known once the main effect's /api/stats fetch resolves) doesn't re-run
  // the fetches above.
  useEffect(() => {
    const loads = selectionLoads();
    const load = (url, setCost) => loads.load(
      fetch(url)
        .then(jsonBody),
      data => setCost(data.totalCost ?? Number.NaN),
      err => {
        console.error(err);
        setCost(Number.NaN);
      });

    setLocalSpend(null);
    setLocalProjectSpend(null);
    if (localMachine) {
      load(`/api/stats?machine=${encodeURIComponent(localMachine)}${scopeQS('&', { project: false, machine: false })}`, setLocalSpend);
      load(`/api/stats?machine=${encodeURIComponent(localMachine)}${scopeQS('&', { machine: false })}`, setLocalProjectSpend);
    }
    return loads.end;
  }, [localMachine, selectedProject, timeRange.from, timeRange.to]);

  // Search once typing pauses; clearing the box takes effect at once
  useEffect(() => {
    const text = searchQuery.trim();
    if (!text) {
      setSearchText('');
      return;
    }
    const timeout = setTimeout(() => setSearchText(text), 300);
    return () => clearTimeout(timeout);
  }, [searchQuery]);

  // The rows the session table asks for. A search covers every project.
  const sessionsQuery = [
    scopeQS('', { project: !searchText }),
    searchText && `q=${encodeURIComponent(searchText)}`,
    wipFilter && 'status=wip',
    `sort=${sortField}`,
    `dir=${sortDir}`,
  ].filter(Boolean).join('&');

  const handleSort = useCallback((field, dir) => {
    setSortField(field);
    setSortDir(dir);
  }, []);

  const handleStatusChange = useCallback(({ sessionId, projectKey = null, machine = null }, status) => {
    setWipSessions(prev => {
      const next = { ...prev };
      if (status === 'wip') {
        next[sessionId] = { status, updatedAt: new Date().toISOString(), projectKey, machine };
      } else {
        delete next[sessionId];
      }
      return next;
    });
  }, []);

  const wipCounts = wipCountsByProject(wipSessions, selectedMachine);
  const totalWipCount = Object.keys(wipSessions).length;

  const currentProject = projects.find(p => p.key === selectedProject);

  if (loading) {
    return (
      <div className="loading">
        <span className="loading-pulse">SCANNING PROJECTS...</span>
      </div>
    );
  }

  const localPaths = Object.fromEntries(projects.map(p => [p.key, p.localPath]));

  const anyBeads = projects.some(p => p.hasBeads);
  const topBead = beadView({ expected: anyBeads, beads: globalBeads, spend, localSpend, machines });

  const tableProps = {
    sortField, sortDir, onSort: handleSort,
    localMachine, showMachine: machines.length > 0,
    // Search results span projects, so the folder comes from the row, not the selected project
    localPathFor: (s) => localPaths[s.projectKey],
  };

  let content;
  if (selectedProject === '__all__') {
    content = (
      <>
        <ContentHeader title="All Projects" figures={stats} {...tableToggle} />
        {sessionsShown && <SessionsPane query={sessionsQuery} onStatusChange={handleStatusChange}
          tableProps={{ ...tableProps, showProject: true, onSelectProject: setSelectedProject }} />}
        <Rollup aggregate={stats} machines={machines}
          bead={beadView({ expected: anyBeads, beads: beadsStats, spend, localSpend, machines })} />
      </>
    );
  } else if (currentProject) {
    // projectStats is the windowed /api/stats?project=... aggregate; fall back to
    // the static (un-windowed) currentProject.aggregate only while it's loading,
    // to avoid a blank flash. After a failed load of the projects it may be another machine's.
    const figures = projectStats || (projectsFailed ? failedFigures(null) : currentProject.aggregate);
    content = (
      <>
        <ContentHeader title={currentProject.name} figures={figures} {...tableToggle} />
        {sessionsShown && <SessionsPane query={sessionsQuery} onStatusChange={handleStatusChange}
          tableProps={tableProps} />}
        <Rollup aggregate={figures} machines={machines}
          bead={beadView({ expected: currentProject.hasBeads, beads: beadsStats,
            spend: projectSpend, localSpend: localProjectSpend, machines })} />
      </>
    );
  } else {
    content = <div className="empty-state">Select a project</div>;
  }

  return (
    <>
      <TopBar stats={stats} searchQuery={searchQuery} onSearch={(q) => applyFilters(q, wipFilter)}
        wipFilter={wipFilter} onToggleWip={() => applyFilters(searchQuery, !wipFilter)} wipCount={totalWipCount}
        timeRange={timeRange} onClearRange={() => setTimeRange(r => (r.from || r.to) ? { from: null, to: null } : r)} bead={topBead}
        machines={machines} selectedMachine={selectedMachine} onSelectMachine={setSelectedMachine}
        planUsage={planUsage} />
      <MirrorWarning duplicates={duplicates} />
      <div className="main-layout">
        <Sidebar
          projects={projects}
          failed={projectsFailed}
          selectedProject={selectedProject}
          onSelect={setSelectedProject}
          activeSessions={activeSessions}
          wipCounts={wipCounts}
        />
        <div className="content">
          <ChartsPanel usage={usage} monthlyStats={monthlyStats} fill={!sessionsShown}
            onSelectRange={(from, to) => setTimeRange({ from, to })} />
          {content}
        </div>
      </div>
      <BottomBar activeSessions={activeSessions} />
      <AccessSnackbar notice={accessNotice(unreadable, dismissedPaths)}
        onDismiss={() => setDismissedPaths(unreadable)} />
    </>
  );
}

// Mount
const root = createRoot(document.getElementById('root'));
root.render(<App />);
