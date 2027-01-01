import { formatCost } from "./format.mjs";

// One bead number: a loading mark until it is known, a dash when it cannot be.
function BeadNumber({ value, loading, title }) {
  if (loading) return <output className="loading-pulse bead-number bead-loading" aria-label="Loading bead counts">···</output>;
  if (value === null) return <span className="bead-number" title={title}>—</span>;
  return <span className="bead-number">{value}</span>;
}

export function BeadCount({ view, value }) {
  return <BeadNumber value={value} loading={view.state === 'loading'} title={view.title} />;
}

export function BeadCost({ view }) {
  return <BeadNumber value={view.cost === null ? null : formatCost(view.cost)}
    loading={view.state === 'loading' || view.costLoading} title={view.title} />;
}
