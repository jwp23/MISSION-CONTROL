// What the dashboard shows for bead counts and $/Bead. A number is given only
// when it is known for the current selection; everything else is null.

const SCOPE_TITLE = '$/Bead = spend ÷ beads closed for the current scope and window';
const MACHINE_TITLE = 'Spend on this machine ÷ beads closed in the local checkout';

const NO_COST = { cost: null, costLoading: false };

// $/Bead is spend ÷ beads closed. With a machine dimension, spend is this
// machine's only, because bead counts come from the local checkout. Spend is
// null until it arrives, and NaN if it could not be loaded.
function costPerBead(beads, spend, localSpend, machines) {
  if (beads.closed <= 0) return NO_COST;
  const attributable = beads.machine
    ? machines.some(m => m.machine === beads.machine)
    : machines.length === 0;
  if (!attributable) return NO_COST;
  const amount = beads.machine ? localSpend : spend;
  if (amount === null || amount === undefined) return { cost: null, costLoading: true };
  return Number.isFinite(amount) ? { cost: amount / beads.closed, costLoading: false } : NO_COST;
}

// `expected` says whether any project in view has beads; `beads` is the
// /api/beads response, null while loading and { error } if the request failed.
// Returns null where there is no bead block to show.
export function beadView({ expected, beads, spend, localSpend, machines }) {
  if (!expected) return null;
  // Before the counts arrive, the machine list says which label is coming
  const perMachine = beads && !beads.error ? Boolean(beads.machine) : machines.length > 0;
  const view = {
    state: 'loading', closed: null, created: null, ...NO_COST,
    label: perMachine ? '$/Bead (this machine)' : '$/Bead',
    title: perMachine ? MACHINE_TITLE : SCOPE_TITLE,
  };
  if (!beads) return view;
  if (beads.error) return { ...view, state: 'unknown', title: 'Bead counts could not be loaded' };
  if (beads.failed.length > 0) {
    // Two projects can share a folder name
    const names = [...new Set(beads.failed)].join(', ');
    return { ...view, state: 'unknown', title: `Bead counts failed for ${names}` };
  }
  if (!beads.hasBeads) return null;
  return {
    ...view, state: 'ready', closed: beads.closed, created: beads.created,
    ...costPerBead(beads, spend, localSpend, machines),
  };
}
