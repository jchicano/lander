import type { Link, SearchEngine, SearchSettings } from '../types.ts';

export interface SearchEngineDefinition {
  readonly name: string;
  readonly url: string;
}

export type SearchEngineMap = Readonly<Record<SearchEngine, SearchEngineDefinition>>;

export interface ResolverContext {
  readonly links: readonly Link[];
  readonly engines: SearchEngineMap;
  readonly search: Pick<SearchSettings, 'engine' | 'newTab' | 'instantRedirect'>;
}

export type InvalidReason = 'invalid-url' | 'link-has-no-search' | 'invalid-path';

export type ParsedQuery =
  | { kind: 'index' }
  | { kind: 'link'; link: Link }
  | { kind: 'link-search'; link: Link; query: string }
  | { kind: 'link-path'; link: Link; path: string }
  | { kind: 'url'; url: string }
  | { kind: 'search'; query: string }
  | { kind: 'invalid'; reason: InvalidReason; link?: Link };

export interface QueryIntent {
  kind: ParsedQuery['kind'];
  /** Trimmed input, useful for history entries. */
  raw: string;
  /** Destination for Enter, or null when the input cannot be resolved. */
  redirect: string | null;
  query?: string;
  link?: Link;
  engine?: SearchEngine;
  reason?: InvalidReason;
  newTab: boolean;
  instantRedirect: boolean;
}

/** Extensions that look like a domain but are almost always file names. */
const NON_HOST_TLDS = new Set([
  'js',
  'mjs',
  'cjs',
  'ts',
  'mts',
  'cts',
  'jsx',
  'tsx',
  'json',
  'json5',
  'md',
  'mdx',
  'txt',
  'rst',
  'html',
  'htm',
  'css',
  'scss',
  'sass',
  'less',
  'py',
  'pyc',
  'rb',
  'php',
  'rs',
  'go',
  'java',
  'kt',
  'kts',
  'swift',
  'c',
  'h',
  'cpp',
  'cc',
  'hpp',
  'cs',
  'sh',
  'bash',
  'zsh',
  'fish',
  'bat',
  'ps1',
  'yml',
  'yaml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'xml',
  'svg',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'ico',
  'pdf',
  'zip',
  'tar',
  'gz',
  'rar',
  '7z',
  'mp3',
  'mp4',
  'mov',
  'avi',
  'mkv',
  'wav',
  'ogg',
  'flac',
  'exe',
  'dmg',
  'iso',
  'bin',
  'log',
  'lock',
  'env',
  'sql',
  'db',
  'csv',
  'tsv',
  'map',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
]);

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

/** Used when the configured engine is missing from the injected map. */
export const FALLBACK_ENGINE: SearchEngineDefinition = {
  name: 'Google',
  url: 'https://www.google.com/search?q={}',
};

export interface ResolvedEngine {
  key: SearchEngine;
  definition: SearchEngineDefinition;
}

/**
 * Looks up the configured engine, falling back to `google` and finally to the
 * first engine in the map so a corrupt settings value never crashes the app.
 */
export function resolveEngine(
  context: Pick<ResolverContext, 'engines' | 'search'>,
): ResolvedEngine {
  const engines = context.engines as Readonly<
    Record<string, SearchEngineDefinition | undefined>
  >;
  const configured = engines[context.search.engine];
  if (configured) return { key: context.search.engine, definition: configured };

  const google = engines.google;
  if (google) return { key: 'google', definition: google };

  const fallbackKey = Object.keys(engines).find((key) => engines[key]);
  if (fallbackKey) {
    return {
      key: fallbackKey as SearchEngine,
      definition: engines[fallbackKey] as SearchEngineDefinition,
    };
  }

  return { key: 'google', definition: FALLBACK_ENGINE };
}

function authorityOf(input: string): string {
  return input.split(/[/?#]/)[0] ?? '';
}

function isIPv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function hostnameOf(input: string): string {
  return authorityOf(input).replace(/:\d{1,5}$/, '').toLowerCase();
}

/** True for anything that should be prefixed with a scheme instead of searched. */
export function isDomainLike(input: string): boolean {
  const value = input.trim();
  if (!value || /\s/.test(value)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;

  const hostname = hostnameOf(value);
  if (!hostname) return false;
  if (hostname === 'localhost' || isIPv4(hostname)) return true;
  if (!HOSTNAME_RE.test(hostname)) return false;

  const labels = hostname.split('.');
  if (labels.length < 2) return false;

  const tld = labels[labels.length - 1] ?? '';
  return tld.length >= 2 && /^[a-z]+$/.test(tld) && !NON_HOST_TLDS.has(tld);
}

export function normalizeUrl(input: string): string {
  const host = hostnameOf(input);
  const scheme = host === 'localhost' || isIPv4(host) ? 'http' : 'https';
  return `${scheme}://${input.trim()}`;
}

function isValidHttpUrl(input: string): boolean {
  try {
    const url = new URL(input);
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

export function buildLinkSearchUrl(link: Link, query: string): string | null {
  const template = link.search;
  if (!template || !template.includes('{}')) return null;

  const filled = template.replace('{}', encodeURIComponent(query));
  if (/^https?:\/\//i.test(filled)) return filled;

  return new URL(filled.startsWith('/') ? filled : `/${filled}`, link.url).toString();
}

/**
 * Builds a URL inside the link's own host. Returns null when the path would
 * escape it (absolute scheme or foreign host), which the resolver reports as
 * an invalid command instead of silently navigating away.
 */
export function buildLinkPathUrl(link: Link, path: string): string | null {
  const clean = path.replace(/^[/\\]+/, '');
  if (!clean) return link.url;
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return null;

  const base = link.url.endsWith('/') ? link.url : `${link.url}/`;

  try {
    const resolved = new URL(clean, base);
    if (resolved.hostname !== new URL(link.url).hostname) return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

/**
 * Classifies the raw input without resolving the final redirect.
 * Keys are case-sensitive on purpose: `g` is GitHub and `G` is a web search.
 */
export function parseQuery(raw: string, links: readonly Link[]): ParsedQuery {
  const input = raw.trim();
  if (!input || input === '?') return { kind: 'index' };

  const exact = links.find((link) => link.key === input);
  if (exact) return { kind: 'link', link: exact };

  const colon = input.indexOf(':');
  if (colon > 0) {
    const key = input.slice(0, colon);
    const link = links.find((item) => item.key === key);
    if (link) {
      const query = input.slice(colon + 1).trim();
      if (!query) return { kind: 'link', link };
      if (!link.search) return { kind: 'invalid', reason: 'link-has-no-search', link };
      return { kind: 'link-search', link, query };
    }
  }

  const slash = input.indexOf('/');
  if (slash > 0) {
    const key = input.slice(0, slash);
    const link = links.find((item) => item.key === key);
    if (link) {
      const path = input.slice(slash + 1).trim();
      if (!path) return { kind: 'link', link };
      return { kind: 'link-path', link, path };
    }
  }

  if (/^https?:\/\//i.test(input)) {
    return isValidHttpUrl(input)
      ? { kind: 'url', url: input }
      : { kind: 'invalid', reason: 'invalid-url' };
  }

  if (isDomainLike(input)) return { kind: 'url', url: normalizeUrl(input) };

  return { kind: 'search', query: input };
}

/** Resolves the classified query into a redirect plus the settings flags. */
export function resolveQuery(raw: string, context: ResolverContext): QueryIntent {
  const parsed = parseQuery(raw, context.links);
  const base = {
    raw: raw.trim(),
    newTab: context.search.newTab,
    instantRedirect: context.search.instantRedirect,
  };

  switch (parsed.kind) {
    case 'index':
      return { ...base, kind: parsed.kind, redirect: null };
    case 'link':
      return { ...base, kind: parsed.kind, redirect: parsed.link.url, link: parsed.link };
    case 'link-search': {
      const redirect = buildLinkSearchUrl(parsed.link, parsed.query);
      if (redirect) {
        return {
          ...base,
          kind: parsed.kind,
          redirect,
          link: parsed.link,
          query: parsed.query,
        };
      }
      return {
        ...base,
        kind: 'invalid',
        redirect: null,
        reason: 'link-has-no-search',
        link: parsed.link,
      };
    }
    case 'link-path': {
      const redirect = buildLinkPathUrl(parsed.link, parsed.path);
      if (!redirect) {
        return {
          ...base,
          kind: 'invalid',
          redirect: null,
          reason: 'invalid-path',
          link: parsed.link,
        };
      }
      return {
        ...base,
        kind: parsed.kind,
        redirect,
        link: parsed.link,
        query: parsed.path,
      };
    }
    case 'url':
      return { ...base, kind: parsed.kind, redirect: parsed.url };
    case 'search': {
      const engine = resolveEngine(context);
      return {
        ...base,
        kind: parsed.kind,
        redirect: engine.definition.url.replace('{}', encodeURIComponent(parsed.query)),
        engine: engine.key,
        query: parsed.query,
      };
    }
    case 'invalid':
      return {
        ...base,
        kind: parsed.kind,
        redirect: null,
        reason: parsed.reason,
        link: parsed.link,
      };
  }
}

export type InitialQueryAction =
  | { type: 'none' }
  | { type: 'open'; query: string }
  | { type: 'navigate'; url: string; newTab: boolean };

/**
 * Decides what a `?q=` deep link should do on load. A deep link is an explicit
 * search intent, so it resolves and navigates immediately; the palette is only
 * opened when the input cannot produce a destination.
 */
export function planInitialQuery(
  raw: string | null | undefined,
  context: ResolverContext,
): InitialQueryAction {
  const query = raw?.trim() ?? '';
  if (!query) return { type: 'none' };

  const intent = resolveQuery(query, context);
  if (!intent.redirect) return { type: 'open', query };

  return { type: 'navigate', url: intent.redirect, newTab: intent.newTab };
}
