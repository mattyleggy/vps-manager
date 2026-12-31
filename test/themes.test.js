'use strict';
// The themes: listed once in src/main/themes.js, each with a stylesheet that covers every colour.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const themes = require('../src/main/themes');
const renderer = path.join(__dirname, '..', 'src', 'renderer');
const read = (...p) => fs.readFileSync(path.join(renderer, ...p), 'utf8').replace(/\r\n/g, '\n');

const others = themes.list().map((t) => t.id).filter((id) => id !== 'original');
/** The variables a block sets: name -> value. */
const vars = (css) => new Map([...css.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const root = vars(/:root \{\n([\s\S]*?)\n\}/.exec(read('styles.css'))[1]);
const own = (id) => vars(read('themes', `${id}.css`));

test('Original is first, and stands in for a theme that is not known', () => {
  assert.equal(themes.list()[0].id, 'original');
  assert.equal(themes.theme('gone').id, 'original');
  assert.equal(themes.isTheme('gone'), false);
  assert.ok(others.every(themes.isTheme));
});

test('every theme has its stylesheet, scoped to it and loaded after the shared ones', () => {
  const page = read('index.html');
  const at = (file) => page.indexOf(`href="${file}"`);
  assert.ok(at('styles.css') > 0 && at('styles.css') < at('themes/common.css'));
  for (const id of others) {
    assert.ok(at(`themes/${id}.css`) > at('themes/common.css'), `${id} is linked after common.css`);
    assert.ok(read('themes', `${id}.css`).includes(`:root[data-theme='${id}'] {`), `${id} is scoped`);
  }
  assert.deepEqual(fs.readdirSync(path.join(renderer, 'themes')).sort(), ['common.css', ...others.map((id) => `${id}.css`)].sort());
});

test('every theme sets its own surfaces, text, accent, status, chart, terminal and editor colours', () => {
  const core = ['--fg', '--accent-rgb', '--ok-rgb', '--warn-rgb', '--bad-rgb', '--bg', '--backdrop', '--panel', '--panel-solid', '--input', '--code', '--modal', '--scrim', '--toast', '--drawer', '--text', '--text-2', '--muted', '--faint', '--link', '--code-text', '--accent', '--grad', '--user-msg', '--ok', '--ok-text', '--warn', '--warn-text', '--warn-ink', '--bad', '--bad-text', '--info-text', '--c-blue', '--c-teal', '--c-amber', '--c-pink', '--c-red'];
  const code = [...root.keys()].filter((k) => /^--(term|ed)-/.test(k) && k !== '--ed-base');
  assert.ok(code.length > 30);
  for (const id of others) {
    const missing = [...core, ...code].filter((k) => !own(id).has(k));
    assert.deepEqual(missing, [], `${id} leaves these to Original`);
  }
});

test('terminal and editor colours are plain hex, which is all xterm.js and Monaco are given', () => {
  for (const [id, v] of [['original', root], ...others.map((x) => [x, own(x)])]) {
    for (const [k, value] of v) if (/^--(term|ed)-/.test(k) && k !== '--ed-base') assert.match(value, /^#[0-9a-f]{6}$/i, `${id} ${k}`);
  }
});

test('body text is readable on its background in every theme (WCAG AA)', () => {
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  for (const id of others) {
    const v = own(id);
    for (const [ink, on] of [['--text', '--bg'], ['--text-2', '--panel-solid'], ['--muted', '--bg'], ['--muted', '--panel-solid'], ['--link', '--panel-solid'], ['--term-fg', '--term-bg'], ['--ed-fg', '--ed-bg'], ['--ed-comment', '--ed-bg']]) {
      const r = ratio(v.get(ink), v.get(on));
      assert.ok(r >= 4.5, `${id}: ${ink} on ${on} is ${r.toFixed(2)}:1`);
    }
  }
});
