'use strict';

// The app's themes. "original" is styled by src/renderer/styles.css alone; each of the others adds
// src/renderer/themes/<id>.css.
//   bar    the native window buttons drawn over the top bar: their background and symbol colours,
//          and the height of the bar (#titlebar) they sit in
//   frame  window colour before the page has painted
//   swatch what the picker's little preview is drawn with: page, panel, accent, text
const THEMES = [
  { id: 'original', name: 'Original', note: 'Dark graphite with an indigo and cyan accent.', frame: '#07080c', bar: { color: '#07080c', symbolColor: '#a9b1c6', height: 48 }, swatch: ['#07080c', '#191c27', '#7c6cff', '#eceef6'] },
  { id: 'daylight', name: 'Daylight', note: 'Bright and roomy, with one strong blue.', frame: '#f3f6fa', bar: { color: '#f3f6fa', symbolColor: '#3c4c65', height: 52 }, swatch: ['#f3f6fa', '#ffffff', '#1f62ff', '#0d1b31'] },
  { id: 'aurora', name: 'Aurora', note: 'Deep blue and frosted glass. The menu runs along the top.', frame: '#04162c', bar: { color: '#00000000', symbolColor: '#d3e8f8', height: 52 }, swatch: ['#06264a', '#1d4766', '#4be3d2', '#eaf6ff'] },
  { id: 'console', name: 'Console', note: 'A terminal dashboard in warm colours. The most on screen.', frame: '#282420', bar: { color: '#282420', symbolColor: '#a99c8d', height: 36 }, swatch: ['#1d1a17', '#38322c', '#ffb84d', '#ebe1d1'] },
  { id: 'hardware', name: 'Hardware', note: 'A physical instrument with keys, displays and a rack.', frame: '#eceeeb', bar: { color: '#eceeeb', symbolColor: '#23282a', height: 54 }, swatch: ['#dfe2df', '#14201f', '#ff5a1f', '#23282a'] },
  { id: 'blocks', name: 'Blocks', note: 'Solid colour tiles, very large type and an icon menu.', frame: '#0c0d12', bar: { color: '#0c0d12', symbolColor: '#b4b8c9', height: 46 }, swatch: ['#0c0d12', '#3b57ff', '#ffc531', '#f4f2eb'] },
];

const byId = new Map(THEMES.map((t) => [t.id, t]));

module.exports = {
  isTheme: (id) => byId.has(id),
  /** The theme with this id, or Original for one this version does not know. */
  theme: (id) => byId.get(id) || THEMES[0],
  /** What the picker in Settings needs. */
  list: () => THEMES.map(({ id, name, note, swatch }) => ({ id, name, note, swatch })),
};
