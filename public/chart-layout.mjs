// Sizing rules shared by the dashboard charts.

// Label every nth of `count` evenly spaced items, so that labels at most
// `labelWidth` wide do not overlap across `plotWidth`.
export function labelIntervalFor(count, plotWidth, labelWidth) {
  return Math.max(1, Math.ceil(count * labelWidth / plotWidth));
}

// Corners along the x-axis of an area drawn through `count` evenly spaced points:
// the point each one takes its value from and where it sits. A single point has no
// width to fill, so it is held level from one side of the plot to the other.
export function areaVertices(count, plotLeft, plotWidth) {
  if (count === 1) return [{ index: 0, x: plotLeft }, { index: 0, x: plotLeft + plotWidth }];
  return Array.from({ length: count }, (_, index) => ({ index, x: plotLeft + index / (count - 1) * plotWidth }));
}

// The strip of the plot nearest to each of `count` evenly spaced points. Together
// they fill the plot, so hovering anywhere on it reaches a point.
export function hoverBands(count, plotLeft, plotWidth) {
  if (count === 1) return [{ x: plotLeft, width: plotWidth }];
  const edge = (i) => plotLeft + Math.max(0, Math.min(1, (i - 0.5) / (count - 1))) * plotWidth;
  return Array.from({ length: count }, (_, i) => ({ x: edge(i), width: edge(i + 1) - edge(i) }));
}
