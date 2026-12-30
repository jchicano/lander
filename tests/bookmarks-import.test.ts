import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_SETTINGS, STORAGE_KEYS } from '../src/config.ts';
import type { Link, Settings } from '../src/types.ts';
import { createHistory } from '../src/palette/history.ts';
import { createStore } from '../src/settings/store.ts';
import { SettingsOverlay } from '../src/ui/settings-overlay.ts';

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
  accept = '';
  tabIndex = 0;
  min = '';
  max = '';
  step = '';
  checked = false;
  disabled = false;
  title = '';
  noValidate = false;
  maxLength = 0;
  autocomplete = '';
  spellcheck = false;
  placeholder = '';
  href = '';
  download = '';
  rel = '';
  files: Array<{ text: () => Promise<string> }> | null = null;
  style: Record<string, string> = {};
  inert = false;
  private text = '';
  private listeners = new Map<string, Array<(event: never) => void>>();
  private classes = new Set<string>();

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  get textContent(): string {
    return this.text;
  }

  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }

  readonly classList = {
    add: (...names: string[]): void => {
      for (const name of names) this.classes.add(name);
    },
    remove: (...names: string[]): void => {
      for (const name of names) this.classes.delete(name);
    },
    toggle: (name: string, force?: boolean): boolean => {
      const next = force ?? !this.classes.has(name);
      if (next) this.classes.add(name);
      else this.classes.delete(name);
      return next;
    },
    contains: (name: string): boolean => this.classes.has(name),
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

  addEventListener(type: string, listener: (event: never) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string): void {
    this.listeners.delete(type);
  }

  emit(type: string, event: Record<string, unknown> = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }

  click(): void {
    // Buttons are not clicked directly in these tests.
  }

  focus(): void {
    // Focus is irrelevant here.
  }

  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }

  contains(node: FakeElement | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = [];
    const matches = (element: FakeElement): boolean => {
      if (selector.startsWith('#')) return element.id === selector.slice(1);
      if (selector.startsWith('.')) return element.className.split(/\s+/).includes(selector.slice(1));
      return element.tagName === selector.toLowerCase();
    };
    const visit = (element: FakeElement): void => {
      for (const child of element.children) {
        if (matches(child)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
}

class FakeDocument {
  readonly body = new FakeElement('body');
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

function fakeStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

function jsonFile(payload: unknown): { text: () => Promise<string> } {
  return { text: async () => JSON.stringify(payload) };
}

test('importing bookmarks with an unknown version announces the error and keeps stored bookmarks', async () => {
  const doc = new FakeDocument();
  const storage = fakeStorage();
  const original: Link[] = [{ id: 'github', name: 'GitHub', url: 'https://github.com', key: 'g' }];
  const links = createStore<Link[]>({
    key: STORAGE_KEYS.links,
    defaultValue: original,
    storage,
  });
  const settings = createStore<Settings>({
    key: STORAGE_KEYS.settings,
    defaultValue: DEFAULT_SETTINGS,
    storage,
  });
  const history = createHistory({ storage, now: () => 1000 });
  const overlay = new SettingsOverlay({
    document: doc as unknown as Document,
    settings,
    links,
    history,
    now: () => new Date('2026-12-30T00:00:00Z'),
  });
  overlay.mount(doc.body as unknown as HTMLElement);
  overlay.open('bookmarks');

  const panel = doc.body.querySelector('#settings-panel-bookmarks');
  assert.ok(panel, 'bookmarks panel should be rendered');
  const input = panel.querySelector('input');
  assert.ok(input, 'bookmarks import input should exist');
  assert.equal(input.type, 'file');

  input.files = [
    jsonFile({
      version: 2,
      links: [{ id: 'future', name: 'Future', url: 'https://future.dev' }],
    }),
  ];
  input.emit('change');
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(links.get(), original);
  assert.equal(JSON.parse(storage.getItem(STORAGE_KEYS.links) ?? 'null'), null);
  const status = doc.body.querySelector('.settings__status');
  assert.ok(status, 'status line should exist');
  assert.match(status.textContent, /version is not supported/i);

  input.files = [
    jsonFile({
      version: 1,
      links: [{ id: 'docs', name: 'Docs', url: 'https://docs.dev' }],
    }),
  ];
  input.emit('change');
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(links.get(), [{ id: 'docs', name: 'Docs', url: 'https://docs.dev' }]);
  assert.match(status.textContent, /Bookmarks imported/i);
  overlay.destroy();
});
