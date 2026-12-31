import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_SETTINGS } from '../src/config.ts';
import type { Settings } from '../src/types.ts';
import { createStore, type StoreStorage } from '../src/settings/store.ts';
import {
  clamp,
  mergeSettings,
  normalizeDim,
  normalizeIdle,
  LIMITS,
} from '../src/settings/validate.ts';

interface FakeStorage extends StoreStorage {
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
    removeItem(key) {
      data.delete(key);
    },
  };
}

// --- mergeSettings ----------------------------------------------------------

test('mergeSettings returns defaults for an empty payload', () => {
  assert.deepEqual(mergeSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(mergeSettings({}), DEFAULT_SETTINGS);
  assert.deepEqual(mergeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(mergeSettings('broken'), DEFAULT_SETTINGS);
});

test('mergeSettings merges known fields and keeps version 1', () => {
  const merged = mergeSettings({
    version: 7,
    clock: { format: 12, seconds: true, volume: 0.5 },
    search: { engine: 'duckduckgo', suggestions: false },
    ui: { language: 'en', dimAfterMinutes: 10, showFavicons: true },
  });

  assert.equal(merged.version, 1);
  assert.equal(merged.clock.format, 12);
  assert.equal(merged.clock.seconds, true);
  assert.equal(merged.clock.volume, 0.5);
  assert.equal(merged.clock.date, DEFAULT_SETTINGS.clock.date);
  assert.equal(merged.search.engine, 'duckduckgo');
  assert.equal(merged.search.suggestions, false);
  assert.equal(merged.search.suggestionsLimit, DEFAULT_SETTINGS.search.suggestionsLimit);
  assert.equal(merged.ui.language, 'en');
  assert.equal(merged.ui.dimAfterMinutes, 10);
  assert.equal(merged.ui.showFavicons, true);
});

test('mergeSettings ignores wrong types per field', () => {
  const merged = mergeSettings({
    clock: { format: 13, seconds: 'yes', date: 1, volume: 'loud', scale: null },
    search: { engine: 'bing', suggestionsLimit: 'many', newTab: 0 },
    ui: { language: 'fr', dimAfterMinutes: 'soon', showFavicons: 'yes' },
  });

  assert.deepEqual(merged, DEFAULT_SETTINGS);
});

test('mergeSettings normalizes the weather preview', () => {
  const merged = mergeSettings({
    weather: { enabled: true, place: '  A Coruña  ' },
  });
  assert.equal(merged.weather.enabled, true);
  assert.equal(merged.weather.place, 'A Coruña');

  const fallback = mergeSettings({
    weather: { enabled: 'yes', place: '   ' },
  });
  assert.deepEqual(fallback, DEFAULT_SETTINGS);
});

test('mergeSettings clamps volume, scale and the suggestions limit', () => {
  const high = mergeSettings({
    clock: { volume: 9, scale: 9 },
    search: { suggestionsLimit: 99 },
  });
  assert.equal(high.clock.volume, LIMITS.volume.max);
  assert.equal(high.clock.scale, LIMITS.scale.max);
  assert.equal(high.search.suggestionsLimit, LIMITS.suggestionsLimit.max);

  const low = mergeSettings({
    clock: { volume: -4, scale: 0.1 },
    search: { suggestionsLimit: -2 },
  });
  assert.equal(low.clock.volume, LIMITS.volume.min);
  assert.equal(low.clock.scale, LIMITS.scale.min);
  assert.equal(low.search.suggestionsLimit, LIMITS.suggestionsLimit.min);

  assert.equal(clamp(5, 0, 1), 1);
  assert.equal(clamp(Number.NaN, 0, 1), 0);
});

test('dim attenuation snaps to the allowed options', () => {
  assert.equal(normalizeDim(0), 0);
  assert.equal(normalizeDim(7), 5);
  assert.equal(normalizeDim(12), 10);
  assert.equal(normalizeDim(45), 30);
  assert.equal(normalizeDim(-10), 0);
  assert.equal(normalizeDim('x'), DEFAULT_SETTINGS.ui.dimAfterMinutes);
});

test('idle timeout snaps to the allowed options', () => {
  assert.equal(normalizeIdle(0), 0);
  assert.equal(normalizeIdle(17), 15);
  assert.equal(normalizeIdle(55), 60);
  assert.equal(normalizeIdle(999), 120);
  assert.equal(normalizeIdle('x'), DEFAULT_SETTINGS.ui.idleAfterSeconds);
});

test('mergeSettings falls back to custom defaults for invalid dim and idle values', () => {
  const customDefaults: Settings = {
    ...DEFAULT_SETTINGS,
    ui: { ...DEFAULT_SETTINGS.ui, dimAfterMinutes: 30, idleAfterSeconds: 60 },
  };
  const merged = mergeSettings(
    { ui: { dimAfterMinutes: 'soon', idleAfterSeconds: 'later' } },
    customDefaults,
  );

  assert.equal(merged.ui.dimAfterMinutes, 30);
  assert.equal(merged.ui.idleAfterSeconds, 60);
  assert.equal(normalizeDim('soon', 30), 30);
  assert.equal(normalizeIdle('later', 60), 60);
  assert.equal(normalizeDim('soon'), DEFAULT_SETTINGS.ui.dimAfterMinutes);
  assert.equal(normalizeIdle('later'), DEFAULT_SETTINGS.ui.idleAfterSeconds);
});

test('mergeSettings uses the provided defaults for missing fields', () => {
  const defaults: Settings = {
    ...DEFAULT_SETTINGS,
    clock: { ...DEFAULT_SETTINGS.clock, format: 12, seconds: true },
    ui: { language: 'en', dimAfterMinutes: 30, idleAfterSeconds: 30, showFavicons: false },
  };
  const merged = mergeSettings({ clock: { volume: 0.4 } }, defaults);

  assert.equal(merged.clock.format, 12);
  assert.equal(merged.clock.seconds, true);
  assert.equal(merged.clock.volume, 0.4);
  assert.equal(merged.ui.language, 'en');
  assert.equal(merged.ui.dimAfterMinutes, 30);
});

// --- createStore ------------------------------------------------------------

test('store loads validated settings from storage', () => {
  const storage = fakeStorage({
    'lander.settings.v1': JSON.stringify({
      version: 1,
      clock: { seconds: true, volume: 3 },
      ui: { language: 'en' },
    }),
  });

  const store = createStore<Settings>({
    key: 'lander.settings.v1',
    defaultValue: DEFAULT_SETTINGS,
    storage,
    parse: (raw, fallback) => mergeSettings(raw, fallback),
  });

  const loaded = store.get();
  assert.equal(loaded.version, 1);
  assert.equal(loaded.clock.seconds, true);
  assert.equal(loaded.clock.volume, 1);
  assert.equal(loaded.ui.language, 'en');
});

test('store persists every change and notifies subscribers', () => {
  const storage = fakeStorage();
  const store = createStore<Settings>({
    key: 'lander.settings.v1',
    defaultValue: DEFAULT_SETTINGS,
    storage,
    parse: (raw, fallback) => mergeSettings(raw, fallback),
  });

  const seen: boolean[] = [];
  const unsubscribe = store.subscribe((value) => seen.push(value.clock.seconds));

  store.update((settings) => ({
    ...settings,
    clock: { ...settings.clock, seconds: true },
  }));

  assert.deepEqual(seen, [true]);
  const persisted = JSON.parse(storage.getItem('lander.settings.v1') ?? '{}') as Settings;
  assert.equal(persisted.version, 1);
  assert.equal(persisted.clock.seconds, true);

  unsubscribe();
  store.reset();
  assert.deepEqual(seen, [true]);
  assert.equal(store.get().clock.seconds, DEFAULT_SETTINGS.clock.seconds);
});

test('store falls back to defaults when JSON is corrupt', () => {
  const storage = fakeStorage({ 'lander.settings.v1': '{not json' });
  const store = createStore<Settings>({
    key: 'lander.settings.v1',
    defaultValue: DEFAULT_SETTINGS,
    storage,
    parse: (raw, fallback) => mergeSettings(raw, fallback),
  });

  assert.deepEqual(store.get(), DEFAULT_SETTINGS);
  assert.doesNotThrow(() => store.set(DEFAULT_SETTINGS));
});

test('store keeps working in memory when storage throws', () => {
  const broken: StoreStorage = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('full');
    },
  };

  const store = createStore<Settings>({
    key: 'lander.settings.v1',
    defaultValue: DEFAULT_SETTINGS,
    storage: broken,
    parse: (raw, fallback) => mergeSettings(raw, fallback),
  });

  assert.deepEqual(store.get(), DEFAULT_SETTINGS);
  assert.doesNotThrow(() =>
    store.update((settings) => ({
      ...settings,
      ui: { ...settings.ui, language: 'en' },
    })),
  );
  assert.equal(store.get().ui.language, 'en');
});
