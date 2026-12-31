import assert from 'node:assert/strict';
import test from 'node:test';

import { STORAGE_KEYS } from '../src/config.ts';
import type { HistoryEntry } from '../src/types.ts';
import { createHistory, type HistoryStorage } from '../src/palette/history.ts';

interface FakeStorage extends HistoryStorage {
  data: Map<string, string>;
}

function fakeStorage(initial: Record<string, string> = {}): FakeStorage {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key) {
      return data.get(key) ?? null;
    },
    setItem(key, value) {
      data.set(key, value);
    },
  };
}

const ENTRIES: HistoryEntry[] = [
  { query: 'react', count: 2, lastUsed: 10 },
  { query: 'Vue', count: 1, lastUsed: 30 },
];

test('replace sorts, dedupes and persists imported history', () => {
  const storage = fakeStorage();
  const history = createHistory({ storage, limit: 10 });

  history.replace([
    { query: ' react ', count: 2, lastUsed: 10 },
    { query: 'Vue', count: 1, lastUsed: 30 },
    { query: 'React', count: 4, lastUsed: 40 },
  ]);

  const entries = history.list();
  assert.deepEqual(entries.map((entry) => entry.query), ['Vue', 'react']);
  assert.equal(entries[0]?.count, 1);
  assert.equal(entries[1]?.count, 2);

  const stored = JSON.parse(storage.getItem(STORAGE_KEYS.history) ?? '[]') as HistoryEntry[];
  assert.deepEqual(stored.map((entry) => entry.query), ['Vue', 'react']);
});

test('replace enforces the history limit', () => {
  const history = createHistory({ storage: fakeStorage(), limit: 2 });
  history.replace([
    { query: 'a', count: 1, lastUsed: 1 },
    { query: 'b', count: 1, lastUsed: 2 },
    { query: 'c', count: 1, lastUsed: 3 },
  ]);

  assert.deepEqual(history.list().map((entry) => entry.query), ['c', 'b']);
});

test('replace ignores malformed entries and keeps working without storage', () => {
  const broken: HistoryStorage = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
  };
  const history = createHistory({ storage: broken });

  assert.doesNotThrow(() =>
    history.replace([{ query: '', count: 0, lastUsed: 0 }, ...ENTRIES]),
  );
  assert.deepEqual(history.list().map((entry) => entry.query), ['Vue', 'react']);
});

test('replace ignores fractional counts and never stores a zero count', () => {
  const storage = fakeStorage();
  const history = createHistory({ storage, limit: 10 });

  history.replace([
    { query: 'half', count: 0.5, lastUsed: 50 },
    { query: 'zero', count: 0, lastUsed: 40 },
    ...ENTRIES,
  ]);

  const entries = history.list();
  assert.deepEqual(entries.map((entry) => entry.query), ['Vue', 'react']);
  assert.equal(entries.some((entry) => entry.count === 0), false);

  const stored = JSON.parse(storage.getItem(STORAGE_KEYS.history) ?? '[]') as HistoryEntry[];
  assert.equal(stored.some((entry) => entry.count === 0), false);
  assert.deepEqual(stored.map((entry) => entry.query), ['Vue', 'react']);
});

test('loading ignores fractional counts from storage', () => {
  const storage = fakeStorage({
    [STORAGE_KEYS.history]: JSON.stringify([
      { query: 'half', count: 0.5, lastUsed: 50 },
      ...ENTRIES,
    ]),
  });

  const entries = createHistory({ storage }).list();
  assert.deepEqual(entries.map((entry) => entry.query), ['Vue', 'react']);
  assert.equal(entries.some((entry) => entry.count === 0), false);
});

test('clearing persists an empty history', () => {
  const storage = fakeStorage();
  const history = createHistory({ storage });

  history.add('react');
  history.clear();

  assert.deepEqual(history.list(), []);
  assert.equal(storage.getItem(STORAGE_KEYS.history), '[]');
});

test('history ignores a payload that is not an array (old/corrupt data)', () => {
  const objectPayload = fakeStorage({
    [STORAGE_KEYS.history]: JSON.stringify({ version: 0, entries: ENTRIES }),
  });
  assert.deepEqual(createHistory({ storage: objectPayload }).list(), []);

  const nullPayload = fakeStorage({ [STORAGE_KEYS.history]: 'null' });
  assert.deepEqual(createHistory({ storage: nullPayload }).list(), []);
});
