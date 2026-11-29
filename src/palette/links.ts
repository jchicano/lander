import type { Link } from '../types.ts';

export interface LinkSection {
  title: string;
  links: Link[];
}

/**
 * Letters that NFD does not decompose, folded after diacritic removal so
 * `España` matches `espana` and `smørrebrød` matches `smorrebrod`.
 */
const LIGATURES: Readonly<Record<string, string>> = {
  ñ: 'n',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  ß: 'ss',
  đ: 'd',
  ð: 'd',
  ł: 'l',
  þ: 'th',
};

/** Lowercases and strips diacritics so `Película` matches `pelicula`. */
export function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[ñæœøßđðłþ]/g, (letter) => LIGATURES[letter] ?? letter)
    .trim();
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function dedupeBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const result: T[] = [];

  for (const item of items) {
    const key = normalizeText(keyOf(item));
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }

  return result;
}

const FIELD_WEIGHTS = {
  name: 6,
  key: 5,
  host: 4,
  keywords: 3,
  category: 3,
  url: 2,
} as const;

function fieldScore(haystack: string, needle: string): number {
  if (!haystack) return 0;
  if (haystack === needle) return 100;
  if (haystack.startsWith(needle)) return 70;
  if (haystack.includes(needle)) return 40;
  return 0;
}

function scoreLink(link: Link, tokens: readonly string[], rawQuery: string): number {
  const fields: Array<readonly [string, number]> = [
    [normalizeText(link.name), FIELD_WEIGHTS.name],
    [normalizeText(link.key ?? ''), FIELD_WEIGHTS.key],
    [normalizeText(hostOf(link.url)), FIELD_WEIGHTS.host],
    [normalizeText(link.url), FIELD_WEIGHTS.url],
    [normalizeText(link.category ?? ''), FIELD_WEIGHTS.category],
  ];

  for (const keyword of link.keywords ?? []) {
    fields.push([normalizeText(keyword), FIELD_WEIGHTS.keywords]);
  }

  let total = link.key && link.key === rawQuery ? 1000 : 0;

  for (const token of tokens) {
    let best = 0;
    for (const [haystack, weight] of fields) {
      best = Math.max(best, fieldScore(haystack, token) * weight);
    }
    if (best === 0) return 0;
    total += best;
  }

  return total;
}

/** Case/accent-insensitive ranking; keeps the original order for ties. */
export function rankLinks(query: string, links: readonly Link[]): Link[] {
  const tokens = normalizeText(query).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [...links];

  const rawQuery = query.trim();

  return links
    .map((link, index) => ({ link, index, score: scoreLink(link, tokens, rawQuery) }))
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((candidate) => candidate.link);
}

export function groupByCategory(
  links: readonly Link[],
  fallbackCategory: string,
): LinkSection[] {
  const sections = new Map<string, Link[]>();

  for (const link of links) {
    const category = link.category?.trim();
    const title = category ? category : fallbackCategory;
    const bucket = sections.get(title);
    if (bucket) bucket.push(link);
    else sections.set(title, [link]);
  }

  return [...sections].map(([title, entries]) => ({ title, links: entries }));
}

export interface IndexSectionOptions {
  fallbackCategory: string;
}

/**
 * Index view: every link is grouped by category, with its shortcut key shown
 * on the row. This mirrors tilde's help index instead of hiding the list
 * behind a separate shortcut section.
 */
export function buildIndexSections(
  links: readonly Link[],
  options: IndexSectionOptions,
): LinkSection[] {
  return groupByCategory(links, options.fallbackCategory);
}
