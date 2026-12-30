// Names for the days, weeks and months that chart points cover.

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// `unit` is 'day', 'week' or 'month'; `start` is the point's first day, 'YYYY-MM-DD'.
export function axisLabel(unit, { start }) {
  const [y, m, d] = start.split('-');
  if (unit === 'month') return `${MONTHS[Number.parseInt(m) - 1]} '${y.slice(2)}`;
  const day = `${Number.parseInt(m)}/${Number.parseInt(d)}`;
  return unit === 'week' ? `Week of ${day}` : day;
}

// `partial` is false, or the `start` and `end` of the days a cut-short point covers.
export function tooltipLabel(unit, point) {
  const label = axisLabel(unit, point);
  if (!point.partial) return label;
  const { start, end } = point.partial;
  const day = (date) => axisLabel('day', { start: date });
  const covered = start === end ? day(start) : `${day(start)}–${day(end)}`;
  return `${label} (partial: ${covered})`;
}

// A point's tooltip line: its label and `usage`, unless no session started in it.
export function usageSummary(unit, point, usage) {
  return `${tooltipLabel(unit, point)}: ${point.sessions ? usage : 'no usage'}`;
}
