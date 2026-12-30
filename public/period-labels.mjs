// Names for the days, weeks and months that chart points cover.

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// `unit` is 'day', 'week' or 'month'; `start` is the point's first day, 'YYYY-MM-DD'.
export function axisLabel(unit, { start }) {
  const [y, m, d] = start.split('-');
  if (unit === 'month') return `${MONTHS[Number.parseInt(m) - 1]} '${y.slice(2)}`;
  const day = `${Number.parseInt(m)}/${Number.parseInt(d)}`;
  return unit === 'week' ? `Week of ${day}` : day;
}

export function tooltipLabel(unit, point) {
  return axisLabel(unit, point) + (point.partial ? ' (partial)' : '');
}
