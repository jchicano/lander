import { DEFAULT_SUGGESTIONS, SEARCH_ENGINES } from '../config.ts';
import type { Link, Settings } from '../types.ts';
import { createTranslator, type MessageKey, type Translator } from '../settings/i18n.ts';
import { isElement, isHtmlElement } from '../ui/dom.ts';
import { createFavicon } from '../ui/favicon.ts';
import { createHistory, HISTORY_LIMIT, type QueryHistory } from './history.ts';
import {
  buildIndexSections,
  groupByCategory,
  hostOf,
  normalizeText,
  rankLinks,
} from './links.ts';
import { resolveEngine, resolveQuery, type QueryIntent, type ResolverContext } from './query-parser.ts';
import {
  createSuggestionLoader,
  defaultSuggestionsFor,
  mergeSuggestions,
  type SuggestionLoader,
} from './suggestions.ts';

type RowKind = 'link' | 'command' | 'search' | 'history' | 'suggestion';

interface PaletteRow {
  /** Stable identity used to keep the selection across re-renders. */
  key: string;
  kind: RowKind;
  title: string;
  subtitle: string;
  icon: string;
  redirect: string;
  newTab: boolean;
  kbd?: string;
  color?: string;
  /** Bookmark URL used to request its favicon when the setting is enabled. */
  siteUrl?: string;
  /** Query recorded in the history when this row is executed. */
  history?: string;
  /** Substring highlighted in the title (live search suggestions). */
  match?: string;
}

interface PaletteSection {
  title: string | null;
  rows: PaletteRow[];
  /** Suggestions are rendered as the list directly under the input. */
  area?: 'suggestions';
}

export interface PaletteOptions {
  links: readonly Link[];
  settings: Settings;
  document?: Document;
  window?: Window;
  background?: HTMLElement;
  /** Shared query history. Falls back to a private instance for standalone use. */
  history?: QueryHistory;
  /** Called when the palette opens or closes. */
  onOpenChange?: (open: boolean) => void;
}

function pastedText(event: ClipboardEvent): string {
  const data = event.clipboardData;
  if (!data) return '';
  try {
    return data.getData('text/plain') || data.getData('text');
  } catch {
    return '';
  }
}

function displayUrl(url: string): string {
  return url.replace(/^https?:\/\//i, '');
}

function iconFor(link: Link): string {
  return link.key ?? link.name.slice(0, 1).toUpperCase();
}

function closestOption(target: EventTarget | null): HTMLElement | null {
  if (isElement(target)) {
    return target.closest<HTMLElement>('[data-row-index]');
  }
  return null;
}

function isEditableTarget(target: EventTarget | null): boolean {
  // Duck-typed on purpose: the same check must also see test doubles, and any
  // element-like target with one of these tags is an editable field.
  if (!target) return false;
  const element = target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!element) return false;
  if (element.isContentEditable) return true;
  const tagName = element.tagName?.toUpperCase();
  return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT';
}

export class Palette {
  private readonly doc: Document;
  private readonly win: Window | null;
  private links: readonly Link[];
  private settings: Settings;
  private t: Translator;
  private readonly history: QueryHistory;
  private suggestions: SuggestionLoader;
  private readonly background: HTMLElement | null;
  private readonly onOpenChange?: (open: boolean) => void;
  private readonly root: HTMLDivElement;
  private readonly panel: HTMLDivElement;
  private readonly input: HTMLInputElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly list: HTMLDivElement;
  private readonly footerLabels: Array<{ element: HTMLSpanElement; key: MessageKey }> = [];

  private rows: PaletteRow[] = [];
  private selected = -1;
  private isOpen = false;
  private suppressed = false;
  private remoteSuggestions: string[] = [];
  private previousFocus: HTMLElement | null = null;
  private suggestionToken = 0;

  constructor(options: PaletteOptions) {
    this.doc = options.document ?? document;
    this.win = options.window ?? (typeof window === 'undefined' ? null : window);
    this.links = options.links;
    this.settings = options.settings;
    this.t = createTranslator(this.settings.ui.language);
    this.history = options.history ?? createHistory({ limit: HISTORY_LIMIT });
    this.background = options.background ?? null;
    this.onOpenChange = options.onOpenChange;
    this.suggestions = createSuggestionLoader({
      enabled: this.settings.search.suggestions,
      limit: this.settings.search.suggestionsLimit,
      document: this.doc,
    });

    this.root = this.doc.createElement('div');
    this.root.className = 'palette';
    this.root.hidden = true;
    this.root.addEventListener('pointerdown', this.onBackdropPointerDown);

    this.panel = this.doc.createElement('div');
    this.panel.className = 'palette__panel';
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-modal', 'true');
    this.panel.setAttribute('aria-label', this.t('palette.label'));
    this.panel.addEventListener('pointerdown', this.onPanelPointerDown);
    this.panel.addEventListener('mousedown', this.onPanelPointerDown);

    const field = this.doc.createElement('div');
    field.className = 'palette__field';

    const prompt = this.doc.createElement('span');
    prompt.className = 'palette__prompt';
    prompt.setAttribute('aria-hidden', 'true');
    prompt.textContent = '›';

    this.input = this.doc.createElement('input');
    this.input.type = 'text';
    this.input.className = 'palette__input';
    this.input.placeholder = this.t('palette.placeholder');
    this.input.setAttribute('aria-label', this.t('palette.input'));
    this.input.autocomplete = 'off';
    this.input.spellcheck = false;
    this.input.setAttribute('role', 'combobox');
    this.input.setAttribute('aria-expanded', 'false');
    this.input.setAttribute('aria-autocomplete', 'list');
    this.input.setAttribute('aria-haspopup', 'listbox');
    this.input.setAttribute('aria-controls', 'palette-list');
    this.input.setAttribute('enterkeyhint', 'go');
    this.input.addEventListener('input', this.onInput);
    this.input.addEventListener('keydown', this.onInputKeydown);

    const esc = this.doc.createElement('button');
    esc.type = 'button';
    esc.className = 'palette__esc';
    esc.setAttribute('aria-label', this.t('settings.close'));
    esc.textContent = 'esc';
    esc.addEventListener('click', () => this.close());
    this.closeButton = esc;

    field.append(prompt, this.input, esc);

    this.list = this.doc.createElement('div');
    this.list.className = 'palette__list';
    this.list.id = 'palette-list';
    this.list.setAttribute('role', 'listbox');
    this.list.setAttribute('aria-label', this.t('palette.results'));
    this.list.addEventListener('mousemove', this.onListMouseMove);
    this.list.addEventListener('mousedown', this.onListMouseDown);
    this.list.addEventListener('click', this.onListClick);

    const footer = this.doc.createElement('div');
    footer.className = 'palette__footer';
    footer.setAttribute('aria-hidden', 'true');

    const hints: ReadonlyArray<{ keys: string; label: MessageKey }> = [
      { keys: '↑↓', label: 'palette.hint.navigate' },
      { keys: '↵', label: 'palette.hint.open' },
      { keys: 'Ctrl/⌘ ↵', label: 'palette.hint.newTab' },
    ];

    for (const hint of hints) {
      const item = this.doc.createElement('span');
      item.className = 'palette__hint';

      const kbd = this.doc.createElement('kbd');
      kbd.className = 'palette__kbd';
      kbd.textContent = hint.keys;

      const label = this.doc.createElement('span');
      label.textContent = this.t(hint.label);
      this.footerLabels.push({ element: label, key: hint.label });

      item.append(kbd, label);
      footer.appendChild(item);
    }

    this.panel.append(field, this.list, footer);
    this.root.appendChild(this.panel);

    this.win?.visualViewport?.addEventListener('resize', this.onViewportChange);
    this.win?.visualViewport?.addEventListener('scroll', this.onViewportChange);
    this.doc.addEventListener('keydown', this.onGlobalKeydown, true);
    this.doc.addEventListener('paste', this.onGlobalPaste, true);
  }

  mount(parent?: HTMLElement): void {
    (parent ?? this.doc.body).appendChild(this.root);
  }

  /** Replaces the link list, e.g. after the bookmarks editor persists. */
  setLinks(links: readonly Link[]): void {
    this.links = [...links];
    if (this.isOpen) this.render();
  }

  /** Applies settings changes and refreshes translated labels when needed. */
  setSettings(settings: Settings): void {
    const languageChanged = settings.ui.language !== this.settings.ui.language;
    const suggestionsChanged =
      settings.search.suggestions !== this.settings.search.suggestions ||
      settings.search.suggestionsLimit !== this.settings.search.suggestionsLimit;

    this.settings = settings;

    if (suggestionsChanged) {
      this.suggestions.dispose();
      this.suggestions = createSuggestionLoader({
        enabled: settings.search.suggestions,
        limit: settings.search.suggestionsLimit,
        document: this.doc,
      });
      this.remoteSuggestions = [];
    }

    if (languageChanged) {
      this.t = createTranslator(settings.ui.language);
      this.panel.setAttribute('aria-label', this.t('palette.label'));
      this.list.setAttribute('aria-label', this.t('palette.results'));
      this.input.placeholder = this.t('palette.placeholder');
      this.input.setAttribute('aria-label', this.t('palette.input'));
      this.closeButton.setAttribute('aria-label', this.t('settings.close'));
      for (const label of this.footerLabels) {
        label.element.textContent = this.t(label.key);
      }
    }

    if (this.isOpen) this.render();
  }

  /** Prevents the palette from opening while another modal owns the page. */
  setSuppressed(suppressed: boolean): void {
    this.suppressed = suppressed;
    if (suppressed) this.close();
  }

  destroy(): void {
    this.win?.visualViewport?.removeEventListener('resize', this.onViewportChange);
    this.win?.visualViewport?.removeEventListener('scroll', this.onViewportChange);
    this.doc.removeEventListener('keydown', this.onGlobalKeydown, true);
    this.root.removeEventListener('pointerdown', this.onBackdropPointerDown);
    this.panel.removeEventListener('pointerdown', this.onPanelPointerDown);
    this.panel.removeEventListener('mousedown', this.onPanelPointerDown);
    this.input.removeEventListener('input', this.onInput);
    this.input.removeEventListener('keydown', this.onInputKeydown);
    this.list.removeEventListener('mousemove', this.onListMouseMove);
    this.list.removeEventListener('mousedown', this.onListMouseDown);
    this.list.removeEventListener('click', this.onListClick);
    this.suggestionToken += 1;
    this.suggestions.dispose();
    this.rows = [];
    this.selected = -1;
    this.isOpen = false;
    this.previousFocus = null;
    this.setBackgroundInert(false);
    this.root.remove();
  }

  open(options: { query?: string; index?: boolean; focus?: boolean } = {}): void {
    const value = options.index ? '' : (options.query ?? '');

    if (this.isOpen) {
      this.setQuery(value);
      return;
    }

    // On touch devices, focusing the search field when the index opens pops
    // the keyboard over most of the bookmark list. Keep the list visible and
    // let the user tap the field when they actually want to search.
    const focus = options.focus ?? !(options.index === true && this.isTouchInput());

    const active = this.doc.activeElement;
    this.previousFocus = isHtmlElement(active) && active !== this.doc.body ? active : null;
    this.isOpen = true;
    this.root.hidden = false;
    this.setBackgroundInert(true);
    this.input.value = value;
    this.remoteSuggestions = [];
    this.render();
    this.syncViewport();

    if (focus) {
      this.input.focus({ preventScroll: true });
      this.moveCaretToEnd();
    }

    this.onOpenChange?.(true);
    if (this.maybeInstantRedirect(value.trim())) return;
    this.requestSuggestions(value.trim());
  }

  close(): void {
    if (!this.isOpen) return;

    this.isOpen = false;
    this.root.hidden = true;
    this.selected = -1;
    this.suggestionToken += 1;
    this.suggestions.dispose();
    this.setBackgroundInert(false);

    const target = this.previousFocus;
    this.previousFocus = null;
    if (target && target.isConnected) {
      target.focus({ preventScroll: true });
    } else {
      this.input.blur();
    }
    this.onOpenChange?.(false);
  }

  /** True for finger-first devices, where autofocusing shows the keyboard. */
  private isTouchInput(): boolean {
    const query = this.win?.matchMedia?.('(pointer: coarse)');
    return query?.matches === true;
  }

  /**
   * Fits the panel inside the visual viewport. On iOS the layout viewport does
   * not shrink when the keyboard opens, so without this the list stays behind
   * the keyboard.
   */
  private syncViewport(): void {
    const viewport = this.win?.visualViewport;
    if (!viewport) return;

    this.root.style.setProperty('--palette-vvh', `${viewport.height}px`);
    this.root.style.setProperty('--palette-vv-top', `${viewport.offsetTop}px`);
  }

  private readonly onViewportChange = (): void => {
    this.syncViewport();
  };

  private setBackgroundInert(inert: boolean): void {
    if (!this.background) return;
    this.background.inert = inert;
    if (inert) {
      this.background.setAttribute('aria-hidden', 'true');
    } else {
      this.background.removeAttribute('aria-hidden');
    }
  }

  private moveCaretToEnd(): void {
    const end = this.input.value.length;
    this.input.setSelectionRange(end, end);
  }

  private setQuery(value: string): void {
    this.input.value = value;
    this.remoteSuggestions = [];
    this.suggestionToken += 1;
    this.suggestions.dispose();
    this.render();
    this.input.focus({ preventScroll: true });
    this.moveCaretToEnd();
    if (this.maybeInstantRedirect(value.trim())) return;
    this.requestSuggestions(value.trim());
  }

  private readonly onGlobalKeydown = (event: KeyboardEvent): void => {
    if (this.suppressed || this.isOpen || event.defaultPrevented || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if ([...event.key].length !== 1) return;
    // Space is printable but opening the palette with it is not useful; `~` is
    // reserved for the settings panel in the next phase.
    if (event.key === ' ' || event.key === '~') return;
    if (isEditableTarget(event.target)) return;

    event.preventDefault();
    if (event.key === '?') this.open({ index: true });
    else this.open({ query: event.key });
  };

  /**
   * A paste with no editable target (nothing focused in a field) is taken over:
   * the search bar opens with the pasted text as its query. A paste whose
   * target is an input, textarea or contenteditable is left to the browser.
   */
  private readonly onGlobalPaste = (event: ClipboardEvent): void => {
    if (this.suppressed || event.defaultPrevented) return;
    if (isEditableTarget(event.target)) return;
    const text = pastedText(event);
    if (!text) return;
    const query = text.trim();
    if (!query) return;

    event.preventDefault();
    if (this.isOpen) {
      this.setQuery(query);
    } else {
      this.open({ query });
    }
  };

  private readonly onInput = (): void => {
    this.remoteSuggestions = [];
    this.suggestionToken += 1;
    this.suggestions.dispose();
    this.render();
    this.list.scrollTop = 0;

    const query = this.input.value.trim();
    if (this.maybeInstantRedirect(query)) return;
    this.requestSuggestions(query);
  };

  private readonly onInputKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;

    if (event.ctrlKey && !event.metaKey && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === 'n') {
        event.preventDefault();
        this.move(1);
        return;
      }
      if (key === 'p') {
        event.preventDefault();
        this.move(-1);
        return;
      }
    }

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        this.move(1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        this.move(-1);
        break;
      case 'Tab':
        event.preventDefault();
        this.move(event.shiftKey ? -1 : 1);
        break;
      case 'Home':
        event.preventDefault();
        this.select(0);
        break;
      case 'End':
        event.preventDefault();
        this.select(this.rows.length - 1);
        break;
      case 'PageUp':
        event.preventDefault();
        this.page(-1);
        break;
      case 'PageDown':
        event.preventDefault();
        this.page(1);
        break;
      case 'Enter':
        event.preventDefault();
        this.executeSelected(event.ctrlKey || event.metaKey);
        break;
      case 'Escape':
        event.preventDefault();
        this.handleEscape();
        break;
      default:
        break;
    }
  };

  private readonly onBackdropPointerDown = (event: PointerEvent): void => {
    if (event.target === this.root) this.close();
  };

  /**
   * Keeps the input focused when the user clicks any non-option part of the
   * panel (group titles, list gaps, empty state, prompt or kbd). Otherwise the
   * default mousedown blurs the input while the palette stays open, leaving the
   * global keydown handler inert until the input is focused again.
   */
  private readonly onPanelPointerDown = (event: Event): void => {
    if (event.target === this.input || !this.isOpen) return;
    // Tapping the panel on a phone should not summon the keyboard. The field
    // itself still focuses natively, and desktop keeps its mouse behaviour.
    if (this.isTouchInput()) return;

    event.preventDefault();
    this.input.focus({ preventScroll: true });
  };

  private readonly onListMouseMove = (event: MouseEvent): void => {
    const option = closestOption(event.target);
    if (!option) return;

    const index = Number(option.dataset.rowIndex);
    if (Number.isInteger(index) && index !== this.selected) this.select(index);
  };

  private readonly onListMouseDown = (event: MouseEvent): void => {
    if (closestOption(event.target)) event.preventDefault();
  };

  private readonly onListClick = (event: MouseEvent): void => {
    const option = closestOption(event.target);
    if (!option) return;

    const index = Number(option.dataset.rowIndex);
    if (!Number.isInteger(index)) return;

    this.select(index, false);
    this.execute(index, event.ctrlKey || event.metaKey);
  };

  private handleEscape(): void {
    if (this.input.value.trim().length > 0) {
      this.input.value = '';
      this.remoteSuggestions = [];
      this.suggestionToken += 1;
      this.suggestions.dispose();
      this.render();
      this.input.focus({ preventScroll: true });
      return;
    }

    this.close();
  }

  /**
   * Follows an exact shortcut key immediately, matching tilde's
   * `instantRedirect`. URLs and partial domains always wait for Enter so
   * typing does not navigate mid-keystroke. The option is off by default.
   */
  private maybeInstantRedirect(query: string): boolean {
    if (!this.settings.search.instantRedirect || !query) return false;

    const intent = resolveQuery(query, this.context());
    if (intent.kind === 'link' && intent.redirect) {
      this.navigate(intent.redirect, intent.newTab);
      return true;
    }

    return false;
  }

  private requestSuggestions(query: string): void {
    if (!this.settings.search.suggestions) return;

    const intent = resolveQuery(query, this.context());
    let search: string | null = null;
    let prefix = '';

    if (intent.kind === 'search' && intent.query) {
      search = intent.query;
    } else if (intent.kind === 'link-search' && intent.link?.key && intent.query) {
      // Keep the command prefix so selecting a suggestion performs the same
      // in-site search instead of a plain web search.
      search = intent.query;
      prefix = `${intent.link.key}:`;
    }

    if (search === null || search.replace(/\s+/g, '').length < 2) return;

    const token = ++this.suggestionToken;
    void this.suggestions.load(search).then((values) => {
      if (!this.isOpen || token !== this.suggestionToken) return;
      if (this.input.value.trim() !== query) return;

      this.remoteSuggestions = prefix
        ? values.map((value) => `${prefix}${value}`)
        : values;
      this.render();
    });
  }

  private executeSelected(forceNewTab = false): void {
    const row = this.rows[this.selected];
    if (row) {
      this.executeRow(row, forceNewTab);
      return;
    }

    this.commit(resolveQuery(this.input.value, this.context()), forceNewTab);
  }

  private execute(index: number, forceNewTab = false): void {
    const row = this.rows[index];
    if (row) this.executeRow(row, forceNewTab);
  }

  private executeRow(row: PaletteRow, forceNewTab = false): void {
    if (row.history) this.history.add(row.history);
    this.navigate(row.redirect, forceNewTab || row.newTab);
  }

  private commit(intent: QueryIntent, forceNewTab = false): void {
    if (!intent.redirect) return;

    if (intent.kind === 'search' || intent.kind === 'link-search' || intent.kind === 'link-path') {
      if (intent.raw) this.history.add(intent.raw);
    }

    this.navigate(intent.redirect, forceNewTab || intent.newTab);
  }

  private navigate(url: string, newTab: boolean): void {
    this.close();

    if (newTab) {
      this.win?.open(url, '_blank', 'noopener,noreferrer');
      return;
    }

    this.win?.location.assign(url);
  }

  private context(): ResolverContext {
    return {
      links: this.links,
      engines: SEARCH_ENGINES,
      search: this.settings.search,
    };
  }

  private render(): void {
    const previousKey = this.rows[this.selected]?.key;
    const sections = this.dedupeSections(this.buildSections());

    this.rows = sections.flatMap((section) => section.rows);
    this.renderSections(sections);
    this.selected = -1;
    this.input.removeAttribute('aria-activedescendant');
    this.input.setAttribute('aria-expanded', this.rows.length > 0 ? 'true' : 'false');

    if (this.rows.length === 0) return;

    const found = previousKey
      ? this.rows.findIndex((row) => row.key === previousKey)
      : -1;
    this.select(found >= 0 ? found : 0);
  }

  private buildSections(): PaletteSection[] {
    const raw = this.input.value;
    const trimmed = raw.trim();

    if (!trimmed || trimmed === '?') {
      return buildIndexSections(this.links, {
        fallbackCategory: this.t('palette.other'),
      }).map((section) => ({
        title: section.title,
        rows: section.links.map((link) => this.linkRow(link)),
      }));
    }

    const intent = resolveQuery(raw, this.context());
    const sections: PaletteSection[] = [];

    // An exact bookmark shortcut (e.g. `g`) must keep the bookmark itself as
    // the first, selected row so Enter opens it instead of a suggestion.
    const exactShortcut = this.links.some((link) => link.key === trimmed);

    // Live search suggestions sit first so they form the dropdown directly
    // below the input, while the bookmark index stays available underneath.
    const suggestions = exactShortcut ? [] : this.suggestionRows(trimmed);
    if (suggestions.length > 0) {
      sections.push({
        title: this.t('palette.suggestions'),
        rows: suggestions,
        area: 'suggestions',
      });
    }

    const actions: PaletteRow[] = [];

    if (intent.kind === 'link-path' && intent.link && intent.redirect) {
      actions.push(this.pathRow(intent.link, intent.redirect, intent.query ?? ''));
    }
    if (intent.kind === 'link-search' && intent.link && intent.redirect && intent.query) {
      actions.push(this.commandRow(intent.link, intent.redirect, intent.query));
    }
    if (actions.length > 0) sections.push({ title: null, rows: actions });

    const ranked = rankLinks(trimmed, this.links);
    for (const group of groupByCategory(ranked, this.t('palette.other'))) {
      sections.push({
        title: group.title,
        rows: group.links.map((link) => this.linkRow(link)),
      });
    }

    const recent = this.historyRows(trimmed);
    if (recent.length > 0) {
      sections.push({ title: this.t('palette.recent'), rows: recent });
    }

    const search = this.searchRow(trimmed, intent);
    if (search) sections.push({ title: null, rows: [search] });

    return sections;
  }

  private historyRows(query: string): PaletteRow[] {
    const needle = normalizeText(query);
    const rows: PaletteRow[] = [];

    for (const entry of this.history.list(3)) {
      const text = normalizeText(entry.query);
      if (text === needle || !text.includes(needle)) continue;

      const intent = resolveQuery(entry.query, this.context());
      if (!intent.redirect) continue;

      rows.push({
        key: normalizeText(intent.redirect),
        kind: 'history',
        title: entry.query,
        subtitle: this.describeIntent(intent),
        icon: '↺',
        redirect: intent.redirect,
        newTab: intent.newTab,
        history: intent.kind === 'url' ? undefined : entry.query,
      });
    }

    return rows;
  }

  private suggestionRows(query: string): PaletteRow[] {
    const defaults = defaultSuggestionsFor(query, DEFAULT_SUGGESTIONS);
    const merged = mergeSuggestions(
      defaults,
      this.remoteSuggestions,
      this.settings.search.suggestionsLimit,
    );
    const needle = normalizeText(query);
    const rows: PaletteRow[] = [];

    for (const value of merged) {
      if (!value || normalizeText(value) === needle) continue;

      const intent = resolveQuery(value, this.context());
      if (!intent.redirect) continue;

      const link = intent.link;
      rows.push({
        key: normalizeText(intent.redirect),
        kind: 'suggestion',
        title: value,
        subtitle: this.describeIntent(intent),
        icon: link ? iconFor(link) : '→',
        redirect: intent.redirect,
        newTab: intent.newTab,
        color: link?.color,
        siteUrl: link?.url,
        history: intent.kind === 'url' || intent.kind === 'link' ? undefined : value,
        match: query,
      });
    }

    return rows;
  }

  private searchRow(query: string, intent: QueryIntent): PaletteRow | null {
    if (!query) return null;
    if (
      intent.kind === 'url' ||
      intent.kind === 'link' ||
      intent.kind === 'link-path' ||
      intent.kind === 'link-search'
    ) {
      return null;
    }

    const engine = resolveEngine(this.context()).definition;
    const redirect =
      intent.kind === 'search' && intent.redirect
        ? intent.redirect
        : engine.url.replace('{}', encodeURIComponent(query));

    return {
      key: normalizeText(redirect),
      kind: 'search',
      title: this.t('palette.search', { query, engine: engine.name }),
      subtitle: hostOf(redirect) || engine.name,
      icon: '⌕',
      redirect,
      newTab: this.settings.search.newTab,
      history: query,
    };
  }

  private describeIntent(intent: QueryIntent): string {
    if (intent.kind === 'url' && intent.redirect) return hostOf(intent.redirect);
    if (intent.link) return intent.link.name;
    if (intent.kind === 'search') {
      return resolveEngine(this.context()).definition.name;
    }
    return intent.redirect ? hostOf(intent.redirect) : '';
  }

  private linkRow(link: Link): PaletteRow {
    const host = hostOf(link.url);
    const subtitle = link.category ? `${link.category} · ${host}` : host;

    return {
      key: normalizeText(link.url),
      kind: 'link',
      title: link.name,
      subtitle,
      icon: iconFor(link),
      redirect: link.url,
      newTab: this.settings.search.newTab,
      kbd: link.key,
      color: link.color,
      siteUrl: link.url,
    };
  }

  private pathRow(link: Link, redirect: string, path: string): PaletteRow {
    return {
      key: normalizeText(redirect),
      kind: 'link',
      title: link.name,
      subtitle: displayUrl(redirect),
      icon: iconFor(link),
      redirect,
      newTab: this.settings.search.newTab,
      kbd: link.key,
      color: link.color,
      siteUrl: link.url,
      history: link.key ? `${link.key}/${path}` : path,
    };
  }

  private commandRow(link: Link, redirect: string, query: string): PaletteRow {
    return {
      key: normalizeText(redirect),
      kind: 'command',
      title: this.t('palette.searchIn', { query, name: link.name }),
      subtitle: displayUrl(redirect),
      icon: iconFor(link),
      redirect,
      newTab: this.settings.search.newTab,
      color: link.color,
      siteUrl: link.url,
      history: link.key ? `${link.key}:${query}` : query,
    };
  }

  private dedupeSections(sections: PaletteSection[]): PaletteSection[] {
    const seen = new Set<string>();
    const result: PaletteSection[] = [];

    for (const section of sections) {
      const rows = section.rows.filter((row) => {
        if (seen.has(row.key)) return false;
        seen.add(row.key);
        return true;
      });
      if (rows.length > 0) {
        result.push({ title: section.title, rows, area: section.area });
      }
    }

    return result;
  }

  private renderSections(sections: PaletteSection[]): void {
    this.list.textContent = '';
    let index = 0;
    let groupIndex = 0;

    for (const section of sections) {
      if (section.rows.length === 0) continue;

      const group = this.doc.createElement('div');
      group.className = 'palette__group';
      if (section.area === 'suggestions') {
        group.classList.add('palette__group--suggestions');
      }

      if (section.title) {
        const title = this.doc.createElement('div');
        title.className = 'palette__group-title';
        title.id = `palette-group-${groupIndex++}`;
        title.textContent = section.title;
        group.setAttribute('role', 'group');
        group.setAttribute('aria-labelledby', title.id);
        group.appendChild(title);
      }

      for (const row of section.rows) {
        group.appendChild(this.createOption(row, index));
        index += 1;
      }

      this.list.appendChild(group);
    }

    if (index === 0) {
      const empty = this.doc.createElement('p');
      empty.className = 'palette__empty';
      empty.textContent = this.t('palette.empty');
      this.list.appendChild(empty);
    }
  }

  /** Splits a suggestion into plain and matched spans without innerHTML. */
  private appendHighlighted(element: HTMLElement, text: string, query: string): void {
    const needle = query.trim().toLowerCase();
    const at = needle ? text.toLowerCase().indexOf(needle) : -1;

    if (at < 0) {
      element.textContent = text;
      return;
    }

    element.textContent = '';

    const before = this.doc.createElement('span');
    before.textContent = text.slice(0, at);

    const match = this.doc.createElement('span');
    match.className = 'palette__match';
    match.textContent = text.slice(at, at + needle.length);

    const after = this.doc.createElement('span');
    after.textContent = text.slice(at + needle.length);

    element.append(before, match, after);
  }

  private createOption(row: PaletteRow, index: number): HTMLElement {
    const option = this.doc.createElement('div');
    option.className = 'palette__option';
    option.id = `palette-option-${index}`;
    option.dataset.rowIndex = String(index);
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    if (row.color) option.style.setProperty('--row-color', row.color);

    const icon = this.doc.createElement('span');
    icon.className = 'palette__icon';
    icon.setAttribute('aria-hidden', 'true');

    const letter = this.doc.createElement('span');
    letter.className = 'palette__letter';
    letter.textContent = row.icon;
    icon.appendChild(letter);

    if (row.siteUrl && this.settings.ui.showFavicons) {
      const favicon = createFavicon(this.doc, row.siteUrl, 'palette__favicon', () =>
        icon.classList.add('has-favicon'),
      );
      if (favicon) icon.appendChild(favicon);
    }

    const body = this.doc.createElement('span');
    body.className = 'palette__body';

    const title = this.doc.createElement('span');
    title.className = 'palette__title';
    if (row.match) this.appendHighlighted(title, row.title, row.match);
    else title.textContent = row.title;
    body.appendChild(title);

    if (row.subtitle) {
      const subtitle = this.doc.createElement('span');
      subtitle.className = 'palette__subtitle';
      subtitle.textContent = row.subtitle;
      body.appendChild(subtitle);
    }

    option.append(icon, body);

    if (row.kbd) {
      const kbd = this.doc.createElement('kbd');
      kbd.className = 'palette__kbd';
      kbd.textContent = row.kbd;
      option.appendChild(kbd);
    }

    return option;
  }

  private select(index: number, scroll = true): void {
    if (index < 0 || index >= this.rows.length) return;

    this.selected = index;
    const options = this.list.querySelectorAll<HTMLElement>('[data-row-index]');
    let active: HTMLElement | null = null;

    for (const option of options) {
      const isSelected = Number(option.dataset.rowIndex) === index;
      option.classList.toggle('is-selected', isSelected);
      option.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      if (isSelected) active = option;
    }

    if (!active) return;

    this.input.setAttribute('aria-activedescendant', active.id);
    if (scroll) active.scrollIntoView({ block: 'nearest' });
  }

  private move(delta: number): void {
    const count = this.rows.length;
    if (count === 0) return;

    const current = this.selected < 0 ? 0 : this.selected;
    this.select((current + delta + count) % count);
  }

  private page(direction: -1 | 1): void {
    if (this.rows.length === 0) return;

    const current = this.selected < 0 ? 0 : this.selected;
    const next = Math.min(this.rows.length - 1, Math.max(0, current + direction * 5));
    this.select(next);
  }
}
