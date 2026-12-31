'use strict';
// The letters that stand for pinned sites where the menu has no room for names (Blocks).
const test = require('node:test');
const assert = require('node:assert');

const initials = async (names) => (await import('../src/renderer/initials.js')).initials(names);

test('one letter each while that is enough', async () => {
  assert.deepEqual(await initials([]), []);
  assert.deepEqual(await initials(['shop.example.com', 'blog.example.com', '4ever.example.com']), ['S', 'B', '4']);
  assert.deepEqual(await initials(['www.example.com', 'web.test']), ['E', 'W'], 'www. says nothing about the site');
});

test('a second letter only for the sites that would look the same', async () => {
  assert.deepEqual(await initials(['example.com', 'ab.example.io', 'app.example.com', 'golf.com.au']), ['E', 'Ab', 'Ap', 'G']);
  assert.deepEqual(await initials(['shop.alpha.com', 'shop.beta.com']), ['Sa', 'Sb']);
});

test('no two labels are the same, whatever the names', async () => {
  for (const names of [
    ['shop.alpha.com', 'shop.avocado.com', 'shop.alpha.com'], // the last two differ only further on, or are one name in two folders
    ['s1.example.com', 'shop.com', 'shop.com', 'shop.com'],
    ['a', 'a.b', 'a.c', 'ab', 'ac'],
    ['_', '-', 'default', 'default.conf', '000-default'],
  ]) {
    const got = await initials(names);
    assert.equal(got.length, names.length);
    assert.equal(new Set(got).size, names.length, `${names} -> ${got}`);
    assert.ok(got.every((s) => s.length >= 1 && s.length <= 2), String(got));
  }
});
