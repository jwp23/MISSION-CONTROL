// Sizing rules shared by the dashboard charts.

// Label every nth of `count` evenly spaced items, so that labels at most
// `labelWidth` wide do not overlap across `plotWidth`.
export function labelIntervalFor(count, plotWidth, labelWidth) {
  return Math.max(1, Math.ceil(count * labelWidth / plotWidth));
}
