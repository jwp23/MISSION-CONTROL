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

// Stack order of the known families; anything else is the "Other" series.
const MODEL_FAMILY_ORDER = new Set(['fable', 'mythos', 'opus', 'sonnet', 'haiku']);

// One hue per family; versions within a family differ by shade.
const MODEL_FAMILY_HUES = { fable: 267, mythos: 300, opus: 17, sonnet: 210, haiku: 148 };

const MODEL_OTHER_COLOR = '#7a8a9e';

function modelFamily(displayName) {
  const first = displayName.split(' ')[0].toLowerCase();
  return MODEL_FAMILY_ORDER.has(first) ? first : null;
}

function modelVersion(displayName) {
  const m = displayName.match(/[\d.]+/);
  return m ? Number.parseFloat(m[0]) : 0;
}

// Deterministic stack order: family order (Fable, Mythos, Opus, Sonnet, Haiku),
// newest version first within a family, unclassified names ("Other") last.
export function buildModelOrder(names) {
  const byFamily = {};
  const other = [];
  for (const n of names) {
    const fam = modelFamily(n);
    if (!fam) {
      other.push(n);
      continue;
    }
    if (!byFamily[fam]) byFamily[fam] = [];
    byFamily[fam].push(n);
  }
  const order = [];
  for (const fam of MODEL_FAMILY_ORDER) {
    if (byFamily[fam]) order.push(...byFamily[fam].slice().sort((a, b) => modelVersion(b) - modelVersion(a)));
  }
  order.push(...other.toSorted((a, b) => a.localeCompare(b)));
  return order;
}

// Shade for position i of n, newest (lightest) first. Spreading the shades over
// the models shown keeps them distinct however many versions a family has.
function familyShade(hue, i, n) {
  const t = n === 1 ? 0.5 : i / (n - 1);
  return `hsl(${hue}, ${Math.round(100 - 40 * t)}%, ${Math.round(n === 1 ? 60 : 76 - 46 * t)}%)`;
}

export function buildModelColors(names) {
  const colors = {};
  const byFamily = {};
  for (const n of buildModelOrder(names)) {
    const fam = modelFamily(n);
    if (!fam) { colors[n] = MODEL_OTHER_COLOR; continue; }
    if (!byFamily[fam]) byFamily[fam] = [];
    byFamily[fam].push(n);
  }
  for (const [fam, list] of Object.entries(byFamily)) {
    list.forEach((n, i) => { colors[n] = familyShade(MODEL_FAMILY_HUES[fam], i, list.length); });
  }
  return colors;
}

// Splits a window of daily usage into the bands to draw and the full list of
// models. The `limit` models with the most tokens get their own band; everything
// else, including unclassified ids, shares "Other" but is still listed.
export function splitModels(days, limit = 6) {
  const totals = Object.create(null); // ids come from logs: no inherited keys
  for (const d of days) {
    for (const [id, tokens] of Object.entries(d.models || {})) {
      const name = shortModel(id);
      totals[name] = (totals[name] || 0) + tokens;
    }
  }
  const ranked = Object.entries(totals)
    .filter(([, tokens]) => tokens > 0)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  const grandTotal = ranked.reduce((sum, [, tokens]) => sum + tokens, 0);

  const drawn = new Set(ranked.map(([name]) => name)
    .filter(name => modelFamily(name))
    .slice(0, limit));
  const otherCount = ranked.length - drawn.size;
  const order = buildModelOrder(otherCount ? [...drawn, 'Other'] : [...drawn]);
  const colors = buildModelColors(order);

  return {
    order,
    colors,
    otherCount,
    models: ranked.map(([name, tokens]) => ({
      name,
      tokens,
      share: tokens / grandTotal * 100,
      color: drawn.has(name) ? colors[name] : MODEL_OTHER_COLOR,
    })),
    days: days.map(d => {
      const bands = {};
      let total = 0;
      for (const [id, tokens] of Object.entries(d.models || {})) {
        const name = shortModel(id);
        const band = drawn.has(name) ? name : 'Other';
        bands[band] = (bands[band] || 0) + tokens;
        total += tokens;
      }
      return { date: d.date, tokens: bands, total };
    }),
  };
}
