import { clickableProps } from "./clickable-props.mjs";
import { formatCost, formatCount, formatDuration, formatTokens } from "./format.mjs";
import { shortModel } from "./model-series.mjs";
import { figureText, manualTimeText } from "./selection-figures.mjs";
import { useStoredCollapse } from "./use-stored-collapse.js";
import { BeadCount, BeadCost } from "./bead-numbers.js";

export function Rollup({ aggregate, bead, machines }) {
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
          <div><span className="rollup-label">Claude Time</span> <span className="rollup-value time rollup-duration">{figureText(aggregate, 'totalDurationMs', formatDuration)}</span></div>
          <div><span className="rollup-label">Est. Manual</span> <span className="rollup-value cost rollup-duration">{manualTimeText(aggregate, formatDuration)}</span></div>
          <div><span className="rollup-label">Time Saved</span> <span className="rollup-value green rollup-duration">{figureText(aggregate, 'timeSavedMs', formatDuration)}</span></div>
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
