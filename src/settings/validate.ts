import { DEFAULT_SETTINGS } from '../config.ts';
import type {
  ClockFormat,
  HistoryEntry,
  Language,
  LanderExport,
  Link,
  SearchEngine,
  Settings,
} from '../types.ts';

export const LIMITS = {
  volume: { min: 0, max: 1 },
  scale: { min: 0.7, max: 1.25 },
  suggestionsLimit: { min: 1, max: 8 },
} as const;

export const DIM_OPTIONS = [0, 5, 10, 30] as const;
export const IDLE_OPTIONS = [0, 15, 30, 60, 120] as const;

const FORMATS: readonly ClockFormat[] = [12, 24];
const LANGUAGES: readonly Language[] = ['es', 'en'];
const ENGINES: readonly SearchEngine[] = ['google', 'duckduckgo'];
export const KEY_PATTERN = /^[^\s:/?~*]{1,3}$/;
const COLOR_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export type LinkField =
  | 'id'
  | 'name'
  | 'url'
  | 'key'
  | 'category'
  | 'search'
  | 'keywords'
  | 'featured'
  | 'color'
  | 'list';

export type LinkErrorCode =
  | 'invalid-list'
  | 'id-required'
  | 'id-duplicate'
  | 'name-required'
  | 'url-invalid'
  | 'key-invalid'
  | 'key-duplicate'
  | 'color-invalid';

export interface LinkError {
  index: number;
  field: LinkField;
  code: LinkErrorCode;
}

export interface LinkValidationResult {
  ok: boolean;
  links: Link[];
  errors: LinkError[];
}

export interface LinkDraft {
  id?: string;
  name: string;
  url: string;
  key?: string;
  category?: string;
  search?: string;
  keywords?: string | readonly string[];
  featured?: boolean;
  color?: string;
}

export type ImportErrorCode =
  | 'json'
  | 'shape'
  | 'version'
  | 'settings'
  | 'links'
  | 'history';

export type ImportResult =
  | { ok: true; data: LanderExport }
  | { ok: false; error: ImportErrorCode };

export type LinksImportResult =
  | { ok: true; links: Link[] }
  | { ok: false; error: ImportErrorCode };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Clamps `value` to the inclusive `[min, max]` range. NaN falls back to min. */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function pickOne<T extends string | number>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readNumber(value: unknown, fallback: number): number {
  return finiteNumber(value) ?? fallback;
}

function readPlace(value: unknown, fallback: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return fallback;
  return text.slice(0, 80);
}

/** Snaps an arbitrary attenuation to the closest allowed option. */
export function normalizeDim(
  value: unknown,
  fallback: number = DEFAULT_SETTINGS.ui.dimAfterMinutes,
): number {
  const numeric = finiteNumber(value);
  if (numeric === null) return fallback;

  const bounded = clamp(numeric, 0, 30);
  let best: number = DIM_OPTIONS[0];
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const option of DIM_OPTIONS) {
    const distance = Math.abs(option - bounded);
    if (distance < bestDistance) {
      best = option;
      bestDistance = distance;
    }
  }

  return best;
}

/** Snaps an arbitrary idle timeout to the closest allowed option. */
export function normalizeIdle(
  value: unknown,
  fallback: number = DEFAULT_SETTINGS.ui.idleAfterSeconds,
): number {
  const numeric = finiteNumber(value);
  if (numeric === null) return fallback;

  const bounded = clamp(numeric, 0, 120);
  let best: number = IDLE_OPTIONS[0];
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const option of IDLE_OPTIONS) {
    const distance = Math.abs(option - bounded);
    if (distance < bestDistance) {
      best = option;
      bestDistance = distance;
    }
  }

  return best;
}

/**
 * Merges a possibly corrupt or partial settings payload with the defaults,
 * field by field. Numeric values are clamped and unknown options fall back.
 */
export function mergeSettings(
  input: unknown,
  defaults: Settings = DEFAULT_SETTINGS,
): Settings {
  const raw = isRecord(input) ? input : {};
  const clockRaw = isRecord(raw.clock) ? raw.clock : {};
  const searchRaw = isRecord(raw.search) ? raw.search : {};
  const uiRaw = isRecord(raw.ui) ? raw.ui : {};
  const weatherRaw = isRecord(raw.weather) ? raw.weather : {};

  return {
    version: 1,
    clock: {
      format: pickOne(clockRaw.format, FORMATS, defaults.clock.format),
      seconds: readBoolean(clockRaw.seconds, defaults.clock.seconds),
      date: readBoolean(clockRaw.date, defaults.clock.date),
      flaps: readBoolean(clockRaw.flaps, defaults.clock.flaps),
      cascade: readBoolean(clockRaw.cascade, defaults.clock.cascade),
      sound: readBoolean(clockRaw.sound, defaults.clock.sound),
      volume: clamp(
        readNumber(clockRaw.volume, defaults.clock.volume),
        LIMITS.volume.min,
        LIMITS.volume.max,
      ),
      scale: clamp(
        readNumber(clockRaw.scale, defaults.clock.scale),
        LIMITS.scale.min,
        LIMITS.scale.max,
      ),
    },
    search: {
      engine: pickOne(searchRaw.engine, ENGINES, defaults.search.engine),
      suggestions: readBoolean(searchRaw.suggestions, defaults.search.suggestions),
      suggestionsLimit: Math.round(
        clamp(
          readNumber(searchRaw.suggestionsLimit, defaults.search.suggestionsLimit),
          LIMITS.suggestionsLimit.min,
          LIMITS.suggestionsLimit.max,
        ),
      ),
      newTab: readBoolean(searchRaw.newTab, defaults.search.newTab),
      instantRedirect: readBoolean(searchRaw.instantRedirect, defaults.search.instantRedirect),
    },
    ui: {
      language: pickOne(uiRaw.language, LANGUAGES, defaults.ui.language),
      dimAfterMinutes: normalizeDim(
        uiRaw.dimAfterMinutes ?? defaults.ui.dimAfterMinutes,
        defaults.ui.dimAfterMinutes,
      ),
      idleAfterSeconds: normalizeIdle(
        uiRaw.idleAfterSeconds ?? defaults.ui.idleAfterSeconds,
        defaults.ui.idleAfterSeconds,
      ),
      showFavicons: readBoolean(uiRaw.showFavicons, defaults.ui.showFavicons),
    },
    weather: {
      enabled: readBoolean(weatherRaw.enabled, defaults.weather.enabled),
      place: readPlace(weatherRaw.place, defaults.weather.place),
    },
  };
}

/** A key is 1–3 visible characters without spaces or palette delimiters. */
export function isValidKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

/** Optional accent color: #rgb, #rrggbb or #rrggbbaa. */
export function isValidLinkColor(color: string): boolean {
  return COLOR_PATTERN.test(color.trim());
}

/** Accepts http(s) URLs with a host and `mailto:` addresses. */
export function isValidLinkUrl(value: string): boolean {
  const url = value.trim();
  if (!url) return false;

  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
    if (parsed.protocol === 'mailto:') {
      return url.slice('mailto:'.length).trim().length > 0;
    }
    return false;
  } catch {
    return false;
  }
}

/** Adds the `{}` placeholder at the end when the template omits it. */
export function normalizeSearch(value: unknown): string | undefined {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return undefined;
  return text.includes('{}') ? text : `${text}{}`;
}

export function normalizeKeywords(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Generates a stable, unique id from the link name. */
export function createLinkId(name: string, existing: readonly Link[]): string {
  const base = slugify(name) || 'link';
  const used = new Set(existing.map((link) => link.id));
  if (!used.has(base)) return base;

  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

function readRawDraft(raw: unknown): LinkDraft {
  const record = isRecord(raw) ? raw : {};
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

  return {
    id: text(record.id),
    name: text(record.name),
    url: text(record.url),
    key: text(record.key),
    category: text(record.category),
    search: text(record.search),
    keywords: normalizeKeywords(record.keywords),
    featured: readBoolean(record.featured, false),
    color: text(record.color),
  };
}

interface BuildContext {
  ids: Set<string>;
  keys: Set<string>;
}

function buildLink(
  draft: LinkDraft,
  index: number,
  context: BuildContext,
): { link: Link | null; errors: LinkError[] } {
  const errors: LinkError[] = [];
  const name = draft.name.trim();
  const url = draft.url.trim();
  const key = draft.key?.trim() ?? '';
  const id = draft.id?.trim() || (name ? createLinkId(name, []) : '');

  if (!id) errors.push({ index, field: 'id', code: 'id-required' });
  else if (context.ids.has(id)) errors.push({ index, field: 'id', code: 'id-duplicate' });

  if (!name) errors.push({ index, field: 'name', code: 'name-required' });
  if (!isValidLinkUrl(url)) errors.push({ index, field: 'url', code: 'url-invalid' });

  if (key) {
    if (!isValidKey(key)) errors.push({ index, field: 'key', code: 'key-invalid' });
    else if (context.keys.has(key)) {
      errors.push({ index, field: 'key', code: 'key-duplicate' });
    }
  }

  const color = draft.color?.trim().toLowerCase() ?? '';
  if (color && !isValidLinkColor(color)) {
    errors.push({ index, field: 'color', code: 'color-invalid' });
  }

  if (errors.length > 0) return { link: null, errors };

  const category = draft.category?.trim();
  const search = normalizeSearch(draft.search);
  const keywords = normalizeKeywords(draft.keywords);
  const featured = draft.featured === true;
  const link: Link = { id, name, url };

  if (key) link.key = key;
  if (category) link.category = category;
  if (search) link.search = search;
  if (keywords.length > 0) link.keywords = keywords;
  if (featured) link.featured = true;
  if (color) link.color = color;

  return { link, errors };
}

function register(link: Link, context: BuildContext): void {
  context.ids.add(link.id);
  if (link.key) context.keys.add(link.key);
}

/**
 * Validates a complete link list. Valid links are returned sanitized even when
 * another entry fails so the editor can show every problem at once.
 */
export function validateLinks(input: unknown): LinkValidationResult {
  if (!Array.isArray(input)) {
    return {
      ok: false,
      links: [],
      errors: [{ index: -1, field: 'list', code: 'invalid-list' }],
    };
  }

  const context: BuildContext = { ids: new Set(), keys: new Set() };
  const links: Link[] = [];
  const errors: LinkError[] = [];

  input.forEach((item, index) => {
    const draft = readRawDraft(item);
    if (!draft.id) draft.id = draft.name ? createLinkId(draft.name, links) : '';

    const result = buildLink(draft, index, context);
    errors.push(...result.errors);
    if (!result.link) return;

    register(result.link, context);
    links.push(result.link);
  });

  return { ok: errors.length === 0, links, errors };
}

export interface DraftValidation {
  ok: boolean;
  link?: Link;
  errors: LinkError[];
}

/**
 * Validates a single editor draft against the links that are already stored.
 * When editing, the caller passes the remaining links so the link keeps its id
 * and key without colliding with itself.
 */
export function validateLinkDraft(
  draft: LinkDraft,
  others: readonly Link[] = [],
  fallbackId?: string,
): DraftValidation {
  const context: BuildContext = {
    ids: new Set(others.map((link) => link.id)),
    keys: new Set(others.flatMap((link) => (link.key ? [link.key] : []))),
  };

  const normalized: LinkDraft = {
    ...draft,
    id: draft.id?.trim() || fallbackId || (draft.name.trim() ? createLinkId(draft.name, others) : ''),
  };

  const result = buildLink(normalized, 0, context);
  return { ok: result.link !== null && result.errors.length === 0, link: result.link ?? undefined, errors: result.errors };
}

function isHistoryEntry(value: unknown): value is HistoryEntry {
  if (!isRecord(value)) return false;
  return (
    typeof value.query === 'string' &&
    value.query.trim().length > 0 &&
    typeof value.count === 'number' &&
    Number.isInteger(value.count) &&
    value.count > 0 &&
    typeof value.lastUsed === 'number' &&
    Number.isFinite(value.lastUsed)
  );
}

/** Returns null when the payload is not an array of history entries. */
export function normalizeHistory(value: unknown): HistoryEntry[] | null {
  if (!Array.isArray(value)) return null;
  if (!value.every(isHistoryEntry)) return null;

  return value.map((entry) => ({
    query: entry.query.trim(),
    count: Math.floor(entry.count),
    lastUsed: entry.lastUsed,
  }));
}

/** Validates a links-only export (array or `{ links }` wrapper). */
export function parseLinksImport(input: unknown): LinksImportResult {
  if (isRecord(input) && input.version !== undefined && input.version !== 1) {
    return { ok: false, error: 'version' };
  }
  const raw = Array.isArray(input) ? input : isRecord(input) ? input.links : undefined;
  const result = validateLinks(raw);
  if (!result.ok) return { ok: false, error: 'links' };
  return { ok: true, links: result.links };
}

/**
 * Validates a full export before any part of the store is written. A failure
 * leaves settings, links and history untouched.
 */
export function parseImport(input: unknown): ImportResult {
  if (!isRecord(input)) return { ok: false, error: 'shape' };
  if (input.version !== undefined && input.version !== 1) {
    return { ok: false, error: 'version' };
  }
  if (input.settings !== undefined && !isRecord(input.settings)) {
    return { ok: false, error: 'settings' };
  }

  const links = validateLinks(input.links);
  if (!links.ok) return { ok: false, error: 'links' };

  const history = normalizeHistory(input.history ?? []);
  if (history === null) return { ok: false, error: 'history' };

  const exportedAt =
    typeof input.exportedAt === 'string' && input.exportedAt.trim()
      ? input.exportedAt
      : new Date().toISOString();

  return {
    ok: true,
    data: {
      version: 1,
      exportedAt,
      settings: mergeSettings(input.settings),
      links: links.links,
      history,
    },
  };
}
