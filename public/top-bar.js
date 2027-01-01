import { formatCost, formatCount, formatDuration, formatPercent } from "./format.mjs";
import { figureText, machineChoices } from "./selection-figures.mjs";
import { BeadCost } from "./bead-numbers.js";

export function TopBar({ stats, searchQuery, onSearch, wipFilter, onToggleWip, wipCount, timeRange, onClearRange, bead, machines, selectedMachine, onSelectMachine, planUsage }) {
  const machineNames = machineChoices(machines, selectedMachine);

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
        {machineNames.length > 0 && (
          <select className="machine-select" value={selectedMachine || ''} onChange={(e) => onSelectMachine(e.target.value || null)} title="Scope the dashboard to one machine">
            <option value="">All machines</option>
            {machineNames.map(name => <option key={name} value={name}>{name}</option>)}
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
