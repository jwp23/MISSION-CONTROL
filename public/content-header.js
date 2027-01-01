import { clickableProps } from "./clickable-props.mjs";
import { formatCost, formatCount, formatDuration } from "./format.mjs";
import { figureText } from "./selection-figures.mjs";

// Summarizes the current view and folds the sessions table beneath it.
export function ContentHeader({ title, figures, tableShown, onToggleTable }) {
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
