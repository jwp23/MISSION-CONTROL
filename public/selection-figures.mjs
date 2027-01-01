// The figures of the current selection of project, machine and time range:
// loading them, and what stands in for those that could not be loaded.

// The requests made for one selection. Once the selection changes, call `end`:
// what still arrives for it, data or failure, is then dropped.
export function selectionLoads() {
  let current = true;
  return {
    load(request, onData, onFailed) {
      request.then(
        (data) => { if (current) onData(data); },
        (error) => { if (current) onFailed(error); }
      );
    },
    end() { current = false; },
  };
}

// Replaces `previous` when the totals of a new selection could not be loaded.
// Which machine is the local one does not depend on the selection, so it is kept.
export function failedFigures(previous) {
  return { error: true, localMachine: previous?.localMachine ?? null };
}

// A dash for a figure that could not be loaded, so that it does not read as a zero.
export function figureText(figures, name, format) {
  return figures.error ? '—' : format(figures[name]);
}

// How long the work would have taken by hand. The server applies the configured
// multiplier to get the time saved, which is null when none is configured.
export function manualTimeText(figures, format) {
  if (figures.error || figures.timeSavedMs === null) return '—';
  return format((figures.totalDurationMs ?? 0) + (figures.timeSavedMs ?? 0));
}
