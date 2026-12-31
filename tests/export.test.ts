import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_LINKS, DEFAULT_SETTINGS } from '../src/config.ts';
import type { LanderExport } from '../src/types.ts';
import { parseImport } from '../src/settings/validate.ts';

function buildExport(): LanderExport {
  return {
    version: 1,
    exportedAt: '2026-11-29T10:00:00.000Z',
    settings: {
      ...DEFAULT_SETTINGS,
      clock: { ...DEFAULT_SETTINGS.clock, seconds: true, volume: 0.5 },
      ui: { language: 'en', dimAfterMinutes: 10, idleAfterSeconds: 30, showFavicons: false },
    },
    links: [
      ...DEFAULT_LINKS.slice(0, 1),
      { id: 'plain', name: 'Plain', url: 'https://example.com' },
    ],
    history: [{ query: 'react', count: 3, lastUsed: 42 }],
  };
}

test('a full export round-trips through parseImport', () => {
  const original = buildExport();
  const result = parseImport(JSON.parse(JSON.stringify(original)));

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.data, original);
});

test('featured flags survive a full export round-trip', () => {
  const original = buildExport();
  const result = parseImport(JSON.parse(JSON.stringify(original)));

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.data.links[0]?.featured, true);
  assert.equal(result.data.links[1]?.featured, undefined);
});

test('parseImport fills a missing exportedAt and forces version 1', () => {
  const original = buildExport();
  const payload = {
    settings: original.settings,
    links: original.links,
    history: original.history,
  };

  const result = parseImport(payload);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.data.version, 1);
  assert.match(result.data.exportedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('parseImport normalizes imported settings through mergeSettings', () => {
  const original = buildExport();
  const result = parseImport({
    ...original,
    settings: {
      clock: { volume: 9, scale: 0.1 },
      search: { suggestionsLimit: 99 },
      ui: { dimAfterMinutes: 12 },
    },
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.data.settings.clock.volume, 1);
  assert.equal(result.data.settings.clock.scale, 0.7);
  assert.equal(result.data.settings.search.suggestionsLimit, 8);
  assert.equal(result.data.settings.ui.dimAfterMinutes, 10);
  assert.equal(result.data.settings.version, 1);
});

test('invalid imports are rejected as a whole', () => {
  assert.deepEqual(parseImport(null), { ok: false, error: 'shape' });
  assert.deepEqual(parseImport('export'), { ok: false, error: 'shape' });
  assert.deepEqual(parseImport({ version: 2, links: [] }), {
    ok: false,
    error: 'version',
  });
  assert.deepEqual(parseImport({ settings: 'nope', links: [] }), {
    ok: false,
    error: 'settings',
  });
  assert.deepEqual(parseImport({ links: [{ name: 'No URL' }] }), {
    ok: false,
    error: 'links',
  });
  assert.deepEqual(parseImport({ links: [], history: {} }), {
    ok: false,
    error: 'history',
  });
});

test('parseImport rejects fractional and non-positive history counts', () => {
  for (const count of [0.5, 0, -1]) {
    assert.deepEqual(
      parseImport({ links: [], history: [{ query: 'x', count, lastUsed: 1 }] }),
      { ok: false, error: 'history' },
    );
  }

  const valid = parseImport({
    links: [],
    history: [{ query: 'x', count: 2, lastUsed: 1 }],
  });
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.data.history[0]?.count, 2);
});

test('a rejected import exposes no partial data', () => {
  const result = parseImport({
    settings: DEFAULT_SETTINGS,
    links: DEFAULT_LINKS.slice(0, 2),
    history: [{ query: '', count: 0, lastUsed: 0 }],
  });

  assert.equal(result.ok, false);
  assert.equal('data' in result, false);
});

test('history is optional and defaults to an empty list', () => {
  const result = parseImport({ links: DEFAULT_LINKS.slice(0, 1) });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.data.history, []);
  assert.deepEqual(result.data.settings, DEFAULT_SETTINGS);
  assert.equal(result.data.links.length, 1);
});
