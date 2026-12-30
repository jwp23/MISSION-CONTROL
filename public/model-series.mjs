// Model naming, stack order and colors for the dashboard.

export function shortModel(model) {
  if (!model) return '-';
  const FAMILIES = new Set(['opus', 'sonnet', 'haiku', 'fable', 'mythos']);
  const parts = model.split('-').filter(p => p !== 'claude' && !/^\d{8}$/.test(p)); // drop 'claude' and date suffixes like 20251001
  const family = parts.find(p => FAMILIES.has(p));
  const nums = parts.filter(p => /^\d+$/.test(p));
  if (!family) return model;
  const name = family[0].toUpperCase() + family.slice(1);
  return nums.length ? `${name} ${nums.join('.')}` : name;
}

// Stack order of the known families; anything else is unclassified.
const MODEL_FAMILY_ORDER = new Set(['fable', 'mythos', 'opus', 'sonnet', 'haiku']);

// One hue per family; versions within a family differ by shade.
const MODEL_FAMILY_HUES = { fable: 267, mythos: 300, opus: 17, sonnet: 210, haiku: 148 };

function modelFamily(displayName) {
  const first = displayName.split(' ')[0].toLowerCase();
  return MODEL_FAMILY_ORDER.has(first) ? first : null;
}

function modelVersion(displayName) {
  const m = displayName.match(/[\d.]+/);
  return m ? Number.parseFloat(m[0]) : 0;
}

// Deterministic stack order: family order (Fable, Mythos, Opus, Sonnet, Haiku),
// newest version first within a family, unclassified names last.
export function buildModelOrder(names) {
  const byFamily = {};
  const unclassified = [];
  for (const n of names) {
    const fam = modelFamily(n);
    if (!fam) {
      unclassified.push(n);
      continue;
    }
    if (!byFamily[fam]) byFamily[fam] = [];
    byFamily[fam].push(n);
  }
  const order = [];
  for (const fam of MODEL_FAMILY_ORDER) {
    if (byFamily[fam]) order.push(...byFamily[fam].slice().sort((a, b) => modelVersion(b) - modelVersion(a)));
  }
  order.push(...unclassified.toSorted((a, b) => a.localeCompare(b)));
  return order;
}

// Shade for position i of n, newest (lightest) first. Spreading the shades over
// the models shown keeps them distinct however many versions a family has.
function familyShade(hue, i, n) {
  const t = n === 1 ? 0.5 : i / (n - 1);
  return `hsl(${hue}, ${Math.round(100 - 40 * t)}%, ${Math.round(n === 1 ? 60 : 76 - 46 * t)}%)`;
}

// Same idea for unclassified ids, in greys that no family uses.
function greyShade(i, n) {
  return `hsl(214, 15%, ${Math.round(n === 1 ? 55 : 76 - 46 * i / (n - 1))}%)`;
}

export function buildModelColors(names) {
  const colors = {};
  const byFamily = {};
  const unclassified = [];
  for (const n of buildModelOrder(names)) {
    const fam = modelFamily(n);
    if (!fam) { unclassified.push(n); continue; }
    if (!byFamily[fam]) byFamily[fam] = [];
    byFamily[fam].push(n);
  }
  for (const [fam, list] of Object.entries(byFamily)) {
    list.forEach((n, i) => { colors[n] = familyShade(MODEL_FAMILY_HUES[fam], i, list.length); });
  }
  unclassified.forEach((n, i) => { colors[n] = greyShade(i, unclassified.length); });
  return colors;
}

// Biggest share first; ties by name so the order is stable.
const byShare = (a, b) => b.share - a.share || a.name.localeCompare(b.name);

// Splits a window of daily usage into one band per model that used tokens.
// `order` is the stack order and `models` lists every model by its average daily
// share: the mean, over the days with usage, of its percentage of that day's
// tokens. Averaging shares rather than summing tokens keeps a few heavy days from
// outranking the models in regular use. Each day lists the models used that day.
// Entries may also cover a week or a month; `models` then averages over those instead.
export function splitModels(days) {
  const usage = days.map(d => {
    const tokens = new Map();
    for (const [id, n] of Object.entries(d.models || {})) {
      if (n > 0) tokens.set(shortModel(id), (tokens.get(shortModel(id)) || 0) + n);
    }
    const total = [...tokens.values()].reduce((sum, n) => sum + n, 0);
    return { date: d.date, total, tokens };
  });

  const activeDays = usage.filter(d => d.total > 0).length;
  const totals = new Map();
  for (const d of usage) {
    for (const [name, n] of d.tokens) {
      const m = totals.get(name) || { tokens: 0, share: 0 };
      totals.set(name, { tokens: m.tokens + n, share: m.share + n / d.total * 100 / activeDays });
    }
  }

  const order = buildModelOrder([...totals.keys()]);
  const colors = buildModelColors(order);

  return {
    order,
    colors,
    models: [...totals].map(([name, m]) => ({ name, ...m, color: colors[name] })).sort(byShare),
    days: usage.map(({ date, total, tokens }) => ({
      date,
      total,
      models: [...tokens]
        .map(([name, n]) => ({ name, tokens: n, share: n / total * 100, color: colors[name] }))
        .sort(byShare),
    })),
  };
}
