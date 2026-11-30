import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_LINKS, DEFAULT_SETTINGS, FEATURED_LINK_IDS } from '../src/config.ts';

test('default links have unique ids and keys', () => {
  const ids = new Set<string>();
  const keys = new Set<string>();

  for (const link of DEFAULT_LINKS) {
    assert.ok(link.id.length > 0, `link without id: ${link.name}`);
    assert.ok(!ids.has(link.id), `duplicate id: ${link.id}`);
    ids.add(link.id);

    if (link.key) {
      assert.match(link.key, /^[^\s:/?~*]{1,3}$/, `invalid key: ${link.key}`);
      assert.ok(!keys.has(link.key), `duplicate key: ${link.key}`);
      keys.add(link.key);
    }
  }
});

test('default links use http(s) urls and valid search templates', () => {
  for (const link of DEFAULT_LINKS) {
    const url = new URL(link.url);
    assert.ok(['http:', 'https:'].includes(url.protocol), `invalid url: ${link.url}`);

    if (link.search) {
      assert.ok(link.search.includes('{}'), `search without placeholder: ${link.name}`);
    }
  }
});

test('featured defaults keep their declaration order', () => {
  const featured = DEFAULT_LINKS.filter((link) => link.featured === true).map((link) => link.id);

  assert.deepEqual(featured, [
    'github',
    'reddit',
    'twitter',
    'spotify',
    'product-hunt',
    'xataka',
    'forocoches',
    'steam',
  ]);
  assert.deepEqual(new Set(featured), new Set(FEATURED_LINK_IDS));
});

test('default settings stay inside their allowed ranges', () => {
  const { clock, search, ui } = DEFAULT_SETTINGS;

  assert.ok(clock.format === 12 || clock.format === 24);
  assert.ok(clock.volume >= 0 && clock.volume <= 1);
  assert.ok(clock.scale >= 0.7 && clock.scale <= 1.25);
  assert.ok(search.suggestionsLimit >= 1 && search.suggestionsLimit <= 8);
  assert.ok(ui.dimAfterMinutes >= 0);
  assert.ok([0, 15, 30, 60, 120].includes(ui.idleAfterSeconds));
  assert.equal(ui.showFavicons, false);
  assert.ok(ui.language === 'es' || ui.language === 'en');

  for (const link of DEFAULT_LINKS) {
    if (link.color) assert.match(link.color, /^#[0-9a-f]{6}$/i, `invalid color: ${link.color}`);
  }
});
