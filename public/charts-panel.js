import { useState } from "react";
import { clickableProps } from "./clickable-props.mjs";
import { UsageChart } from "./usage-chart.js";
import { ModelChart } from "./model-chart.js";
import { MonthlySpendChart } from "./monthly-spend-chart.js";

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
export function ChartsPanel({ usage, monthlyStats, onSelectRange, fill }) {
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
              : <UsageChart data={usage.points} unit={usage.unit} title="USAGE OVER TIME" onSelectRange={onSelectRange} />}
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
