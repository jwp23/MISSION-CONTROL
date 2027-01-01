// Text for the figures and dates the dashboard shows.

export function formatTokens(n) {
  if (!n) return '0';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
  return n.toString();
}

export function formatCost(n) {
  if (!n) return '$0.00';
  if (n >= 100) return '$' + n.toFixed(0);
  return '$' + n.toFixed(2);
}

export function formatCount(n) {
  return n || 0;
}

// Calendar units in minutes. A month is a twelfth of a 365.25-day year, so twelve always make a year.
const DURATION_UNITS = [
  ['y', 525_960],
  ['mo', 43_830],
  ['d', 1_440],
  ['h', 60],
  ['m', 1]
];

// Zeros show only between units: '1d 0h 5m', but '2h'.
export function formatDuration(ms) {
  let minutes = Math.round((ms || 0) / 60_000);
  if (minutes === 0) return '0m';
  const parts = [];
  for (const [unit, size] of DURATION_UNITS) {
    const count = Math.floor(minutes / size);
    if (count > 0 || parts.length > 0) parts.push(count + unit);
    minutes %= size;
    if (minutes === 0) break;
  }
  return parts.join(' ');
}

export function formatDate(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  const month = (d.getMonth() + 1).toString().padStart(2, '0');
  const day = d.getDate().toString().padStart(2, '0');
  const hours = d.getHours().toString().padStart(2, '0');
  const mins = d.getMinutes().toString().padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day} ${hours}:${mins}`;
}

export function formatPercent(value) {
  return value == null ? '–' : `${Math.round(value)}%`;
}

export function formatShare(share) {
  return share < 1 ? '<1%' : `${share.toFixed(0)}%`;
}
