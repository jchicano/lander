import type { LanderExport, Link, Settings } from '../types.ts';
import { DEFAULT_SETTINGS, SEARCH_ENGINES } from '../config.ts';
import {
  createTranslator,
  type MessageKey,
  type Translator,
} from '../settings/i18n.ts';
import type { Store } from '../settings/store.ts';
import {
  clamp,
  DIM_OPTIONS,
  IDLE_OPTIONS,
  parseImport,
  parseLinksImport,
  type ImportErrorCode,
} from '../settings/validate.ts';
import type { QueryHistory } from '../palette/history.ts';
import { BookmarksEditor } from './bookmarks-editor.ts';
import { isHtmlElement } from './dom.ts';
import { handleFocusTrap, restoreFocus } from './focus.ts';

export type SettingsTab = 'clock' | 'search' | 'appearance' | 'bookmarks' | 'data';

export interface SettingsOverlayOptions {
  document?: Document;
  settings: Store<Settings>;
  links: Store<Link[]>;
  history: QueryHistory;
  background?: HTMLElement | null;
  onOpenChange?: (open: boolean) => void;
  now?: () => Date;
  fallbackFocus?: HTMLElement | null;
}

const TAB_IDS: readonly SettingsTab[] = ['clock', 'search', 'appearance', 'bookmarks', 'data'];

const TAB_LABELS: Record<SettingsTab, MessageKey> = {
  clock: 'settings.tab.clock',
  search: 'settings.tab.search',
  appearance: 'settings.tab.appearance',
  bookmarks: 'settings.tab.bookmarks',
  data: 'settings.tab.data',
};

const IMPORT_MESSAGES: Record<ImportErrorCode, MessageKey> = {
  json: 'error.import.json',
  shape: 'error.import.shape',
  version: 'error.import.version',
  settings: 'error.import.settings',
  links: 'error.import.links',
  history: 'error.import.history',
};

export class SettingsOverlay {
  private readonly doc: Document;
  private readonly settingsStore: Store<Settings>;
  private readonly linksStore: Store<Link[]>;
  private readonly history: QueryHistory;
  private readonly background: HTMLElement | null;
  private readonly onOpenChange?: (open: boolean) => void;
  private readonly now: () => Date;
  private readonly fallbackFocus: HTMLElement | null;

  private readonly root: HTMLDivElement;
  private readonly sheet: HTMLDivElement;
  private readonly heading: HTMLHeadingElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly tabsEl: HTMLDivElement;
  private readonly bodyEl: HTMLDivElement;
  private readonly statusEl: HTMLParagraphElement;

  private t: Translator;
  private currentSettings: Settings;
  private currentLinks: Link[];
  private activeTab: SettingsTab = 'clock';
  private isOpen = false;
  private previousFocus: HTMLElement | null = null;
  private batching = false;
  private skipEditorRefresh = false;
  private editor: BookmarksEditor | null = null;
  private tabButtons = new Map<SettingsTab, HTMLButtonElement>();
  private panels = new Map<SettingsTab, HTMLElement>();
  private syncers: Array<(settings: Settings) => void> = [];
  private armed: { button: HTMLButtonElement; label: string } | null = null;
  private armedTimer: ReturnType<typeof setTimeout> | undefined;
  private statusTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: SettingsOverlayOptions) {
    this.doc = options.document ?? document;
    this.settingsStore = options.settings;
    this.linksStore = options.links;
    this.history = options.history;
    this.background = options.background ?? null;
    this.onOpenChange = options.onOpenChange;
    this.now = options.now ?? (() => new Date());
    this.fallbackFocus = options.fallbackFocus ?? null;
    this.currentSettings = options.settings.get();
    this.currentLinks = options.links.get();
    this.t = createTranslator(this.currentSettings.ui.language);

    this.root = this.doc.createElement('div');
    this.root.className = 'settings';
    this.root.hidden = true;
    this.root.addEventListener('pointerdown', this.onBackdropPointerDown);

    this.sheet = this.doc.createElement('div');
    this.sheet.className = 'settings__sheet';
    this.sheet.setAttribute('role', 'dialog');
    this.sheet.setAttribute('aria-modal', 'true');
    this.sheet.setAttribute('aria-labelledby', 'settings-title');
    this.sheet.tabIndex = -1;

    const header = this.doc.createElement('header');
    header.className = 'settings__header';

    this.heading = this.doc.createElement('h2');
    this.heading.className = 'settings__title';
    this.heading.id = 'settings-title';

    this.closeButton = this.doc.createElement('button');
    this.closeButton.type = 'button';
    this.closeButton.className = 'settings__close';
    this.closeButton.textContent = '×';
    this.closeButton.addEventListener('click', () => this.close());

    header.append(this.heading, this.closeButton);

    this.tabsEl = this.doc.createElement('div');
    this.tabsEl.className = 'settings__tabs';
    this.tabsEl.setAttribute('role', 'tablist');
    this.tabsEl.addEventListener('keydown', this.onTabsKeydown);

    this.bodyEl = this.doc.createElement('div');
    this.bodyEl.className = 'settings__body';

    this.statusEl = this.doc.createElement('p');
    this.statusEl.className = 'settings__status';
    this.statusEl.setAttribute('role', 'status');
    this.statusEl.setAttribute('aria-live', 'polite');

    this.sheet.append(header, this.tabsEl, this.bodyEl, this.statusEl);
    this.root.appendChild(this.sheet);
  }

  mount(parent?: HTMLElement): void {
    (parent ?? this.doc.body).appendChild(this.root);
  }

  destroy(): void {
    this.disarm();
    this.editor?.destroy();
    if (this.statusTimer !== undefined) clearTimeout(this.statusTimer);
    this.doc.removeEventListener('keydown', this.onDocumentKeydown, true);
    this.root.removeEventListener('pointerdown', this.onBackdropPointerDown);
    this.tabsEl.removeEventListener('keydown', this.onTabsKeydown);
    this.setBackgroundInert(false);
    this.root.remove();
  }

  open(tab?: SettingsTab): void {
    if (this.isOpen) {
      if (tab) this.selectTab(tab, true);
      return;
    }

    const active = this.doc.activeElement;
    this.previousFocus = isHtmlElement(active) && active !== this.doc.body ? active : null;
    this.isOpen = true;
    this.currentSettings = this.settingsStore.get();
    this.currentLinks = this.linksStore.get();
    this.render();
    this.root.hidden = false;
    this.setBackgroundInert(true);
    this.doc.addEventListener('keydown', this.onDocumentKeydown, true);
    if (tab) this.activeTab = tab;
    this.selectTab(this.activeTab, true);
    this.onOpenChange?.(true);
  }

  close(): void {
    if (!this.isOpen) return;

    this.isOpen = false;
    this.root.hidden = true;
    this.disarm();
    this.doc.removeEventListener('keydown', this.onDocumentKeydown, true);
    this.setBackgroundInert(false);
    this.onOpenChange?.(false);

    const target = this.previousFocus;
    this.previousFocus = null;
    restoreFocus(target ?? this.fallbackFocus);
  }

  toggle(): void {
    if (this.isOpen) this.close();
    else this.open();
  }

  get opened(): boolean {
    return this.isOpen;
  }

  onSettingsChanged(next: Settings): void {
    const languageChanged = next.ui.language !== this.currentSettings.ui.language;
    this.currentSettings = next;

    if (this.batching) return;
    if (languageChanged) {
      // Keep an in-progress bookmark form (mode + draft) when only the language changes.
      this.render(true);
      if (this.isOpen) this.focusActiveTab();
      return;
    }
    this.syncControls(next);
  }

  onLinksChanged(next: Link[]): void {
    this.currentLinks = next;
    if (this.batching || this.skipEditorRefresh) return;
    this.editor?.setLinks(next);
  }

  private setBackgroundInert(inert: boolean): void {
    if (!this.background) return;
    this.background.inert = inert;
    if (inert) {
      this.background.setAttribute('aria-hidden', 'true');
    } else {
      this.background.removeAttribute('aria-hidden');
    }
  }

  private readonly onBackdropPointerDown = (event: PointerEvent): void => {
    if (event.target === this.root) this.close();
  };

  private readonly onDocumentKeydown = (event: KeyboardEvent): void => {
    if (!this.isOpen) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      this.close();
      return;
    }

    if (event.key === 'Tab') {
      handleFocusTrap(this.sheet, event);
    }
  };

  private readonly onTabsKeydown = (event: KeyboardEvent): void => {
    const currentIndex = TAB_IDS.indexOf(this.activeTab);
    let nextIndex: number | null = null;

    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % TAB_IDS.length;
    else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + TAB_IDS.length) % TAB_IDS.length;
    } else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = TAB_IDS.length - 1;

    if (nextIndex === null) return;
    const next = TAB_IDS[nextIndex];
    if (!next) return;
    event.preventDefault();
    this.selectTab(next, true);
  };

  private selectTab(tab: SettingsTab, focus = false): void {
    this.activeTab = tab;

    for (const id of TAB_IDS) {
      const button = this.tabButtons.get(id);
      const panel = this.panels.get(id);
      const selected = id === tab;

      if (button) {
        button.setAttribute('aria-selected', selected ? 'true' : 'false');
        button.tabIndex = selected ? 0 : -1;
        button.classList.toggle('is-active', selected);
      }
      if (panel) panel.hidden = !selected;
    }

    if (focus) this.focusActiveTab();
  }

  private focusActiveTab(): void {
    this.tabButtons.get(this.activeTab)?.focus({ preventScroll: true });
  }

  private render(preserveEditor = false): void {
    const hadFocus = this.isOpen && this.sheet.contains(this.doc.activeElement);
    const editorState = preserveEditor ? (this.editor?.snapshot() ?? null) : null;
    this.disarm();
    this.t = createTranslator(this.currentSettings.ui.language);
    this.tabButtons.clear();
    this.panels.clear();
    this.syncers = [];
    this.editor?.destroy();
    this.editor = null;

    this.heading.textContent = this.t('settings.title');
    this.closeButton.setAttribute('aria-label', this.t('settings.close'));
    this.closeButton.title = this.t('settings.close');
    this.tabsEl.setAttribute('aria-label', this.t('settings.tabs'));
    this.tabsEl.textContent = '';
    this.bodyEl.textContent = '';
    this.statusEl.textContent = '';

    for (const id of TAB_IDS) {
      const button = this.doc.createElement('button');
      button.type = 'button';
      button.className = 'settings__tab';
      button.id = `settings-tab-${id}`;
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-controls', `settings-panel-${id}`);
      button.textContent = this.t(TAB_LABELS[id]);
      button.addEventListener('click', () => this.selectTab(id, true));
      this.tabButtons.set(id, button);
      this.tabsEl.appendChild(button);

      const panel = this.doc.createElement('section');
      panel.className = 'settings__panel';
      panel.id = `settings-panel-${id}`;
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', `settings-tab-${id}`);
      panel.tabIndex = 0;
      this.panels.set(id, panel);
      this.bodyEl.appendChild(panel);
    }

    const clockPanel = this.panels.get('clock');
    if (clockPanel) this.renderClockPanel(clockPanel);

    const searchPanel = this.panels.get('search');
    if (searchPanel) this.renderSearchPanel(searchPanel);

    const appearancePanel = this.panels.get('appearance');
    if (appearancePanel) this.renderAppearancePanel(appearancePanel);

    const bookmarksPanel = this.panels.get('bookmarks');
    if (bookmarksPanel) this.renderBookmarksPanel(bookmarksPanel);

    const dataPanel = this.panels.get('data');
    if (dataPanel) this.renderDataPanel(dataPanel);

    const editor = this.editor as BookmarksEditor | null;
    if (editorState && editor) editor.restore(editorState);

    this.selectTab(this.activeTab);
    if (hadFocus) this.focusActiveTab();
  }

  private syncControls(settings: Settings): void {
    for (const syncer of this.syncers) syncer(settings);
  }

  private field(labelKey: MessageKey): { label: HTMLLabelElement; text: HTMLSpanElement } {
    const label = this.doc.createElement('label');
    label.className = 'settings__field';

    const text = this.doc.createElement('span');
    text.className = 'settings__field-label';
    text.textContent = this.t(labelKey);
    label.appendChild(text);

    return { label, text };
  }

  private selectField(
    labelKey: MessageKey,
    options: ReadonlyArray<{ value: string; label: string }>,
    current: string,
    onChange: (value: string) => void,
    syncValue: (settings: Settings) => string,
  ): HTMLLabelElement {
    const { label } = this.field(labelKey);
    const select = this.doc.createElement('select');
    select.className = 'settings__select';

    for (const option of options) {
      const element = this.doc.createElement('option');
      element.value = option.value;
      element.textContent = option.label;
      select.appendChild(element);
    }

    select.value = current;
    select.addEventListener('change', () => onChange(select.value));
    label.appendChild(select);
    this.syncers.push((settings) => {
      select.value = syncValue(settings);
    });

    return label;
  }

  private textField(
    labelKey: MessageKey,
    current: string,
    onChange: (value: string) => void,
    syncValue: (settings: Settings) => string,
  ): HTMLLabelElement {
    const { label } = this.field(labelKey);
    const input = this.doc.createElement('input');
    input.type = 'text';
    input.className = 'settings__input';
    input.value = current;
    input.maxLength = 80;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.addEventListener('change', () => onChange(input.value));

    label.appendChild(input);
    this.syncers.push((settings) => {
      input.value = syncValue(settings);
    });

    return label;
  }

  private switchField(
    labelKey: MessageKey,
    checked: boolean,
    onChange: (checked: boolean) => void,
    syncValue: (settings: Settings) => boolean,
  ): HTMLLabelElement {
    const label = this.doc.createElement('label');
    label.className = 'settings__switch';

    const input = this.doc.createElement('input');
    input.type = 'checkbox';
    input.className = 'settings__switch-input';
    input.checked = checked;
    input.addEventListener('change', () => onChange(input.checked));

    const text = this.doc.createElement('span');
    text.className = 'settings__switch-label';
    text.textContent = this.t(labelKey);

    label.append(input, text);
    this.syncers.push((settings) => {
      input.checked = syncValue(settings);
    });

    return label;
  }

  private rangeField(
    labelKey: MessageKey,
    config: { min: number; max: number; step: number; value: number },
    onChange: (value: number) => void,
    format: (value: number) => string,
  ): HTMLLabelElement {
    const { label } = this.field(labelKey);
    label.classList.add('settings__field--range');

    const control = this.doc.createElement('span');
    control.className = 'settings__range';

    const input = this.doc.createElement('input');
    input.type = 'range';
    input.className = 'settings__range-input';
    input.min = String(config.min);
    input.max = String(config.max);
    input.step = String(config.step);
    input.value = String(config.value);
    input.addEventListener('input', () => onChange(Number(input.value)));

    const output = this.doc.createElement('output');
    output.className = 'settings__range-value';
    output.textContent = format(config.value);

    control.append(input, output);
    label.appendChild(control);

    return label;
  }

  private updateClock(patch: Partial<Settings['clock']>): void {
    this.settingsStore.update((settings) => ({
      ...settings,
      clock: { ...settings.clock, ...patch },
    }));
  }

  private updateSearch(patch: Partial<Settings['search']>): void {
    this.settingsStore.update((settings) => ({
      ...settings,
      search: { ...settings.search, ...patch },
    }));
  }

  private updateUi(patch: Partial<Settings['ui']>): void {
    this.settingsStore.update((settings) => ({
      ...settings,
      ui: { ...settings.ui, ...patch },
    }));
  }

  private updateWeather(patch: Partial<Settings['weather']>): void {
    this.settingsStore.update((settings) => ({
      ...settings,
      weather: {
        ...settings.weather,
        ...patch,
        ...(patch.place !== undefined
          ? { place: patch.place.trim() || DEFAULT_SETTINGS.weather.place }
          : {}),
      },
    }));
  }

  private renderClockPanel(panel: HTMLElement): void {
    const clock = this.currentSettings.clock;

    const format = this.selectField(
      'clock.format',
      [
        { value: '12', label: this.t('clock.format.12') },
        { value: '24', label: this.t('clock.format.24') },
      ],
      String(clock.format),
      (value) => this.updateClock({ format: value === '12' ? 12 : 24 }),
      (settings) => String(settings.clock.format),
    );
    panel.appendChild(format);

    const toggles: Array<{
      key: MessageKey;
      value: boolean;
      patch: (checked: boolean) => Partial<Settings['clock']>;
      sync: (settings: Settings) => boolean;
    }> = [
      {
        key: 'clock.seconds',
        value: clock.seconds,
        patch: (checked) => ({ seconds: checked }),
        sync: (settings) => settings.clock.seconds,
      },
      {
        key: 'clock.date',
        value: clock.date,
        patch: (checked) => ({ date: checked }),
        sync: (settings) => settings.clock.date,
      },
      {
        key: 'clock.flaps',
        value: clock.flaps,
        patch: (checked) => ({ flaps: checked }),
        sync: (settings) => settings.clock.flaps,
      },
      {
        key: 'clock.cascade',
        value: clock.cascade,
        patch: (checked) => ({ cascade: checked }),
        sync: (settings) => settings.clock.cascade,
      },
      {
        key: 'clock.sound',
        value: clock.sound,
        patch: (checked) => ({ sound: checked }),
        sync: (settings) => settings.clock.sound,
      },
    ];

    const toggleGroup = this.doc.createElement('div');
    toggleGroup.className = 'settings__group';
    for (const toggle of toggles) {
      toggleGroup.appendChild(
        this.switchField(toggle.key, toggle.value, (checked) => {
          this.updateClock(toggle.patch(checked));
        }, toggle.sync),
      );
    }
    panel.appendChild(toggleGroup);

    const volume = this.rangeField(
      'clock.volume',
      { min: 0, max: 100, step: 1, value: Math.round(clock.volume * 100) },
      (value) => {
        this.updateClock({ volume: clamp(value / 100, 0, 1) });
        const output = volume.querySelector<HTMLOutputElement>('.settings__range-value');
        if (output) output.textContent = `${Math.round(value)}%`;
      },
      (value) => `${Math.round(value)}%`,
    );
    const volumeInput = volume.querySelector<HTMLInputElement>('input');
    const volumeOutput = volume.querySelector<HTMLOutputElement>('output');
    panel.appendChild(volume);
    if (volumeInput && volumeOutput) {
      this.syncers.push((settings) => {
        const value = Math.round(settings.clock.volume * 100);
        volumeInput.value = String(value);
        volumeOutput.textContent = `${value}%`;
      });
    }

    const scale = this.rangeField(
      'clock.scale',
      { min: 0.7, max: 1.25, step: 0.05, value: clock.scale },
      (value) => {
        this.updateClock({ scale: clamp(value, 0.7, 1.25) });
        const output = scale.querySelector<HTMLOutputElement>('.settings__range-value');
        if (output) output.textContent = `${value.toFixed(2)}×`;
      },
      (value) => `${value.toFixed(2)}×`,
    );
    const scaleInput = scale.querySelector<HTMLInputElement>('input');
    const scaleOutput = scale.querySelector<HTMLOutputElement>('output');
    panel.appendChild(scale);
    if (scaleInput && scaleOutput) {
      this.syncers.push((settings) => {
        scaleInput.value = String(settings.clock.scale);
        scaleOutput.textContent = `${settings.clock.scale.toFixed(2)}×`;
      });
    }

    const scaleHint = this.doc.createElement('p');
    scaleHint.className = 'settings__hint';
    scaleHint.textContent = this.t('clock.scaleHint');
    panel.appendChild(scaleHint);
  }

  private renderSearchPanel(panel: HTMLElement): void {
    const search = this.currentSettings.search;

    const engines = Object.entries(SEARCH_ENGINES).map(([value, engine]) => ({
      value,
      label: engine.name,
    }));

    panel.appendChild(
      this.selectField(
        'search.engine',
        engines,
        search.engine,
        (value) =>
          this.updateSearch({
            engine: value === 'duckduckgo' ? 'duckduckgo' : 'google',
          }),
        (settings) => settings.search.engine,
      ),
    );

    panel.appendChild(
      this.switchField(
        'search.suggestions',
        search.suggestions,
        (checked) => this.updateSearch({ suggestions: checked }),
        (settings) => settings.search.suggestions,
      ),
    );

    const suggestionCounts = Array.from({ length: 8 }, (_, index) => {
      const value = String(index + 1);
      return { value, label: value };
    });

    panel.appendChild(
      this.selectField(
        'search.suggestionsLimit',
        suggestionCounts,
        String(search.suggestionsLimit),
        (value) => this.updateSearch({ suggestionsLimit: Number(value) }),
        (settings) => String(settings.search.suggestionsLimit),
      ),
    );

    const suggestionsHint = this.doc.createElement('p');
    suggestionsHint.className = 'settings__hint';
    suggestionsHint.textContent = this.t('search.suggestions.hint');
    panel.appendChild(suggestionsHint);

    const behaviour = this.doc.createElement('div');
    behaviour.className = 'settings__group';

    behaviour.appendChild(
      this.switchField(
        'search.newTab',
        search.newTab,
        (checked) => this.updateSearch({ newTab: checked }),
        (settings) => settings.search.newTab,
      ),
    );

    behaviour.appendChild(
      this.switchField(
        'search.instantRedirect',
        search.instantRedirect,
        (checked) => this.updateSearch({ instantRedirect: checked }),
        (settings) => settings.search.instantRedirect,
      ),
    );

    const redirectHint = this.doc.createElement('p');
    redirectHint.className = 'settings__hint';
    redirectHint.textContent = this.t('search.instantRedirect.hint');
    behaviour.appendChild(redirectHint);

    panel.appendChild(behaviour);
  }

  private renderAppearancePanel(panel: HTMLElement): void {
    const ui = this.currentSettings.ui;
    const weather = this.currentSettings.weather;

    panel.appendChild(
      this.selectField(
        'language.label',
        [
          { value: 'es', label: this.t('language.es') },
          { value: 'en', label: this.t('language.en') },
        ],
        ui.language,
        (value) => this.updateUi({ language: value === 'en' ? 'en' : 'es' }),
        (settings) => settings.ui.language,
      ),
    );

    panel.appendChild(
      this.switchField(
        'appearance.favicons',
        ui.showFavicons,
        (checked) => this.updateUi({ showFavicons: checked }),
        (settings) => settings.ui.showFavicons,
      ),
    );

    const faviconHint = this.doc.createElement('p');
    faviconHint.className = 'settings__hint';
    faviconHint.textContent = this.t('appearance.favicons.hint');
    panel.appendChild(faviconHint);

    const dimOptions = DIM_OPTIONS.map((minutes) => ({
      value: String(minutes),
      label:
        minutes === 0
          ? this.t('appearance.dim.never')
          : this.t('appearance.dim.minutes', { minutes }),
    }));

    panel.appendChild(
      this.selectField(
        'appearance.dim',
        dimOptions,
        String(ui.dimAfterMinutes),
        (value) => {
          this.updateUi({ dimAfterMinutes: Number(value) });
        },
        (settings) => String(settings.ui.dimAfterMinutes),
      ),
    );

    const hint = this.doc.createElement('p');
    hint.className = 'settings__hint';
    hint.textContent = this.t('appearance.dim.hint');
    panel.appendChild(hint);

    const idleOptions = IDLE_OPTIONS.map((seconds) => ({
      value: String(seconds),
      label:
        seconds === 0
          ? this.t('appearance.idle.off')
          : seconds >= 60
            ? this.t('appearance.idle.minutes', { minutes: seconds / 60 })
            : this.t('appearance.idle.seconds', { seconds }),
    }));

    panel.appendChild(
      this.selectField(
        'appearance.idle',
        idleOptions,
        String(ui.idleAfterSeconds),
        (value) => {
          this.updateUi({ idleAfterSeconds: Number(value) });
        },
        (settings) => String(settings.ui.idleAfterSeconds),
      ),
    );

    const idleHint = this.doc.createElement('p');
    idleHint.className = 'settings__hint';
    idleHint.textContent = this.t('appearance.idle.hint');
    panel.appendChild(idleHint);

    const weatherGroup = this.doc.createElement('div');
    weatherGroup.className = 'settings__group';

    weatherGroup.appendChild(
      this.switchField(
        'appearance.weather',
        weather.enabled,
        (checked) => this.updateWeather({ enabled: checked }),
        (settings) => settings.weather.enabled,
      ),
    );

    const weatherHint = this.doc.createElement('p');
    weatherHint.className = 'settings__hint';
    weatherHint.textContent = this.t('appearance.weather.hint');
    weatherGroup.appendChild(weatherHint);

    weatherGroup.appendChild(
      this.textField(
        'appearance.weather.place',
        weather.place,
        (value) => this.updateWeather({ place: value }),
        (settings) => settings.weather.place,
      ),
    );

    const placeHint = this.doc.createElement('p');
    placeHint.className = 'settings__hint';
    placeHint.textContent = this.t('appearance.weather.placeHint');
    weatherGroup.appendChild(placeHint);

    panel.appendChild(weatherGroup);
  }

  private renderBookmarksPanel(panel: HTMLElement): void {
    const toolbar = this.doc.createElement('div');
    toolbar.className = 'settings__toolbar';

    const add = this.doc.createElement('button');
    add.type = 'button';
    add.className = 'button button--primary';
    add.textContent = this.t('bookmarks.add');
    add.addEventListener('click', () => this.editor?.beginAdd());

    const importButton = this.doc.createElement('button');
    importButton.type = 'button';
    importButton.className = 'button';
    importButton.textContent = this.t('bookmarks.import');

    const exportButton = this.doc.createElement('button');
    exportButton.type = 'button';
    exportButton.className = 'button';
    exportButton.textContent = this.t('bookmarks.export');
    exportButton.addEventListener('click', () => this.exportLinks());

    const reset = this.doc.createElement('button');
    reset.type = 'button';
    reset.className = 'button button--danger';
    reset.textContent = this.t('bookmarks.reset');
    reset.addEventListener('click', () => {
      this.arm(reset, this.t('bookmarks.reset'), () => {
        this.linksStore.reset();
        const next = this.linksStore.get();
        this.editor?.setLinks(next);
        this.announce(this.t('status.linksReset'));
      });
    });

    const fileInput = this.createFileInput((file) => {
      void this.importLinks(file);
    });
    importButton.addEventListener('click', () => fileInput.click());

    toolbar.append(add, importButton, exportButton, reset);

    const editor = new BookmarksEditor({
      document: this.doc,
      t: this.t,
      links: this.currentLinks,
      onChange: (next) => this.applyEditorLinks(next),
    });
    this.editor = editor;

    panel.append(toolbar, editor.element, fileInput);
  }

  private renderDataPanel(panel: HTMLElement): void {
    const actions = this.doc.createElement('div');
    actions.className = 'settings__actions';

    const exportAll = this.doc.createElement('button');
    exportAll.type = 'button';
    exportAll.className = 'button button--primary';
    exportAll.textContent = this.t('data.exportAll');
    exportAll.addEventListener('click', () => this.exportAll());

    const importAll = this.doc.createElement('button');
    importAll.type = 'button';
    importAll.className = 'button';
    importAll.textContent = this.t('data.importAll');

    const fileInput = this.createFileInput((file) => {
      void this.importAll(file);
    });
    importAll.addEventListener('click', () => fileInput.click());

    actions.append(exportAll, importAll);

    const destructive = this.doc.createElement('div');
    destructive.className = 'settings__actions settings__actions--danger';

    const clearHistory = this.doc.createElement('button');
    clearHistory.type = 'button';
    clearHistory.className = 'button button--danger';
    clearHistory.textContent = this.t('data.clearHistory');
    clearHistory.addEventListener('click', () => {
      this.arm(clearHistory, this.t('data.clearHistory'), () => {
        this.history.clear();
        this.announce(this.t('status.historyCleared'));
        this.refreshHistoryCount();
      });
    });

    const resetSettings = this.doc.createElement('button');
    resetSettings.type = 'button';
    resetSettings.className = 'button button--danger';
    resetSettings.textContent = this.t('data.resetSettings');
    resetSettings.addEventListener('click', () => {
      this.arm(resetSettings, this.t('data.resetSettings'), () => {
        this.settingsStore.reset();
        this.announce(this.t('status.settingsReset'));
      });
    });

    const resetLinks = this.doc.createElement('button');
    resetLinks.type = 'button';
    resetLinks.className = 'button button--danger';
    resetLinks.textContent = this.t('data.resetLinks');
    resetLinks.addEventListener('click', () => {
      this.arm(resetLinks, this.t('data.resetLinks'), () => {
        this.linksStore.reset();
        this.editor?.setLinks(this.linksStore.get());
        this.announce(this.t('status.linksReset'));
      });
    });

    const resetAll = this.doc.createElement('button');
    resetAll.type = 'button';
    resetAll.className = 'button button--danger';
    resetAll.textContent = this.t('data.resetAll');
    resetAll.addEventListener('click', () => {
      this.arm(resetAll, this.t('data.resetAll'), () => {
        this.batching = true;
        try {
          this.settingsStore.reset();
          this.linksStore.reset();
          this.history.clear();
        } finally {
          this.batching = false;
        }
        this.currentSettings = this.settingsStore.get();
        this.currentLinks = this.linksStore.get();
        this.render();
        this.announce(this.t('status.allReset'));
      });
    });

    destructive.append(clearHistory, resetSettings, resetLinks, resetAll);

    const historyLabel = this.doc.createElement('p');
    historyLabel.className = 'settings__hint settings__history';
    historyLabel.textContent = this.historySummary();

    panel.append(actions, destructive, fileInput, historyLabel);
  }

  private historySummary(): string {
    const count = this.history.list().length;
    return `${this.t('data.history')}: ${this.t('data.historyCount', { count })}`;
  }

  private refreshHistoryCount(): void {
    const label = this.bodyEl.querySelector<HTMLElement>('.settings__history');
    if (label) label.textContent = this.historySummary();
  }

  private createFileInput(onFile: (file: File) => void): HTMLInputElement {
    const input = this.doc.createElement('input');
    input.type = 'file';
    input.accept = 'application/json,.json';
    input.className = 'settings__file';
    input.setAttribute('aria-hidden', 'true');
    input.tabIndex = -1;
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      input.value = '';
      if (file) onFile(file);
    });
    return input;
  }

  private applyEditorLinks(next: Link[]): void {
    this.currentLinks = next;
    this.skipEditorRefresh = true;
    try {
      this.linksStore.set(next);
    } finally {
      this.skipEditorRefresh = false;
    }
  }

  private async readJson(file: File): Promise<unknown> {
    const text = await file.text();
    return JSON.parse(text) as unknown;
  }

  private async importLinks(file: File): Promise<void> {
    let value: unknown;
    try {
      value = await this.readJson(file);
    } catch {
      this.announce(this.t(IMPORT_MESSAGES.json));
      return;
    }

    const result = parseLinksImport(value);
    if (!result.ok) {
      this.announce(this.t(IMPORT_MESSAGES[result.error]));
      return;
    }

    this.currentLinks = result.links;
    this.skipEditorRefresh = true;
    try {
      this.linksStore.set(result.links);
    } finally {
      this.skipEditorRefresh = false;
    }
    this.editor?.setLinks(result.links);
    this.announce(this.t('status.bookmarksImported'));
  }

  private async importAll(file: File): Promise<void> {
    let value: unknown;
    try {
      value = await this.readJson(file);
    } catch {
      this.announce(this.t(IMPORT_MESSAGES.json));
      return;
    }

    const result = parseImport(value);
    if (!result.ok) {
      this.announce(this.t(IMPORT_MESSAGES[result.error]));
      return;
    }

    this.batching = true;
    try {
      this.linksStore.set(result.data.links);
      this.history.replace(result.data.history);
      this.settingsStore.set(result.data.settings);
    } finally {
      this.batching = false;
    }

    this.currentSettings = this.settingsStore.get();
    this.currentLinks = this.linksStore.get();
    this.render();
    this.announce(this.t('status.imported'));
  }

  private exportAll(): void {
    const data: LanderExport = {
      version: 1,
      exportedAt: this.now().toISOString(),
      settings: this.settingsStore.get(),
      links: this.linksStore.get(),
      history: this.history.list(),
    };
    this.download(`lander-export-${this.dateStamp()}.json`, data);
    this.announce(this.t('status.exported'));
  }

  private exportLinks(): void {
    const data = {
      version: 1,
      exportedAt: this.now().toISOString(),
      links: this.linksStore.get(),
    };
    this.download(`lander-links-${this.dateStamp()}.json`, data);
    this.announce(this.t('status.bookmarksExported'));
  }

  private dateStamp(): string {
    return this.now().toISOString().slice(0, 10);
  }

  private download(filename: string, data: unknown): void {
    try {
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = this.doc.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.rel = 'noopener';
      anchor.style.display = 'none';
      this.doc.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      this.announce(this.t('status.error'));
    }
  }

  private announce(message: string): void {
    this.statusEl.textContent = message;
    if (this.statusTimer !== undefined) clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => {
      this.statusEl.textContent = '';
      this.statusTimer = undefined;
    }, 5000);
  }

  private arm(button: HTMLButtonElement, label: string, action: () => void): void {
    if (this.armed?.button === button) {
      this.disarm();
      action();
      return;
    }

    this.disarm();
    this.armed = { button, label };
    button.dataset.armed = 'true';
    button.textContent = this.t('action.confirm');
    this.announce(this.t('action.confirm'));
    this.armedTimer = setTimeout(() => {
      this.disarm();
    }, 5000);
  }

  private disarm(): void {
    if (this.armedTimer !== undefined) {
      clearTimeout(this.armedTimer);
      this.armedTimer = undefined;
    }
    if (!this.armed) return;

    const { button, label } = this.armed;
    delete button.dataset.armed;
    button.textContent = label;
    this.armed = null;
  }
}
