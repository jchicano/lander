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
    'claude',
    'convex',
    'discord',
    'cloudflare',
    'github',
    'proton',
    'quickbooks',
    'reddit',
    'slack',
    'ticktick',
    'tailscale',
    'youtube',
  ]);
  assert.deepEqual(new Set(featured), new Set(FEATURED_LINK_IDS));
});

test('default markers mirror tilde named commands', () => {
  const markers = DEFAULT_LINKS.filter((link) => link.featured === true).map((link) => ({
    key: link.key,
    url: link.url,
  }));

  assert.deepEqual(markers, [
    { key: 'a', url: 'https://claude.ai/new' },
    { key: 'c', url: 'https://dashboard.convex.dev' },
    { key: 'd', url: 'https://discord.com/channels/@me' },
    { key: 'f', url: 'https://dash.cloudflare.com' },
    { key: 'g', url: 'https://github.com' },
    { key: 'p', url: 'https://mail.proton.me/u/0/inbox' },
    { key: 'q', url: 'https://qbo.intuit.com' },
    { key: 'r', url: 'https://www.reddit.com' },
    { key: 's', url: 'https://app.slack.com/client/T03VB9LJ0AF' },
    { key: 't', url: 'https://ticktick.com/webapp/#q/today/tasks' },
    { key: 'x', url: 'https://login.tailscale.com/admin' },
    { key: 'y', url: 'https://www.youtube.com/feed/subscriptions' },
  ]);
});

test('default settings stay inside their allowed ranges', () => {
  const { clock, search, ui, weather } = DEFAULT_SETTINGS;

  assert.ok(clock.format === 12 || clock.format === 24);
  assert.ok(clock.volume >= 0 && clock.volume <= 1);
  assert.ok(clock.scale >= 0.7 && clock.scale <= 1.25);
  assert.ok(search.suggestionsLimit >= 1 && search.suggestionsLimit <= 8);
  assert.ok(ui.dimAfterMinutes >= 0);
  assert.ok([0, 15, 30, 60, 120].includes(ui.idleAfterSeconds));
  assert.equal(ui.showFavicons, true);
  assert.ok(ui.language === 'es' || ui.language === 'en');
  assert.equal(weather.enabled, false);
  assert.ok(weather.place.trim().length > 0);

  for (const link of DEFAULT_LINKS) {
    if (link.color) assert.match(link.color, /^#[0-9a-f]{6}$/i, `invalid color: ${link.color}`);
  }
});
