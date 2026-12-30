// Sizing rules shared by the dashboard charts.

// Label every nth of `count` evenly spaced items, so that labels at most
// `labelWidth` wide do not overlap across `plotWidth`.
export function labelIntervalFor(count, plotWidth, labelWidth) {
  return Math.max(1, Math.ceil(count * labelWidth / plotWidth));
}

// The strip of the plot nearest to each of `count` evenly spaced points. Together
// they fill the plot, so hovering anywhere on it reaches a point.
export function hoverBands(count, plotLeft, plotWidth) {
  if (count === 1) return [{ x: plotLeft, width: plotWidth }];
  const edge = (i) => plotLeft + Math.max(0, Math.min(1, (i - 0.5) / (count - 1))) * plotWidth;
  return Array.from({ length: count }, (_, i) => ({ x: edge(i), width: edge(i + 1) - edge(i) }));
}

// Corners along the x-axis of an area that breaks where `active` is false: a list per
// unbroken run of the point each corner takes its value from and where it sits. A run
// is held level out to the edges of its first and last strips, so that the break is as
// wide as the points it leaves out.
export function areaRuns(active, plotLeft, plotWidth) {
  const count = active.length;
  const bands = hoverBands(count, plotLeft, plotWidth);
  const at = (index) => ({ index, x: plotLeft + (count === 1 ? plotWidth / 2 : index / (count - 1) * plotWidth) });
  const runs = [];
  active.forEach((isActive, index) => {
    if (!isActive) return;
    if (!active[index - 1]) runs.push([{ index, x: bands[index].x }]);
    runs.at(-1).push(at(index));
    if (!active[index + 1]) runs.at(-1).push({ index, x: bands[index].x + bands[index].width });
  });
  return runs;
}
