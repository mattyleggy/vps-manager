'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const createReleases = require('../src/main/releases');
const { mergeLines, assess, stackOf, stackChecks, cmp } = createReleases;
const { withFindings, REPOS_SCRIPT } = require('../src/main/remote/security');
const { severityOf } = require('../src/main/osv');

const PY = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)']).status === 0);
const NOW = Date.parse('2026-12-29');
const rel = (name, eolFrom, latest, extra = {}) => ({ name, eolFrom, isEol: false, isLts: false, latest: { name: latest }, ...extra });
const NODE = mergeLines([rel('27', '2027-06-01', '27.1.0'), rel('26', '2029-04-30', '26.15.0', { isLts: true }), rel('24', '2028-04-30', '24.24.0', { isLts: true, isEoas: true }), rel('20', '2026-04-30', '20.20.0', { isLts: true })], ['26.15.1', '26.2.0'], 1);
const PHP = mergeLines([rel('8.6', '2030-12-31', '8.6.1'), rel('8.2', '2026-12-31', '8.2.36')], ['8.2.37', '8.7.0'], 2);

test('versions compare as numbers', () => {
  assert.ok(cmp('8.10.0', '8.9.9') > 0 && cmp('v16.2', '16.2.0') === 0);
});

test('newest patches come from the project itself, and a line endoflife.date lacks is added', () => {
  assert.strictEqual(NODE.find((l) => l.name === '26').latest, '26.15.1');
  assert.deepStrictEqual(PHP.map((l) => [l.name, l.latest]), [['8.7', '8.7.0'], ['8.6', '8.6.1'], ['8.2', '8.2.37']]);
});

test('support status, patches and the upgrade target', () => {
  const eol = assess('node', '20.1.0', NODE, NOW);
  assert.deepStrictEqual([eol.status, eol.behind, eol.latestInLine, eol.upgradeTo], ['eol', true, '20.20.0', '26.15.1'], 'past its date even if not flagged; LTS suggested, not 27');
  assert.strictEqual(assess('node', '24', NODE, NOW).status, 'security');
  assert.strictEqual(assess('node', '24', NODE, NOW).behind, false, 'a bare line is not called out of date');
  assert.deepStrictEqual([assess('node', '26.15.1', NODE, NOW).status, assess('node', '26.15.1', NODE, NOW).upgradeTo], ['supported', null]);
  assert.strictEqual(assess('php', '8.2.37', PHP, NOW).status, 'ending');
  assert.strictEqual(assess('php', '8', PHP, NOW).status, 'unknown');
  assert.strictEqual(assess('php', '8.2.1', [], NOW).status, 'unknown', 'no data, no verdict');
});

test('CVEs are looked up for what runs, never for distribution packages or bare lines', () => {
  const rt = (o) => ({ product: 'node', version: null, constraint: null, distro: false, source: 'x', ...o });
  const names = (r) => stackChecks(r).map((c) => `${c.name}@${c.version}`);
  assert.deepStrictEqual(names({ runtimes: [rt({ kind: 'running', version: '22.1.0' }), rt({ kind: 'pinned', version: '20.0.0' })] }), ['node@22.1.0']);
  assert.deepStrictEqual(names({ runtimes: [rt({ kind: 'pinned', version: '20.0.0' }), rt({ kind: 'pinned', version: '20' })] }), ['node@20.0.0']);
  assert.deepStrictEqual(names({ runtimes: [rt({ product: 'php', kind: 'running', version: '8.3.6', distro: true }), rt({ product: 'php', kind: 'pinned', version: '8.3.1' })] }), []);
  assert.deepStrictEqual(names({ frameworks: { next: { constraint: '14.2.5', file: 'package.json' }, react: { constraint: '^18', file: 'package.json' } } }), ['next@14.2.5']);
});

test('only frameworks the repo asks for are listed, and a range keeps its release line', () => {
  const locks = [{ file: 'package-lock.json', ecosystem: 'npm', packages: [['next', '14.1.0'], ['react', '18.2.0']] }];
  assert.deepStrictEqual(stackOf({ lockfiles: locks, frameworks: { next: { constraint: '^14', file: 'package.json' } } }).map((i) => [i.product, i.version]), [['next', '14.1.0']]);
  const within = (name, constraint) => stackOf({ frameworks: { [name]: { constraint, file: 'f' } } })[0].within;
  assert.deepStrictEqual([within('next', '^14.1.0'), within('next', '>=14'), within('vue', '^3.4.0'), within('vue', '~3.4.1')], ['14', null, null, '3.4']);
});

test('runtime CVEs and support status are joined to the repo', () => {
  const scan = { repos: [{ path: '/a', lockfiles: [], frameworks: {}, runtimes: [{ product: 'php', version: '8.2.10', constraint: null, kind: 'running', source: 'container web', distro: false }] }] };
  const hits = new Map([['Bitnami\0php\x008.2.10', [{ id: 'BIT-1', aliases: ['CVE-1'], severity: 'high', package: 'php', version: '8.2.10', ecosystem: 'Bitnami', fixed: [] }]]]);
  const [r] = withFindings(scan, hits, { php: PHP }).repos;
  assert.deepStrictEqual([r.counts.high, r.findings[0].files, r.stack[0].cves, r.stack[0].latestInLine], [1, ['container web'], 1, '8.2.37']);
  assert.strictEqual(r.runtimes, undefined);
});

test('an unreachable source is reported and the rest still answers', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('endoflife')) throw new Error('offline');
    return { ok: true, json: async () => ({ 8: { 8.6: { version: '8.6.1' } } }) };
  };
  const r = await createReleases({ fetchImpl }).lookup(['php', 'php']);
  assert.deepStrictEqual(r.errors, ['PHP support dates: offline']);
  assert.strictEqual(r.lines.php[0].latest, '8.6.1');
});

test('npm versions above the latest tag, prereleases and deprecated ones are ignored', async () => {
  const fetchImpl = async (url) => ({
    ok: true,
    json: async () => (url.includes('endoflife') ? { result: { releases: [] } } : { 'dist-tags': { latest: '16.5.3' }, versions: { '16.5.3': {}, '16.6.0': {}, '16.5.4-canary.1': {}, '15.5.31': { deprecated: 'bad' }, '15.5.30': {} } }),
  });
  const { lines } = await createReleases({ fetchImpl }).lookup(['next']);
  assert.deepStrictEqual(lines.next.map((l) => l.latest), ['16.5.3', '15.5.30']);
});

test('a CVSS vector on the affected package is used when the record has none', () => {
  const v = { affected: [{ severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }] }] };
  assert.strictEqual(severityOf(v).score, 9.8);
});

test('image tags and version files are read', { skip: !PY && 'python not installed' }, () => {
  const lib = REPOS_SCRIPT.split('\nrepos = []')[0];
  const refs = ['node:20.11.1-alpine', 'node:lts-alpine', 'php:8.3-fpm', 'dunglas/frankenphp:1.2-php8.4', 'docker.io/library/node:22@sha256:abc', 'phpmyadmin:5.2', 'nginx:1.27', 'node'];
  const docker = 'ARG NODE_VERSION=22.3.0\nFROM --platform=linux/amd64 node:${NODE_VERSION}-slim AS build\nFROM php:${PHP:-8.4}-fpm\n';
  const code = `${lib}\nimport sys\nd = json.loads(sys.stdin.read())\nshow = lambda r: r and [r['product'], r['version'] or r['constraint'], r['kind']]\nprint(json.dumps([[show(image_runtime(x, 's')) for x in d[0]], parse_images(d[1]), [show(runtime('node', x, 'pinned', 's')) for x in ('v20.1.0', '20.x', '>=18')]]))`;
  const r = spawnSync(PY, ['-I', '-c', code], { input: JSON.stringify([refs, docker]) });
  assert.strictEqual(r.status, 0, String(r.stderr));
  const [images, froms, texts] = JSON.parse(r.stdout);
  assert.deepStrictEqual(images, [['node', '20.11.1', 'pinned'], ['node', 'node:lts-alpine', 'requires'], ['php', '8.3', 'pinned'], ['php', '8.4', 'pinned'], ['node', '22', 'pinned'], null, null, ['node', 'node:latest', 'requires']]);
  assert.deepStrictEqual(froms, ['node:22.3.0-slim', 'php:8.4-fpm']);
  assert.deepStrictEqual(texts, [['node', '20.1.0', 'pinned'], ['node', '20', 'pinned'], ['node', '>=18', 'requires']]);
});
