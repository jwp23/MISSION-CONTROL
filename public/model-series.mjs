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

// Display name for a raw model id; anything shortModel can't classify
// (returns the raw id unchanged) is grouped into "Other" instead of dropped.
export const displayModel = (m) => {
  const name = shortModel(m);
  return name === m ? 'Other' : name;
};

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
