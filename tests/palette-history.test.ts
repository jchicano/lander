import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_LINKS, DEFAULT_SETTINGS } from '../src/config.ts';
import { createHistory, type HistoryStorage } from '../src/palette/history.ts';
import { Palette } from '../src/palette/palette.ts';
import type { Settings } from '../src/types.ts';

/**
 * The real palette needs a DOM. These tests only exercise history rendering,
 * so a tiny element tree is enough and keeps the suite free of new deps.
 */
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
  src = '';
  readonly style = {
    setProperty: (): void => undefined,
  };
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  private text = '';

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

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    const listeners = this.listeners.get(type);
    if (!listeners) return;
    this.listeners.set(
      type,
      listeners.filter((item) => item !== listener),
    );
  }

  dispatch(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  focus(): void {
    // Focus is irrelevant for the assertions below.
  }

  blur(): void {
    // Blur is irrelevant for the assertions below.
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
  readonly documentElement = new FakeElement('html');
  activeElement: FakeElement | null = null;

  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName);
  }

  addEventListener(): void {
    // Global shortcuts are not exercised here.
  }

  removeEventListener(): void {
    // Global shortcuts are not exercised here.
  }
}

function findById(element: FakeElement, id: string): FakeElement | null {
  if (element.id === id) return element;
  for (const child of element.children) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function textOf(element: FakeElement): string {
  return [element.textContent, ...element.children.map(textOf)].filter(Boolean).join(' ');
}

function fakeStorage(): HistoryStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function quietSettings(): Settings {
  return {
    ...DEFAULT_SETTINGS,
    search: { ...DEFAULT_SETTINGS.search, suggestions: false },
  };
}

function suggestionsSettings(): Settings {
  return {
    ...DEFAULT_SETTINGS,
    search: { ...DEFAULT_SETTINGS.search, suggestions: true },
  };
}

function mountPalette(doc: FakeDocument, history: ReturnType<typeof createHistory>): Palette {
  const palette = new Palette({
    links: DEFAULT_LINKS,
    settings: quietSettings(),
    document: doc as unknown as Document,
    history,
  });
  palette.mount(doc.body as unknown as HTMLElement);
  return palette;
}

function mountSuggestionsPalette(doc: FakeDocument): Palette {
  const palette = new Palette({
    links: DEFAULT_LINKS,
    settings: suggestionsSettings(),
    document: doc as unknown as Document,
    history: createHistory({ storage: fakeStorage() }),
  });
  palette.mount(doc.body as unknown as HTMLElement);
  return palette;
}

function suggestionScripts(doc: FakeDocument): FakeElement[] {
  return doc.head.children.filter((child) => child.tagName === 'script');
}

function findByClassName(element: FakeElement, className: string): FakeElement | null {
  if (element.className.split(/\s+/).includes(className)) return element;
  for (const child of element.children) {
    const found = findByClassName(child, className);
    if (found) return found;
  }
  return null;
}

function paletteList(doc: FakeDocument): FakeElement {
  const list = findById(doc.body, 'palette-list');
  assert.ok(list, 'palette list should be mounted');
  return list;
}

test('palette renders the shared history instance used by the settings overlay', () => {
  const doc = new FakeDocument();
  const history = createHistory({ storage: fakeStorage(), now: () => 1000 });
  const palette = mountPalette(doc, history);

  history.add('react hooks');
  palette.open({ query: 'react' });
  assert.match(textOf(paletteList(doc)), /react hooks/);

  // "Clear history" in the overlay clears the very same instance.
  history.clear();
  palette.open({ query: 'react' });
  assert.doesNotMatch(textOf(paletteList(doc)), /react hooks/);
});

test('palette shows history restored and appended through the shared instance', () => {
  const doc = new FakeDocument();
  const history = createHistory({ storage: fakeStorage() });
  const palette = mountPalette(doc, history);

  history.replace([{ query: 'svelte docs', count: 1, lastUsed: 42 }]);
  palette.open({ query: 'svelte' });
  assert.match(textOf(paletteList(doc)), /svelte docs/);

  history.add('solid docs');
  palette.open({ query: 'solid' });
  assert.match(textOf(paletteList(doc)), /solid docs/);
});

test('palette does not request remote suggestions for command searches under two characters', () => {
  const doc = new FakeDocument();
  const palette = mountSuggestionsPalette(doc);

  try {
    palette.open({ query: 'g:a' });
    const openedScripts = suggestionScripts(doc).map((script) => script.src);
    assert.deepEqual(openedScripts, []);

    palette.open({ query: '' });
    const input = findByClassName(doc.body, 'palette__input');
    assert.ok(input, 'palette input should be mounted');
    input.value = 'g:a';
    input.dispatch('input');
    const typedScripts = suggestionScripts(doc).map((script) => script.src);
    assert.deepEqual(typedScripts, []);
  } finally {
    palette.destroy();
  }
});

test('palette still requests remote suggestions for g:react and normal searches', () => {
  const doc = new FakeDocument();
  const palette = mountSuggestionsPalette(doc);

  try {
    palette.open({ query: 'g:react' });
    const commandScripts = suggestionScripts(doc).map((script) => script.src);
    assert.equal(commandScripts.length, 1);
    const commandUrl = new URL(commandScripts[0] ?? '');
    assert.equal(commandUrl.origin, 'https://duckduckgo.com');
    assert.equal(commandUrl.searchParams.get('q'), 'react');

    palette.close();
    palette.open({ query: 'react' });
    const normalScripts = suggestionScripts(doc).map((script) => script.src);
    assert.equal(normalScripts.length, 1);
    const normalUrl = new URL(normalScripts[0] ?? '');
    assert.equal(normalUrl.origin, 'https://duckduckgo.com');
    assert.equal(normalUrl.searchParams.get('q'), 'react');
  } finally {
    palette.destroy();
  }
});
