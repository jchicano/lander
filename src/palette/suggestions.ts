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

/**
 * DuckDuckGo only wraps the response as JSONP when the callback is named
 * exactly `autocompleteCallback`; any other name returns bare JSON. `type=list`
 * makes it echo the query as the first array item so concurrent responses can
 * be matched to the request that sent them.
 */
export const SUGGESTION_CALLBACK = 'autocompleteCallback';

/**
 * DuckDuckGo autocomplete JSONP endpoint. It is the only network request
 * allowed and can be disabled from the settings. Unlike Google Suggest it is
 * not treated as a tracker by Firefox's default protection, so suggestions
 * keep working there.
 */
export function buildSuggestionsUrl(query: string): string {
  const params = new URLSearchParams({
    callback: SUGGESTION_CALLBACK,
    q: query,
    type: 'list',
  });
  return `https://duckduckgo.com/ac/?${params.toString()}`;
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
    // DuckDuckGo: [{ phrase }, ...]. Keep accepting the old Google shape too.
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
  // DuckDuckGo autocomplete is usually fast, but mobile networks, cold DNS and
  // privacy proxies can take longer. The promise is cancelled on the next
  // keystroke, so a generous timeout only keeps slow responses from being lost.
  const timeoutMs = Math.max(1, options.timeoutMs ?? 8000);
  const limit = Math.max(1, Math.floor(options.limit));

  // One shared callback: DDG only wraps JSONP with this exact name. The
  // `type=list` response starts with the query, so each response is routed to
  // the request that asked for it even if it arrives out of order.
  const pending = new Map<string, (values: string[]) => void>();

  const onPayload = (payload: unknown): void => {
    const echoed = Array.isArray(payload) && typeof payload[0] === 'string' ? payload[0] : '';
    const finish = pending.get(echoed);
    if (!finish) return;

    finish(normalizeSuggestions(payload, limit));
  };

  host[SUGGESTION_CALLBACK] = onPayload;

  let active: { cancel(): void } | null = null;

  function load(query: string): Promise<string[]> {
    active?.cancel();
    active = null;

    const value = query.trim();
    if (!options.enabled || !doc || !value) return Promise.resolve([]);

    return new Promise<string[]>((resolve) => {
      const script = doc.createElement('script');
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (values: string[]): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        pending.delete(value);
        script.remove();
        if (active === controller) active = null;
        resolve(values);
      };

      const controller = { cancel: () => finish([]) };

      pending.set(value, finish);
      script.src = buildSuggestionsUrl(value);
      script.async = true;
      script.onerror = () => finish([]);
      script.onload = () => {
        // The callback normally runs before onload. This handles a malformed
        // or empty response that never invoked it.
        if (!settled) finish([]);
      };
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
      for (const finish of [...pending.values()]) finish([]);
      pending.clear();
    },
  };
}
