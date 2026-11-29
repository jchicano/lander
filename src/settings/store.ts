export interface StoreStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface StoreOptions<T> {
  key: string;
  defaultValue: T;
  storage?: StoreStorage | null;
  /** Validates/normalizes a parsed payload. Throwing falls back to defaults. */
  parse?: (raw: unknown, fallback: T) => T;
}

export interface Store<T> {
  get(): T;
  set(next: T): void;
  update(updater: (current: T) => T): void;
  reset(): void;
  subscribe(listener: (value: T) => void): () => void;
}

function defaultStorage(): StoreStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Small persisted store with an injectable storage. Reads and writes never
 * throw: a blocked or full localStorage degrades to in-memory state.
 */
export function createStore<T>(options: StoreOptions<T>): Store<T> {
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const fallback = options.defaultValue;
  const listeners = new Set<(value: T) => void>();

  let value = load();

  function load(): T {
    if (!storage) return fallback;

    try {
      const raw = storage.getItem(options.key);
      if (raw === null) return fallback;
      const parsed: unknown = JSON.parse(raw);
      return options.parse ? options.parse(parsed, fallback) : (parsed as T);
    } catch {
      return fallback;
    }
  }

  function persist(next: T): void {
    if (!storage) return;
    try {
      storage.setItem(options.key, JSON.stringify(next));
    } catch {
      // Keep the value in memory when storage is unavailable or full.
    }
  }

  function notify(): void {
    for (const listener of listeners) listener(value);
  }

  function set(next: T): void {
    value = next;
    persist(value);
    notify();
  }

  function get(): T {
    return value;
  }

  function update(updater: (current: T) => T): void {
    set(updater(value));
  }

  function reset(): void {
    set(fallback);
  }

  function subscribe(listener: (value: T) => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return { get, set, update, reset, subscribe };
}
