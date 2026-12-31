/**
 * Short labels for a list of sites, for a menu with no room for their names: the first letter, and
 * a second one only where sites would look the same ("Ab" and "Ap" for ab.example.io and
 * app.example.com). Sites that start alike take it from the rest of the address ("Sa" and "Sb" for
 * shop.a.com and shop.b.com). No two labels are ever the same.
 */
export function initials(names) {
  const parts = names.map((n) => {
    const labels = n.toLowerCase().replace(/^www\./, '').split('.').map((l) => l.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean);
    return labels.length ? labels : ['?'];
  });
  const out = [];
  const used = new Set();
  const take = (i, s) => {
    used.add(s);
    out[i] = s[0].toUpperCase() + s.slice(1);
  };
  let left = parts.map((_, i) => i);
  for (const short of [([a]) => a[0], ([a]) => a.slice(0, 2), ([a, b = '']) => a[0] + b.slice(0, 1)]) {
    const all = left.map((i) => short(parts[i]));
    left = left.filter((i, at) => {
      const alone = all.indexOf(all[at]) === all.lastIndexOf(all[at]) && !used.has(all[at]);
      if (alone) take(i, all[at]);
      return !alone;
    });
  }
  for (const i of left) {
    let n = 1;
    while (used.has(parts[i][0][0] + n)) n++;
    take(i, parts[i][0][0] + n);
  }
  return out;
}
