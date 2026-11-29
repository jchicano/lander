import { dedupeBy, normalizeText } from './links.ts';

export interface SuggestionLoader {
  load(query: string): Promise<string[]>;
  dispose(): void;
}

export interface SuggestionLoaderOptions {
  enabled: boolean;
  limit: number;
  timeoutMs?: number;
  document?: Document | null;
  host?: Record<string, unknown>;
}

let callbackId = 0;

/**
 * Google Suggest JSONP endpoint. It is the only network request allowed and
 * can be disabled from the settings. DuckDuckGo's autocomplete endpoint used
 * to speak JSONP but now returns bare JSON without CORS, so it cannot be read
 * from the browser.
 */
export function buildSuggestionsUrl(query: string, callback: string): string {
  const params = new URLSearchParams({
    client: 'firefox',
    q: query,
    callback,
  });
  return `https://suggestqueries.google.com/complete/search?${params.toString()}`;
}

function readSuggestion(item: unknown): string | null {
  if (typeof item === 'string') return item;
  if (item !== null && typeof item === 'object') {
    const phrase = (item as Record<string, unknown>).phrase;
    if (typeof phrase === 'string') return phrase;
  }
  return null;
}

function extractList(payload: unknown): unknown[] {
  if (Array.isArray(payload)) {
    // Google Suggest JSONP: [query, [suggestions], ...].
    if (payload.length >= 2 && Array.isArray(payload[1])) return payload[1];
    return payload;
  }
  if (payload !== null && typeof payload === 'object') {
    const suggestions = (payload as Record<string, unknown>).suggestions;
    if (Array.isArray(suggestions)) return suggestions;
  }
  return [];
}

export function normalizeSuggestions(payload: unknown, limit = 8): string[] {
  const values: string[] = [];

  for (const item of extractList(payload)) {
    const value = readSuggestion(item);
    if (value !== null) values.push(value);
  }

  return mergeSuggestions([], values, limit);
}

/** Defaults first, duplicates (case/accent-insensitive) removed, then capped. */
export function mergeSuggestions(
  defaults: readonly string[],
  remote: readonly string[],
  limit: number,
): string[] {
  const merged = [...defaults, ...remote]
    .map((value) => value.trim())
    .filter(Boolean);

  return dedupeBy(merged, (value) => value).slice(0, Math.max(0, Math.floor(limit)));
}

export function defaultSuggestionsFor(
  query: string,
  defaults: Readonly<Record<string, readonly string[]>>,
): string[] {
  const value = query.trim();
  const key = value[0];
  if (key === undefined) return [];

  const entries = defaults[key];
  if (!entries) return [];
  if (value.length === 1) return [...entries];

  const needle = normalizeText(value);
  return entries.filter((entry) => normalizeText(entry).includes(needle));
}

export function createSuggestionLoader(options: SuggestionLoaderOptions): SuggestionLoader {
  const doc =
    options.document === undefined
      ? typeof document === 'undefined'
        ? null
        : document
      : options.document;
  const host = options.host ?? (globalThis as unknown as Record<string, unknown>);
  const timeoutMs = Math.max(1, options.timeoutMs ?? 1200);
  const limit = Math.max(1, Math.floor(options.limit));

  let active: { cancel(): void } | null = null;

  function load(query: string): Promise<string[]> {
    active?.cancel();
    active = null;

    const value = query.trim();
    if (!options.enabled || !doc || !value) return Promise.resolve([]);

    const callback = `__lander_suggestions_${++callbackId}`;

    return new Promise<string[]>((resolve) => {
      const script = doc.createElement('script');
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (values: string[]): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        script.remove();
        delete host[callback];
        if (active === controller) active = null;
        resolve(values);
      };

      const controller = { cancel: () => finish([]) };

      host[callback] = (payload: unknown) => finish(normalizeSuggestions(payload, limit));
      script.src = buildSuggestionsUrl(value, callback);
      script.async = true;
      script.onerror = () => finish([]);
      timer = setTimeout(() => finish([]), timeoutMs);
      active = controller;
      (doc.head ?? doc.documentElement).appendChild(script);
    });
  }

  return {
    load,
    dispose() {
      active?.cancel();
      active = null;
    },
  };
}
