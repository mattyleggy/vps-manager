'use strict';
// Release and support status of what a repository is built on: PHP, Node.js and the main web
// frameworks. Everything is fetched when a scan runs and nothing is kept between scans:
//   - newest versions from each project's own release list (nodejs.org, php.net, npm, Packagist)
//   - release lines and end-of-support dates from https://endoflife.date
// Only the names of public products appear in the requests.

const ENDING_SOON_DAYS = 90;

// depth: how many version numbers name a release line (Node 22 = 1, PHP 8.3 = 2).
// lts: suggest long-term-support lines only.
const PRODUCTS = {
  php: { label: 'PHP', eol: 'php', depth: 2, versions: phpVersions },
  node: { label: 'Node.js', eol: 'nodejs', depth: 1, lts: true, versions: nodeVersions },
  next: { label: 'Next.js', eol: 'nextjs', depth: 1, npm: 'next' },
  nuxt: { label: 'Nuxt', eol: 'nuxt', depth: 1, npm: 'nuxt' },
  react: { label: 'React', eol: 'react', depth: 1, npm: 'react' },
  vue: { label: 'Vue', eol: 'vue', depth: 2, npm: 'vue' },
  laravel: { label: 'Laravel', eol: 'laravel', depth: 1, composer: 'laravel/framework' },
  symfony: { label: 'Symfony', eol: 'symfony', depth: 2, composer: 'symfony/framework-bundle' },
};
const ORDER = Object.keys(PRODUCTS);
const RUNTIMES = ['php', 'node'];
/** Lockfile ecosystem + package name -> product. */
const FRAMEWORKS = new Map(
  Object.entries(PRODUCTS).flatMap(([id, p]) => (p.npm ? [[`npm\0${p.npm}`, id]] : p.composer ? [[`Packagist\0${p.composer}`, id]] : []))
);

const nums = (v) => String(v).replace(/^v/, '').split('.').map(Number);
const isFull = (v) => /^\d+\.\d+\.\d+$/.test(v || '');
/** Numeric comparison of dotted versions. */
function cmp(a, b) {
  const [x, y] = [nums(a), nums(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}
const inLine = (version, line) => version === line || version.startsWith(`${line}.`);
const lineOf = (lines, version) => (version && lines.filter((l) => inLine(version, l.name)).sort((a, b) => b.name.length - a.name.length)[0]) || null;

// ---- each project's own list of released versions: get(url, headers) -> [version]
async function phpVersions(get) {
  const d = await get('https://www.php.net/releases/active.php');
  return Object.values(d).flatMap((major) => Object.values(major).map((r) => r.version));
}
async function nodeVersions(get) {
  return (await get('https://nodejs.org/dist/index.json')).map((r) => r.version.replace(/^v/, ''));
}
async function npmVersions(get, name) {
  const d = await get(`https://registry.npmjs.org/${name}`, { accept: 'application/vnd.npm.install-v1+json' });
  // Versions above the "latest" tag are published but not released to everyone yet.
  return Object.keys(d.versions).filter((v) => !d.versions[v].deprecated && isFull(v) && cmp(v, d['dist-tags'].latest) <= 0);
}
async function composerVersions(get, name) {
  const d = await get(`https://repo.packagist.org/p2/${name}.json`);
  return d.packages[name].map((r) => r.version.replace(/^v/, ''));
}

/** Pure: endoflife.date's release lines, with the newest version of each taken from the project's own list. */
function mergeLines(eolReleases, versions, depth) {
  const lines = eolReleases.map((r) => ({
    name: r.name,
    lts: !!r.isLts,
    activeUntil: r.eoasFrom || null,
    activeEnded: !!r.isEoas,
    supportedUntil: r.eolFrom || null,
    ended: !!r.isEol,
    latest: (r.latest && r.latest.name) || null,
    php: (r.custom && r.custom.supportedPhpVersions) || null,
  }));
  for (const v of versions.filter(isFull)) {
    let line = lineOf(lines, v);
    if (!line) {
      line = { name: nums(v).slice(0, depth).join('.'), lts: false, activeUntil: null, activeEnded: false, supportedUntil: null, ended: false, latest: null, php: null, undated: true };
      lines.push(line);
    }
    if (!line.latest || cmp(v, line.latest) > 0) line.latest = v;
  }
  return lines.sort((a, b) => cmp(b.name, a.name));
}

const past = (date, now) => !!date && Date.parse(date) <= now;

/**
 * Pure: where one version of a product stands.
 * status: 'eol' | 'ending' (support ends within 90 days) | 'security' (security fixes only) | 'supported' | 'unknown'
 */
function assess(product, version, lines, now = Date.now()) {
  const none = { line: null, status: 'unknown', supportedUntil: null, latestInLine: null, behind: false, upgradeTo: null, upgradePhp: null };
  if (!lines || !lines.length) return none;
  const ended = (l) => l.ended || past(l.supportedUntil, now);
  const supported = lines.filter((l) => !ended(l) && l.latest);
  const lts = PRODUCTS[product].lts ? supported.filter((l) => l.lts) : [];
  const target = (lts.length ? lts : supported)[0] || null;
  const line = lineOf(lines, version);
  if (!line) return none;
  const status = ended(line)
    ? 'eol'
    : line.supportedUntil && Date.parse(line.supportedUntil) - now < ENDING_SOON_DAYS * 86400e3
      ? 'ending'
      : line.activeEnded || past(line.activeUntil, now)
        ? 'security'
        : line.undated
          ? 'unknown'
          : 'supported';
  const newer = target && cmp(target.name, line.name) > 0;
  return {
    line: line.name,
    status,
    supportedUntil: line.supportedUntil,
    latestInLine: line.latest,
    behind: isFull(version) && !!line.latest && cmp(line.latest, version) > 0,
    upgradeTo: newer ? target.latest : null,
    upgradePhp: newer ? target.php : null,
  };
}

/** The runtime versions of a scanned repo worth checking for CVEs: what runs, else what its files pin exactly. */
function runtimeChecks(repo) {
  const exact = (repo.runtimes || []).filter((r) => isFull(r.version) && !r.distro);
  const running = new Set((repo.runtimes || []).filter((r) => r.kind === 'running').map((r) => r.product));
  return exact.filter((r) => r.kind === 'running' || !running.has(r.product));
}

/** The version a range cannot leave the release line of ("^14.1.0" stays on Next.js 14; "^8.2" can be any PHP 8), or null. */
function withinLine(product, constraint) {
  const m = /^([\^~])v?(\d+(?:\.\d+){0,2})$/.exec(constraint || '');
  if (!m) return null;
  const parts = m[2].split('.');
  const depth = PRODUCTS[product].depth;
  // Composer reads "~10.1" as "any 10.x", npm as "any 10.1.x": either way the major stays.
  if (parts[0] === '0' || (depth > 1 && (m[1] === '^' || parts.length < 3))) return null;
  return parts.slice(0, depth).join('.');
}

/**
 * What to look up beyond the lockfiles, as [{ ecosystem, name, version, source }]: PHP and Node.js,
 * and frameworks a manifest pins to one exact version when there is no lockfile.
 */
function stackChecks(repo) {
  const out = runtimeChecks(repo).map((r) => ({ ecosystem: 'Bitnami', name: r.product, version: r.version, source: r.source }));
  const locked = new Set((repo.lockfiles || []).flatMap((l) => l.packages.map(([name]) => `${l.ecosystem}\0${name}`)));
  for (const key of FRAMEWORKS.keys()) {
    const [ecosystem, name] = key.split('\0');
    const d = (repo.frameworks || {})[name];
    const version = d && d.constraint.replace(/^v/, '');
    if (d && !locked.has(key) && isFull(version)) out.push({ ecosystem, name, version, source: d.file });
  }
  return out;
}

/**
 * What a scanned repo is built on: [{ product, version, constraint, within, kind, sources, distro,
 * cveChecked, ecosystem, package }], before any lookup. within: the release line a range is held to.
 */
function stackOf(repo) {
  const checked = new Set(runtimeChecks(repo));
  const items = (repo.runtimes || []).map((r) => ({ ...r, cveChecked: checked.has(r), ecosystem: 'Bitnami', package: r.product }));
  const direct = repo.frameworks || {};
  const locked = new Set();
  for (const l of repo.lockfiles || []) {
    for (const [name, version] of l.packages) {
      const product = FRAMEWORKS.get(`${l.ecosystem}\0${name}`);
      if (!product || !direct[name]) continue; // only what the repo itself asks for, not what a dependency pulls in
      locked.add(name);
      items.push({ product, version, constraint: null, kind: 'locked', source: l.file, distro: false, cveChecked: true, ecosystem: l.ecosystem, package: name });
    }
  }
  for (const [key, product] of FRAMEWORKS) {
    const [ecosystem, name] = key.split('\0');
    if (!direct[name] || locked.has(name)) continue;
    const { constraint, file } = direct[name];
    const exact = constraint.replace(/^v/, '');
    const pinned = isFull(exact);
    items.push({ product, version: pinned ? exact : null, constraint: pinned ? null : constraint, kind: pinned ? 'pinned' : 'requires', source: file, distro: false, cveChecked: pinned, ecosystem, package: name });
  }
  const merged = new Map();
  for (const { source, ...i } of items) {
    const k = [i.product, i.version, i.constraint, i.kind, i.distro].join('\0');
    if (!merged.has(k)) merged.set(k, { ...i, within: withinLine(i.product, i.constraint), sources: [] });
    const m = merged.get(k);
    m.cveChecked = m.cveChecked || i.cveChecked;
    if (!m.sources.includes(source)) m.sources.push(source);
  }
  const kinds = ['running', 'locked', 'pinned', 'requires'];
  return [...merged.values()].sort((a, b) => ORDER.indexOf(a.product) - ORDER.indexOf(b.product) || kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
}

module.exports = ({ fetchImpl = (...a) => fetch(...a) } = {}) => {
  async function get(url, headers = {}) {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
    return res.json();
  }

  async function one(id) {
    const p = PRODUCTS[id];
    const own = p.npm ? npmVersions(get, p.npm) : p.composer ? composerVersions(get, p.composer) : p.versions(get);
    const [eol, versions] = await Promise.allSettled([get(`https://endoflife.date/api/v1/products/${p.eol}`).then((d) => d.result.releases), own]);
    const errors = [];
    if (eol.status === 'rejected') errors.push(`${p.label} support dates: ${eol.reason.message}`);
    if (versions.status === 'rejected') errors.push(`${p.label} release list: ${versions.reason.message}`);
    // Without endoflife.date there are no dates, so no verdict on support is given.
    return { lines: mergeLines(eol.value || [], versions.value || [], p.depth), errors };
  }

  /** products: ids from PRODUCTS. Resolves { lines: { id: [...] }, errors: [text] }; never rejects. */
  async function lookup(products) {
    const ids = [...new Set(products)];
    const got = await Promise.all(ids.map(one));
    return { lines: Object.fromEntries(ids.map((id, i) => [id, got[i].lines])), errors: got.flatMap((g) => g.errors) };
  }
  return { lookup };
};

Object.assign(module.exports, { PRODUCTS, RUNTIMES, FRAMEWORKS, cmp, mergeLines, assess, stackOf, stackChecks });
