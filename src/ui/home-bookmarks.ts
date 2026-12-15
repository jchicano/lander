import type { Link, Settings } from '../types.ts';
import { createTranslator, type Translator } from '../settings/i18n.ts';
import { hostOf } from '../palette/links.ts';
import { createFavicon } from './favicon.ts';

export interface HomeBookmarksOptions {
  document?: Document;
  links: readonly Link[];
  settings: Settings;
  /** Opens the full searchable index from the "All bookmarks" action. */
  onOpenAll: () => void;
}

/**
 * Curated bookmark grid below the clock. The palette still indexes every
 * bookmark; this section only renders links flagged with `featured`.
 */
export class HomeBookmarks {
  readonly element: HTMLElement;

  private readonly doc: Document;
  private readonly onOpenAll: () => void;
  private links: Link[];
  private settings: Settings;
  private t: Translator;

  constructor(options: HomeBookmarksOptions) {
    this.doc = options.document ?? document;
    this.links = [...options.links];
    this.settings = options.settings;
    this.onOpenAll = options.onOpenAll;
    this.t = createTranslator(this.settings.ui.language);

    this.element = this.doc.createElement('section');
    this.element.className = 'home-bookmarks';
    this.element.id = 'bookmarks';
    this.element.setAttribute('aria-labelledby', 'bookmarks-title');

    this.render();
  }

  setLinks(links: readonly Link[]): void {
    this.links = [...links];
    this.render();
  }

  setSettings(settings: Settings): void {
    const needsRender =
      settings.ui.language !== this.settings.ui.language ||
      settings.ui.showFavicons !== this.settings.ui.showFavicons ||
      settings.search.newTab !== this.settings.search.newTab;

    this.settings = settings;
    if (!needsRender) return;

    this.t = createTranslator(settings.ui.language);
    this.render();
  }

  private render(): void {
    this.element.textContent = '';

    const inner = this.doc.createElement('div');
    inner.className = 'home-bookmarks__inner';

    const header = this.doc.createElement('header');
    header.className = 'home-bookmarks__header';

    const heading = this.doc.createElement('h2');
    heading.className = 'home-bookmarks__title';
    heading.id = 'bookmarks-title';
    heading.textContent = this.t('home.bookmarks.title');

    const all = this.doc.createElement('button');
    all.type = 'button';
    all.className = 'home-bookmarks__all';
    all.textContent = this.t('home.bookmarks.all');
    all.addEventListener('click', () => this.onOpenAll());

    header.append(heading, all);
    inner.appendChild(header);

    const featured = this.links.filter((link) => link.featured === true);
    if (featured.length === 0) {
      const empty = this.doc.createElement('p');
      empty.className = 'home-bookmarks__empty';
      empty.textContent = this.t('home.bookmarks.empty');
      inner.appendChild(empty);
    } else {
      inner.appendChild(this.createGrid(featured));
    }

    this.element.appendChild(inner);
  }

  private createGrid(links: readonly Link[]): HTMLUListElement {
    const list = this.doc.createElement('ul');
    list.className = 'home-bookmarks__grid';

    for (const link of links) {
      const item = this.doc.createElement('li');
      item.className = 'home-bookmarks__item';

      const anchor = this.doc.createElement('a');
      anchor.className = 'home-bookmarks__card';
      anchor.href = link.url;
      anchor.rel = 'noopener noreferrer';
      if (link.color) anchor.style.setProperty('--link-color', link.color);
      if (this.settings.search.newTab) anchor.target = '_blank';

      const key = this.doc.createElement('kbd');
      key.className = 'home-bookmarks__key';
      key.setAttribute('aria-hidden', 'true');

      const letter = this.doc.createElement('span');
      letter.className = 'home-bookmarks__letter';
      letter.textContent = link.key ?? link.name.slice(0, 1).toUpperCase();
      key.appendChild(letter);

      if (this.settings.ui.showFavicons) {
        const favicon = createFavicon(this.doc, link.url, 'home-bookmarks__favicon', () =>
          key.classList.add('has-favicon'),
        );
        if (favicon) key.appendChild(favicon);
      }

      const body = this.doc.createElement('span');
      body.className = 'home-bookmarks__body';

      const name = this.doc.createElement('span');
      name.className = 'home-bookmarks__name';
      name.textContent = link.name;

      const meta = this.doc.createElement('span');
      meta.className = 'home-bookmarks__meta';
      meta.textContent = [link.category?.trim(), hostOf(link.url)]
        .filter((part): part is string => Boolean(part))
        .join(' · ');

      body.append(name, meta);
      anchor.append(key, body);
      item.appendChild(anchor);
      list.appendChild(item);
    }

    return list;
  }
}
