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

export function formatDuration(ms) {
  if (!ms) return '0m';
  const totalMin = Math.round(ms / 60000);
  if (totalMin < 60) return totalMin + 'm';
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (mins === 0) return hours + 'h';
  return hours + 'h ' + mins + 'm';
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
