import { STORAGE_KEYS } from '../config.ts';
import type { HistoryEntry } from '../types.ts';
import { normalizeText } from './links.ts';

export const HISTORY_LIMIT = 50;

export interface HistoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface HistoryOptions {
  storage?: HistoryStorage | null;
  key?: string;
  limit?: number;
  now?: () => number;
}

export interface QueryHistory {
  add(query: string): void;
  list(limit?: number): HistoryEntry[];
  clear(): void;
  replace(entries: readonly HistoryEntry[]): void;
}

function defaultStorage(): HistoryStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function isEntry(value: unknown): value is HistoryEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<HistoryEntry>;
  return (
    typeof entry.query === 'string' &&
    entry.query.trim().length > 0 &&
    typeof entry.count === 'number' &&
    Number.isInteger(entry.count) &&
    entry.count > 0 &&
    typeof entry.lastUsed === 'number' &&
    Number.isFinite(entry.lastUsed)
  );
}

export function createHistory(options: HistoryOptions = {}): QueryHistory {
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const storageKey = options.key ?? STORAGE_KEYS.history;
  const limit = Math.max(1, Math.floor(options.limit ?? HISTORY_LIMIT));
  const now = options.now ?? Date.now;

  let entries = load();

  function load(): HistoryEntry[] {
    if (!storage) return [];

    try {
      const raw = storage.getItem(storageKey);
      if (!raw) return [];

      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];

      const seen = new Set<string>();
      const valid: HistoryEntry[] = [];

      for (const item of parsed) {
        if (!isEntry(item)) continue;
        const query = item.query.trim();
        const key = normalizeText(query);
        if (seen.has(key)) continue;
        seen.add(key);
        valid.push({ query, count: Math.floor(item.count), lastUsed: item.lastUsed });
      }

      return valid.sort((a, b) => b.lastUsed - a.lastUsed).slice(0, limit);
    } catch {
      return [];
    }
  }

  function persist(): void {
    if (!storage) return;
    try {
      storage.setItem(storageKey, JSON.stringify(entries));
    } catch {
      // A blocked or full storage must not break the palette: keep it in memory.
    }
  }

  function add(query: string): void {
    const text = query.trim();
    if (!text) return;

    const key = normalizeText(text);
    const timestamp = now();
    const existing = entries.find((entry) => normalizeText(entry.query) === key);

    if (existing) {
      existing.query = text;
      existing.count += 1;
      existing.lastUsed = timestamp;
    } else {
      entries.push({ query: text, count: 1, lastUsed: timestamp });
    }

    entries.sort((a, b) => b.lastUsed - a.lastUsed);
    entries = entries.slice(0, limit);
    persist();
  }

  function list(entryLimit = limit): HistoryEntry[] {
    const size = Math.max(0, Math.floor(entryLimit));
    return entries.slice(0, size).map((entry) => ({ ...entry }));
  }

  function clear(): void {
    entries = [];
    persist();
  }

  /** Atomically replaces the whole history, e.g. after a validated import. */
  function replace(next: readonly HistoryEntry[]): void {
    const seen = new Set<string>();
    const valid: HistoryEntry[] = [];

    for (const entry of next) {
      if (!isEntry(entry)) continue;
      const query = entry.query.trim();
      const key = normalizeText(query);
      if (seen.has(key)) continue;
      seen.add(key);
      valid.push({ query, count: Math.floor(entry.count), lastUsed: entry.lastUsed });
    }

    entries = valid.sort((a, b) => b.lastUsed - a.lastUsed).slice(0, limit);
    persist();
  }

  return { add, list, clear, replace };
}
