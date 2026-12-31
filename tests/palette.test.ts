import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_LINKS,
  DEFAULT_SETTINGS,
  DEFAULT_SUGGESTIONS,
  SEARCH_ENGINES,
  STORAGE_KEYS,
} from '../src/config.ts';
import type { HistoryEntry, Link, SearchSettings } from '../src/types.ts';
import { createTranslator, formatTemplate } from '../src/settings/i18n.ts';
import {
  buildIndexSections,
  dedupeBy,
  groupByCategory,
  hostOf,
  normalizeText,
  rankLinks,
} from '../src/palette/links.ts';
import {
  buildLinkPathUrl,
  buildLinkSearchUrl,
  isDomainLike,
  normalizeUrl,
  parseQuery,
  planInitialQuery,
  resolveEngine,
  resolveQuery,
  FALLBACK_ENGINE,
  type ResolverContext,
} from '../src/palette/query-parser.ts';
import { createHistory, type HistoryStorage } from '../src/palette/history.ts';
import {
  buildSuggestionsUrl,
  defaultSuggestionsFor,
  mergeSuggestions,
  normalizeSuggestions,
  SUGGESTION_CALLBACK,
} from '../src/palette/suggestions.ts';
import { Palette } from '../src/palette/palette.ts';

function context(overrides: Partial<SearchSettings> = {}): ResolverContext {
  return {
    links: DEFAULT_LINKS,
    engines: SEARCH_ENGINES,
    search: { ...DEFAULT_SETTINGS.search, ...overrides },
  };
}

// --- Parser -----------------------------------------------------------------

test('parser maps empty input and "?" to the index', () => {
  assert.equal(resolveQuery('', context()).kind, 'index');
  assert.equal(resolveQuery('   ', context()).kind, 'index');
  assert.equal(resolveQuery('?', context()).kind, 'index');
  assert.equal(resolveQuery('?', context()).redirect, null);
});

test('parser opens an exact key', () => {
  const intent = resolveQuery('g', context());
  assert.equal(intent.kind, 'link');
  assert.equal(intent.link?.id, 'github');
  assert.equal(intent.redirect, 'https://github.com');
});

test('parser keeps shortcut keys case-sensitive', () => {
  assert.equal(resolveQuery('g', context()).redirect, 'https://github.com');
  assert.equal(
    resolveQuery('s', context()).redirect,
    'https://app.slack.com/client/T03VB9LJ0AF',
  );

  const upperG = resolveQuery('G', context());
  assert.equal(upperG.kind, 'search');
  assert.equal(upperG.redirect, 'https://www.google.com/search?q=G');

  const upperS = resolveQuery('S', context());
  assert.equal(upperS.kind, 'search');
  assert.equal(upperS.redirect, 'https://www.google.com/search?q=S');
});

test('parser searches inside a command and encodes the query', () => {
  const intent = resolveQuery('g:react hooks', context());
  assert.equal(intent.kind, 'link-search');
  assert.equal(intent.query, 'react hooks');
  assert.equal(intent.redirect, 'https://github.com/search?q=react%20hooks');
});

test('parser treats a key with an empty query as a plain link', () => {
  assert.equal(resolveQuery('g:', context()).kind, 'link');
  assert.equal(resolveQuery('g:   ', context()).kind, 'link');
  assert.equal(resolveQuery('g/', context()).kind, 'link');
});

test('parser resolves key paths', () => {
  assert.equal(resolveQuery('g/user/repo', context()).redirect, 'https://github.com/user/repo');
  assert.equal(
    resolveQuery('r/r/webdev', context()).redirect,
    'https://www.reddit.com/r/webdev',
  );
  assert.equal(
    resolveQuery('g/\\evil.com', context()).redirect,
    'https://github.com/evil.com',
  );
});

test('parser resolves full URLs and domains', () => {
  const url = resolveQuery('https://example.com/a?b=1', context());
  assert.equal(url.kind, 'url');
  assert.equal(url.redirect, 'https://example.com/a?b=1');

  assert.equal(resolveQuery('example.com/docs', context()).redirect, 'https://example.com/docs');
  assert.equal(resolveQuery('localhost:5173', context()).redirect, 'http://localhost:5173');
});

test('parser rejects commands without search and malformed URLs', () => {
  const noSearch = resolveQuery('d:chat', context());
  assert.equal(noSearch.kind, 'invalid');
  assert.equal(noSearch.reason, 'link-has-no-search');
  assert.equal(noSearch.redirect, null);

  const badUrl = resolveQuery('http://', context());
  assert.equal(badUrl.kind, 'invalid');
  assert.equal(badUrl.reason, 'invalid-url');
  assert.equal(badUrl.redirect, null);
});

test('parser falls back to the configured engine and copies its flags', () => {
  const google = resolveQuery('react hooks', context());
  assert.equal(google.kind, 'search');
  assert.equal(google.engine, 'google');
  assert.equal(google.redirect, 'https://www.google.com/search?q=react%20hooks');

  const duck = resolveQuery('react hooks', context({ engine: 'duckduckgo' }));
  assert.equal(duck.redirect, 'https://duckduckgo.com/?q=react%20hooks');

  const flagged = resolveQuery('g:react', context({ newTab: true, instantRedirect: true }));
  assert.equal(flagged.newTab, true);
  assert.equal(flagged.instantRedirect, true);
});

test('parser keeps key paths inside the link host', () => {
  const github = DEFAULT_LINKS.find((link) => link.id === 'github');
  assert.ok(github);

  assert.equal(buildLinkPathUrl(github, 'user/repo'), 'https://github.com/user/repo');
  assert.equal(buildLinkPathUrl(github, 'https://evil.com'), null);
  assert.equal(buildLinkPathUrl(github, '//evil.com/path'), 'https://github.com/evil.com/path');
  assert.equal(buildLinkPathUrl(github, 'javascript:alert(1)'), null);

  const escaped = resolveQuery('g/https://evil.com', context());
  assert.equal(escaped.kind, 'invalid');
  assert.equal(escaped.reason, 'invalid-path');
  assert.equal(escaped.redirect, null);
  assert.equal(escaped.link?.id, 'github');
});

test('missing or corrupt engines fall back safely', () => {
  const engines = { google: SEARCH_ENGINES.google } as ResolverContext['engines'];

  const intent = resolveQuery('react', {
    links: DEFAULT_LINKS,
    engines,
    search: { ...DEFAULT_SETTINGS.search, engine: 'duckduckgo' },
  });
  assert.equal(intent.kind, 'search');
  assert.equal(intent.engine, 'google');
  assert.equal(intent.redirect, 'https://www.google.com/search?q=react');

  const empty = resolveEngine({
    engines: {} as ResolverContext['engines'],
    search: DEFAULT_SETTINGS.search,
  });
  assert.deepEqual(empty, { key: 'google', definition: FALLBACK_ENGINE });
});

test('deep links navigate immediately and fall back to the palette when unresolved', () => {
  assert.deepEqual(planInitialQuery(null, context()), { type: 'none' });
  assert.deepEqual(planInitialQuery('   ', context()), { type: 'none' });

  assert.deepEqual(planInitialQuery('react', context()), {
    type: 'navigate',
    url: 'https://www.google.com/search?q=react',
    newTab: false,
  });

  assert.deepEqual(planInitialQuery('react', context({ newTab: true })), {
    type: 'navigate',
    url: 'https://www.google.com/search?q=react',
    newTab: true,
  });

  assert.deepEqual(planInitialQuery('g', context()), {
    type: 'navigate',
    url: 'https://github.com',
    newTab: false,
  });

  assert.deepEqual(planInitialQuery('?', context()), {
    type: 'open',
    query: '?',
  });
});

test('parseQuery exposes the classified shape', () => {
  assert.equal(parseQuery('', DEFAULT_LINKS).kind, 'index');
  assert.equal(parseQuery('g', DEFAULT_LINKS).kind, 'link');
  assert.equal(parseQuery('g:react', DEFAULT_LINKS).kind, 'link-search');
  assert.equal(parseQuery('g/repo', DEFAULT_LINKS).kind, 'link-path');
  assert.equal(parseQuery('react', DEFAULT_LINKS).kind, 'search');
});

test('domain detection avoids source-file false positives', () => {
  assert.equal(isDomainLike('example.com'), true);
  assert.equal(isDomainLike('sub.example.co/path'), true);
  assert.equal(isDomainLike('localhost'), true);
  assert.equal(isDomainLike('127.0.0.1:3000'), true);

  assert.equal(isDomainLike('react.js'), false);
  assert.equal(isDomainLike('node.ts'), false);
  assert.equal(isDomainLike('hello world'), false);
  assert.equal(isDomainLike('https://example.com'), false);
  assert.equal(isDomainLike('1.5'), false);

  assert.equal(resolveQuery('react.js', context()).kind, 'search');
});

test('normalizeUrl picks http for local hosts and https elsewhere', () => {
  assert.equal(normalizeUrl('example.com'), 'https://example.com');
  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeUrl('192.168.1.10:8080'), 'http://192.168.1.10:8080');
});

test('buildLinkSearchUrl rejects links without a template', () => {
  const link: Link = { id: 'x', name: 'X', url: 'https://x.dev' };
  assert.equal(buildLinkSearchUrl(link, 'query'), null);
});

// --- Ranking and grouping ---------------------------------------------------

const RANK_LINKS: Link[] = [
  {
    id: 'react',
    name: 'React Docs',
    url: 'https://react.dev',
    category: 'Work',
    keywords: ['ui', 'library'],
  },
  {
    id: 'redux',
    name: 'Redux',
    url: 'https://redux.js.org',
    category: 'Work',
    keywords: ['state'],
  },
  {
    id: 'peli',
    name: 'Película',
    url: 'https://pelicula.example',
    category: 'Media',
    keywords: ['cine'],
  },
  {
    id: 'pais',
    name: 'El País',
    url: 'https://elpais.com',
    category: 'Read',
  },
];

test('ranking is case and accent insensitive', () => {
  assert.equal(rankLinks('REACT', RANK_LINKS)[0]?.id, 'react');
  assert.equal(rankLinks('PELICULA', RANK_LINKS)[0]?.id, 'peli');
  assert.equal(normalizeText('  Película  '), 'pelicula');
});

test('normalization folds letters that NFD does not decompose', () => {
  const links: Link[] = [
    { id: 'spain', name: 'España', url: 'https://espana.example' },
    { id: 'canon', name: 'Cañón', url: 'https://canon.example' },
    { id: 'nordic', name: 'Smørrebrød', url: 'https://nordic.example' },
  ];

  assert.equal(normalizeText('España'), 'espana');
  assert.equal(normalizeText('CAÑÓN'), 'canon');
  assert.equal(normalizeText('Smørrebrød'), 'smorrebrod');

  assert.deepEqual(rankLinks('espana', links).map((link) => link.id), ['spain']);
  assert.deepEqual(rankLinks('canon', links).map((link) => link.id), ['canon']);
  assert.deepEqual(rankLinks('smorrebrod', links).map((link) => link.id), ['nordic']);
});

test('ranking matches name, keywords, host, category and key', () => {
  assert.equal(rankLinks('docs', RANK_LINKS)[0]?.id, 'react');
  assert.equal(rankLinks('state', RANK_LINKS)[0]?.id, 'redux');
  assert.equal(rankLinks('elpais.com', RANK_LINKS)[0]?.id, 'pais');
  assert.deepEqual(
    rankLinks('work', RANK_LINKS).map((link) => link.id),
    ['react', 'redux'],
  );

  const keyed: Link[] = [
    { id: 'steam', name: 'Steam', url: 'https://store.steampowered.com', key: 's' },
    { id: 'spotify', name: 'Spotify', url: 'https://open.spotify.com', key: 'S' },
  ];
  assert.deepEqual(rankLinks('S', keyed).map((link) => link.id), ['spotify', 'steam']);
});

test('ranking requires every token and keeps ties stable', () => {
  assert.deepEqual(rankLinks('react state', RANK_LINKS), []);
  assert.deepEqual(
    rankLinks('library', RANK_LINKS).map((link) => link.id),
    ['react'],
  );

  const ties: Link[] = [
    { id: 'a', name: 'Same', url: 'https://example.com/a' },
    { id: 'b', name: 'Same', url: 'https://example.com/b' },
  ];
  assert.deepEqual(rankLinks('same', ties).map((link) => link.id), ['a', 'b']);
});

test('empty or unknown queries keep the original order or drop out', () => {
  assert.deepEqual(rankLinks('', RANK_LINKS), RANK_LINKS);
  assert.deepEqual(rankLinks('zzzz', RANK_LINKS), []);
});

test('groupByCategory preserves first-seen order and fills the fallback', () => {
  const sections = groupByCategory(RANK_LINKS, 'Other');
  assert.deepEqual(sections.map((section) => section.title), ['Work', 'Media', 'Read']);

  const uncategorized: Link[] = [{ id: 'x', name: 'X', url: 'https://x.dev' }];
  assert.equal(groupByCategory(uncategorized, 'Other')[0]?.title, 'Other');
});

test('buildIndexSections groups every link by category', () => {
  const links: Link[] = [
    { id: 'a', name: 'Alpha', url: 'https://a.dev', key: 'a' },
    { id: 'b', name: 'Beta', url: 'https://b.dev', category: 'Work' },
    { id: 'c', name: 'Gamma', url: 'https://c.dev' },
  ];

  const sections = buildIndexSections(links, { fallbackCategory: 'Other' });
  const ids = sections.flatMap((section) => section.links.map((link) => link.id));

  assert.deepEqual(ids.sort(), ['a', 'b', 'c']);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(sections.some((section) => section.title === 'Work'));
  assert.ok(sections.some((section) => section.title === 'Other'));
});

test('dedupeBy ignores case and accents', () => {
  assert.deepEqual(
    dedupeBy(['React', 'react', 'Vue', 'Película', 'pelicula'], (value) => value),
    ['React', 'Vue', 'Película'],
  );
});

test('hostOf strips the www prefix and tolerates invalid URLs', () => {
  assert.equal(hostOf('https://www.github.com/lander'), 'github.com');
  assert.equal(hostOf('not a url'), '');
});

// --- History ----------------------------------------------------------------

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

test('history dedupes case-insensitively and orders by recency', () => {
  let clock = 1000;
  const storage = fakeStorage();
  const history = createHistory({ storage, now: () => clock });

  history.add('react');
  clock = 2000;
  history.add('vue');
  clock = 3000;
  history.add('React');

  const entries = history.list();
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.query, 'React');
  assert.equal(entries[0]?.count, 2);
  assert.equal(entries[1]?.query, 'vue');
  assert.match(storage.getItem(STORAGE_KEYS.history) ?? '', /React/);
});

test('history enforces its limit and prunes the stored list', () => {
  let clock = 0;
  const storage = fakeStorage();
  const history = createHistory({ storage, limit: 2, now: () => (clock += 1) });

  history.add('a');
  history.add('b');
  history.add('c');

  assert.deepEqual(
    history.list().map((entry) => entry.query),
    ['c', 'b'],
  );

  const persisted = JSON.parse(storage.getItem(STORAGE_KEYS.history) ?? '[]') as HistoryEntry[];
  assert.deepEqual(
    persisted.map((entry) => entry.query),
    ['c', 'b'],
  );
});

test('history ignores empty entries, trims text and returns copies', () => {
  const history = createHistory({ storage: fakeStorage(), now: () => 1 });

  history.add('   ');
  history.add('  react  ');
  assert.deepEqual(
    history.list().map((entry) => entry.query),
    ['react'],
  );

  const entries = history.list();
  const first = entries[0];
  assert.ok(first);
  first.count = 99;
  assert.equal(history.list()[0]?.count, 1);
});

test('history reloads valid entries and ignores corrupt storage', () => {
  const storage = fakeStorage({
    [STORAGE_KEYS.history]: JSON.stringify([
      { query: 'react', count: 2, lastUsed: 10 },
      { query: '   ', count: 1, lastUsed: 20 },
      { query: 'broken' },
    ]),
  });

  assert.deepEqual(
    createHistory({ storage }).list().map((entry) => entry.query),
    ['react'],
  );

  const corrupt = fakeStorage({ [STORAGE_KEYS.history]: '{not json' });
  assert.deepEqual(createHistory({ storage: corrupt }).list(), []);
});

test('history keeps working in memory when storage throws', () => {
  const broken: HistoryStorage = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('blocked');
    },
  };

  const history = createHistory({ storage: broken, now: () => 1 });
  assert.doesNotThrow(() => history.add('react'));
  assert.equal(history.list()[0]?.query, 'react');

  history.clear();
  assert.deepEqual(history.list(), []);
});

// --- Suggestions ------------------------------------------------------------

test('suggestion URL uses the fixed DuckDuckGo JSONP callback', () => {
  const url = new URL(buildSuggestionsUrl('react & hooks'));

  assert.equal(url.origin, 'https://duckduckgo.com');
  assert.equal(url.pathname, '/ac/');
  assert.equal(url.searchParams.get('q'), 'react & hooks');
  assert.equal(url.searchParams.get('callback'), SUGGESTION_CALLBACK);
  assert.equal(url.searchParams.get('callback'), 'autocompleteCallback');
  assert.equal(url.searchParams.get('type'), 'list');
});

test('normalizeSuggestions reads both payload shapes, dedupes and caps', () => {
  assert.deepEqual(
    normalizeSuggestions([{ phrase: 'react' }, 'React', 'vue', '', 42], 4),
    ['react', 'vue'],
  );
  assert.deepEqual(normalizeSuggestions({ suggestions: ['a', 'b'] }, 1), ['a']);
  assert.deepEqual(
    normalizeSuggestions(['react', ['react native', 'react router', 'React']], 2),
    ['react native', 'react router'],
  );
  assert.deepEqual(normalizeSuggestions(null, 4), []);
});

test('mergeSuggestions puts defaults first and applies the limit', () => {
  assert.deepEqual(
    mergeSuggestions(['react', 'vue'], ['React', 'angular'], 3),
    ['react', 'vue', 'angular'],
  );
  assert.deepEqual(mergeSuggestions([], ['a', 'b', 'c'], 2), ['a', 'b']);
});

test('defaultSuggestionsFor uses the first character as the shortcut', () => {
  assert.deepEqual(defaultSuggestionsFor('g', DEFAULT_SUGGESTIONS), DEFAULT_SUGGESTIONS.g);
  assert.deepEqual(defaultSuggestionsFor('gi', DEFAULT_SUGGESTIONS), ['gist.github.com']);
  assert.deepEqual(defaultSuggestionsFor('g/', DEFAULT_SUGGESTIONS), [
    'g/trending',
    'g/issues',
    'g/pulls',
  ]);
  assert.deepEqual(defaultSuggestionsFor('S', DEFAULT_SUGGESTIONS), []);
  assert.deepEqual(defaultSuggestionsFor('', DEFAULT_SUGGESTIONS), []);
});

// --- Palette ----------------------------------------------------------------

class FakeElement {
  tagName: string;
  children: FakeElement[] = [];
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  parent: FakeElement | null = null;
  className = '';
  id = '';
  hidden = false;
  value = '';
  type = '';
  placeholder = '';
  autocomplete = '';
  spellcheck = true;
  scrollTop = 0;
  style = { setProperty: (): void => undefined };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  src = '';
  async = false;
  private text = '';
  private listeners = new Map<string, Array<(event: never) => void>>();

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  get textContent(): string {
    return this.text;
  }

  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }

  readonly classList = {
    add: (): void => undefined,
    remove: (): void => undefined,
    toggle: (): void => undefined,
    contains: (): boolean => false,
  };

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) this.appendChild(node);
  }

  appendChild(node: FakeElement): FakeElement {
    node.parent = this;
    this.children.push(node);
    if (node.tagName === 'script') {
      queueMicrotask(() => node.onload?.());
    }
    return node;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(): void {
    // Not needed for the assertions below.
  }

  emit(type: string, event: Record<string, unknown>): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }

  focus(): void {
    // Focus is irrelevant for the assertions below.
  }

  blur(): void {
    // Focus is irrelevant for the assertions below.
  }

  setSelectionRange(): void {
    // Caret placement is irrelevant for the assertions below.
  }

  scrollIntoView(): void {
    // Scrolling is irrelevant for the assertions below.
  }

  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const match = /^\[data-([\w-]+)\]$/.exec(selector);
    if (!match) return [];

    const attribute = match[1] ?? '';
    const key = attribute.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    const found: FakeElement[] = [];
    const visit = (element: FakeElement): void => {
      for (const child of element.children) {
        if (child.dataset[key] !== undefined) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
}

class FakeDocument {
  readonly body = new FakeElement('body');
  readonly head = new FakeElement('head');
  activeElement: FakeElement | null = null;
  private listeners = new Map<string, Array<(event: never) => void>>();

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName);
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(): void {
    // Not needed for the assertions below.
  }

  emit(type: string, event: Record<string, unknown>): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }
}

function textOf(element: FakeElement): string {
  return [element.textContent, ...element.children.map(textOf)].filter(Boolean).join(' ');
}

function findById(element: FakeElement, id: string): FakeElement | null {
  if (element.id === id) return element;
  for (const child of element.children) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function openPalette(doc: FakeDocument, query: string) {
  const assigned: string[] = [];
  const win = {
    location: { assign: (url: string) => assigned.push(url) },
    open: (): void => undefined,
    matchMedia: () => ({ matches: false }),
  };
  const palette = new Palette({
    links: DEFAULT_LINKS,
    settings: DEFAULT_SETTINGS,
    document: doc as unknown as Document,
    window: win as unknown as Window,
  });
  palette.mount(doc.body as unknown as HTMLElement);
  palette.open({ query });
  const list = findById(doc.body, 'palette-list');
  assert.ok(list, 'palette list should be mounted');
  const input = list.parent?.children
    .flatMap(function collect(element): FakeElement[] {
      return [element, ...element.children.flatMap(collect)];
    })
    .find((element) => element.className === 'palette__input');
  assert.ok(input, 'palette input should be mounted');
  return { palette, list, input, assigned };
}

test('palette prioritizes an exact bookmark shortcut over suggestions', () => {
  const doc = new FakeDocument();
  const { list, input, assigned } = openPalette(doc, 'g');
  const options = list.querySelectorAll('[data-row-index]');
  assert.ok(options.length > 0, 'palette should render options');
  const selected = options.find((option) => option.attributes.get('aria-selected') === 'true');
  assert.ok(selected, 'first option should be selected');
  assert.match(textOf(selected), /GitHub/);
  assert.doesNotMatch(textOf(selected), /gist\.github\.com/);

  input.emit('keydown', {
    key: 'Enter',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    preventDefault: () => undefined,
  });
  assert.deepEqual(assigned, ['https://github.com']);
});

test('palette opens an exact shortcut immediately when instantRedirect is enabled', () => {
  const doc = new FakeDocument();
  const assigned: string[] = [];
  const win = {
    location: { assign: (url: string) => assigned.push(url) },
    open: (): void => undefined,
    matchMedia: () => ({ matches: false }),
  };
  const settings = {
    ...DEFAULT_SETTINGS,
    search: { ...DEFAULT_SETTINGS.search, instantRedirect: true },
  };
  const palette = new Palette({
    links: DEFAULT_LINKS,
    settings,
    document: doc as unknown as Document,
    window: win as unknown as Window,
  });
  palette.mount(doc.body as unknown as HTMLElement);

  doc.emit('keydown', {
    key: 'g',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    defaultPrevented: false,
    target: null,
    preventDefault: () => undefined,
  });

  assert.deepEqual(assigned, ['https://github.com']);
});

test('palette keeps suggestions for path shortcuts and normal searches', async () => {
  const pathDoc = new FakeDocument();
  const { list: pathList } = openPalette(pathDoc, 'g/');
  assert.match(textOf(pathList), /trending/);

  const searchDoc = new FakeDocument();
  const { list: searchList } = openPalette(searchDoc, 'gi');
  assert.match(textOf(searchList), /gist\.github\.com/);
  await new Promise((resolve) => setTimeout(resolve, 0));
});

// --- Paste -----------------------------------------------------------------

function findByClassName(element: FakeElement | null, className: string): FakeElement | null {
  if (!element) return null;
  if (element.className === className) return element;
  for (const child of element.children) {
    const found = findByClassName(child, className);
    if (found) return found;
  }
  return null;
}

function pasteEvent(target: unknown, text: string | null): Record<string, unknown> {
  const event: Record<string, unknown> = {
    target,
    defaultPrevented: false,
    isComposing: false,
    clipboardData:
      text === null
        ? null
        : { getData: (type: string) => (type === 'text/plain' || type === 'text' ? text : '') },
  };
  event.preventDefault = () => {
    event.defaultPrevented = true;
  };
  return event;
}

function mountPalette(doc: FakeDocument) {
  const win = {
    location: { assign: () => undefined },
    open: () => undefined,
    matchMedia: () => ({ matches: false }),
  };
  const palette = new Palette({
    links: DEFAULT_LINKS,
    settings: DEFAULT_SETTINGS,
    document: doc as unknown as Document,
    window: win as unknown as Window,
  });
  palette.mount(doc.body as unknown as HTMLElement);
  return palette;
}

test('palette opens on a paste with no editable target', () => {
  const doc = new FakeDocument();
  mountPalette(doc);
  assert.ok(findByClassName(doc.body, 'palette'), 'the palette root is mounted');
  const root = findByClassName(doc.body, 'palette');
  assert.equal(root?.hidden, true, 'the palette starts closed');
  doc.emit('paste', pasteEvent(doc.body, 'react'));
  const openRoot = findByClassName(doc.body, 'palette');
  assert.equal(openRoot?.hidden, false, 'the palette should be open after the paste');
  const input = findByClassName(doc.body, 'palette__input');
  assert.ok(input, 'the search input is mounted');
  assert.equal(input?.value, 'react', 'the pasted text should be the query');
});

test('a paste with an input target does not open the palette', () => {
  const doc = new FakeDocument();
  mountPalette(doc);
  const input = findByClassName(doc.body, 'palette__input');
  assert.ok(input, 'the search input is mounted');
  const event = pasteEvent(input, 'react');
  doc.emit('paste', event);
  assert.equal(event.defaultPrevented, false, 'the default paste must be kept');
  const root = findByClassName(doc.body, 'palette');
  assert.equal(root?.hidden, true, 'the palette should stay closed');
});

// --- i18n -------------------------------------------------------------------

test('translator interpolates values and keeps unknown placeholders', () => {
  const es = createTranslator('es');
  const en = createTranslator('en');

  assert.equal(
    es('palette.search', { query: 'react', engine: 'Google' }),
    'Buscar «react» en Google',
  );
  assert.equal(
    en('palette.search', { query: 'react', engine: 'Google' }),
    'Search “react” on Google',
  );
  assert.equal(formatTemplate('{a} {b}', { a: 'x' }), 'x {b}');
});
