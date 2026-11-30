import type { Link } from '../types.ts';
import { type MessageKey, type Translator } from '../settings/i18n.ts';
import {
  createLinkId,
  validateLinkDraft,
  type LinkDraft,
  type LinkErrorCode,
} from '../settings/validate.ts';
import { hostOf } from '../palette/links.ts';

export interface BookmarksEditorOptions {
  document: Document;
  t: Translator;
  links: readonly Link[];
  onChange: (links: Link[]) => void;
}

const ERROR_MESSAGES: Record<LinkErrorCode, MessageKey> = {
  'invalid-list': 'error.list.invalid',
  'id-required': 'error.id.required',
  'id-duplicate': 'error.id.duplicate',
  'name-required': 'error.name.required',
  'url-invalid': 'error.url.invalid',
  'key-invalid': 'error.key.invalid',
  'key-duplicate': 'error.key.duplicate',
  'color-invalid': 'error.color.invalid',
};

const ERROR_FIELDS: Partial<Record<LinkErrorCode, string>> = {
  'name-required': 'name',
  'url-invalid': 'url',
  'key-invalid': 'key',
  'key-duplicate': 'key',
  'color-invalid': 'color',
};

type EditorMode = { type: 'add' } | { type: 'edit'; id: string };

/** Editor state kept across re-renders triggered by language or layout changes. */
export interface BookmarksEditorState {
  mode: EditorMode | null;
  draft: LinkDraft | null;
  errors: LinkErrorCode[];
}

/** List + inline form for creating, editing, deleting and reordering links. */
export class BookmarksEditor {
  readonly element: HTMLDivElement;

  private readonly doc: Document;
  private readonly t: Translator;
  private readonly onChange: (links: Link[]) => void;
  private links: Link[];
  private mode: EditorMode | null = null;
  private draft: LinkDraft | null = null;
  private errors: LinkErrorCode[] = [];
  private pendingDelete: string | null = null;
  private deleteTimer: ReturnType<typeof setTimeout> | undefined;
  private focusField: string | null = null;
  private fieldSeq = 0;

  constructor(options: BookmarksEditorOptions) {
    this.doc = options.document;
    this.t = options.t;
    this.onChange = options.onChange;
    this.links = [...options.links];

    this.element = this.doc.createElement('div');
    this.element.className = 'bookmarks-editor';
    this.render();
  }

  setLinks(links: readonly Link[]): void {
    this.links = [...links];
    const editingId = this.mode?.type === 'edit' ? this.mode.id : null;
    if (editingId !== null && !this.links.some((link) => link.id === editingId)) {
      this.mode = null;
      this.draft = null;
      this.errors = [];
    }
    this.render();
  }

  /** Captures the in-progress form so a re-render does not discard user input. */
  snapshot(): BookmarksEditorState {
    return {
      mode: this.mode ? { ...this.mode } : null,
      draft: this.draft ? { ...this.draft } : null,
      errors: [...this.errors],
    };
  }

  /** Restores a snapshot taken before the editor was rebuilt. */
  restore(state: BookmarksEditorState): void {
    const mode = state.mode;
    const valid =
      mode === null || mode.type === 'add' || this.links.some((link) => link.id === mode.id);

    this.mode = valid && mode ? { ...mode } : null;
    this.draft = valid && state.draft ? { ...state.draft } : null;
    this.errors = valid ? [...state.errors] : [];
    this.focusField = null;
    this.render();
  }

  destroy(): void {
    if (this.deleteTimer !== undefined) {
      clearTimeout(this.deleteTimer);
      this.deleteTimer = undefined;
    }
  }

  beginAdd(): void {
    this.mode = { type: 'add' };
    this.draft = null;
    this.errors = [];
    this.focusField = 'name';
    this.render();
  }

  private render(): void {
    this.element.textContent = '';

    if (this.mode?.type === 'add') this.element.appendChild(this.createForm());

    if (this.links.length === 0 && !this.mode) {
      const empty = this.doc.createElement('p');
      empty.className = 'bookmarks-editor__empty';
      empty.textContent = this.t('bookmarks.empty');
      this.element.appendChild(empty);
      return;
    }

    if (this.links.length === 0) return;

    const list = this.doc.createElement('ul');
    list.className = 'bookmarks';
    list.setAttribute('aria-label', this.t('bookmarks.list'));

    this.links.forEach((link, index) => {
      list.appendChild(this.createRow(link, index));
    });

    this.element.appendChild(list);
  }

  private createRow(link: Link, index: number): HTMLLIElement {
    const row = this.doc.createElement('li');
    row.className = 'bookmarks__row';

    if (this.mode?.type === 'edit' && this.mode.id === link.id) {
      row.classList.add('bookmarks__row--editing');
      row.appendChild(this.createForm(link));
      return row;
    }

    const identity = this.doc.createElement('div');
    identity.className = 'bookmarks__identity';

    const name = this.doc.createElement('span');
    name.className = 'bookmarks__name';
    name.textContent = link.name;

    const host = this.doc.createElement('span');
    host.className = 'bookmarks__host';
    host.textContent = hostOf(link.url) || link.url;

    identity.append(name, host);

    const meta = this.doc.createElement('div');
    meta.className = 'bookmarks__meta';

    if (link.color) {
      const swatch = this.doc.createElement('span');
      swatch.className = 'bookmarks__color';
      swatch.style.background = link.color;
      swatch.title = link.color;
      meta.appendChild(swatch);
    }

    if (link.key) {
      const key = this.doc.createElement('kbd');
      key.className = 'bookmarks__key';
      key.textContent = link.key;
      key.title = this.t('bookmarks.key');
      meta.appendChild(key);
    }

    if (link.category) {
      const category = this.doc.createElement('span');
      category.className = 'bookmarks__category';
      category.textContent = link.category;
      meta.appendChild(category);
    }

    const actions = this.doc.createElement('div');
    actions.className = 'bookmarks__actions';

    const up = this.actionButton('↑', `${this.t('bookmarks.moveUp')}: ${link.name}`, () => {
      this.move(index, -1);
    });
    up.disabled = index === 0;

    const down = this.actionButton('↓', `${this.t('bookmarks.moveDown')}: ${link.name}`, () => {
      this.move(index, 1);
    });
    down.disabled = index === this.links.length - 1;

    const edit = this.actionButton('✎', `${this.t('bookmarks.edit')}: ${link.name}`, () => {
      this.mode = { type: 'edit', id: link.id };
      this.draft = this.draftFor(link);
      this.errors = [];
      this.focusField = 'name';
      this.render();
    });

    const deleting = this.pendingDelete === link.id;
    const remove = this.actionButton(
      deleting ? this.t('bookmarks.confirmDelete') : '×',
      `${this.t('bookmarks.delete')}: ${link.name}`,
      () => {
        this.requestDelete(link.id);
      },
    );
    remove.classList.add('bookmarks__delete');
    if (deleting) remove.classList.add('is-confirming');

    actions.append(up, down, edit, remove);
    row.append(identity, meta, actions);
    return row;
  }

  private actionButton(label: string, ariaLabel: string, onClick: () => void): HTMLButtonElement {
    const button = this.doc.createElement('button');
    button.type = 'button';
    button.className = 'bookmarks__action';
    button.textContent = label;
    button.setAttribute('aria-label', ariaLabel);
    button.addEventListener('click', onClick);
    return button;
  }

  private draftFor(link: Link): LinkDraft {
    return {
      id: link.id,
      name: link.name,
      url: link.url,
      key: link.key ?? '',
      category: link.category ?? '',
      search: link.search ?? '',
      keywords: (link.keywords ?? []).join(', '),
      featured: link.featured === true,
      color: link.color ?? '',
    };
  }

  private createForm(editing?: Link): HTMLFormElement {
    const form = this.doc.createElement('form');
    form.className = 'bookmark-form';
    form.noValidate = true;
    form.setAttribute('aria-label', editing ? this.t('bookmarks.edit') : this.t('bookmarks.new'));

    const draft = this.draft ?? (editing ? this.draftFor(editing) : null);
    const fields = new Map<string, HTMLInputElement>();

    const addField = (
      name: string,
      labelKey: MessageKey,
      value: string,
      options: { hintKey?: MessageKey; maxLength?: number; inputMode?: string } = {},
    ): void => {
      const id = `bookmark-field-${++this.fieldSeq}`;
      const label = this.doc.createElement('label');
      label.className = 'bookmark-form__field';
      label.htmlFor = id;

      const text = this.doc.createElement('span');
      text.className = 'bookmark-form__label';
      text.textContent = this.t(labelKey);

      const input = this.doc.createElement('input');
      input.id = id;
      input.name = name;
      input.type = 'text';
      input.value = value;
      input.autocomplete = 'off';
      input.spellcheck = false;
      if (options.maxLength !== undefined) input.maxLength = options.maxLength;
      if (options.inputMode !== undefined) input.inputMode = options.inputMode;

      const describedBy: string[] = [];
      label.append(text, input);

      if (options.hintKey) {
        const hintId = `${id}-hint`;
        const hint = this.doc.createElement('span');
        hint.id = hintId;
        hint.className = 'bookmark-form__hint';
        hint.textContent = this.t(options.hintKey);
        describedBy.push(hintId);
        label.appendChild(hint);
      }

      const fieldErrors = this.errors.filter((code) => ERROR_FIELDS[code] === name);
      if (fieldErrors.length > 0) {
        const errorId = `${id}-error`;
        const error = this.doc.createElement('span');
        error.id = errorId;
        error.className = 'bookmark-form__error';
        error.textContent = fieldErrors.map((code) => this.t(ERROR_MESSAGES[code])).join(' ');
        input.setAttribute('aria-invalid', 'true');
        describedBy.push(errorId);
        label.appendChild(error);
      }

      if (describedBy.length > 0) {
        input.setAttribute('aria-describedby', describedBy.join(' '));
      }

      fields.set(name, input);
      form.appendChild(label);
    };

    addField('name', 'bookmarks.name', draft?.name ?? '');
    addField('url', 'bookmarks.url', draft?.url ?? '', { inputMode: 'url' });
    addField('key', 'bookmarks.key', draft?.key ?? '', {
      hintKey: 'bookmarks.keyHint',
      maxLength: 3,
    });
    addField('category', 'bookmarks.category', draft?.category ?? '');
    addField('color', 'bookmarks.color', draft?.color ?? '', {
      hintKey: 'bookmarks.colorHint',
    });
    addField('search', 'bookmarks.search', draft?.search ?? '', {
      hintKey: 'bookmarks.searchHint',
    });
    addField('keywords', 'bookmarks.keywords', draft?.keywords?.toString() ?? '', {
      hintKey: 'bookmarks.keywordsHint',
    });

    const featuredId = `bookmark-field-${++this.fieldSeq}`;
    const featuredLabel = this.doc.createElement('label');
    featuredLabel.className = 'bookmark-form__check';
    featuredLabel.htmlFor = featuredId;

    const featuredInput = this.doc.createElement('input');
    featuredInput.id = featuredId;
    featuredInput.name = 'featured';
    featuredInput.type = 'checkbox';
    featuredInput.className = 'bookmark-form__check-input';
    featuredInput.checked = draft?.featured ?? false;

    const featuredText = this.doc.createElement('span');
    featuredText.className = 'bookmark-form__check-label';
    featuredText.textContent = this.t('bookmarks.featured');

    featuredLabel.append(featuredInput, featuredText);
    form.appendChild(featuredLabel);
    fields.set('featured', featuredInput);

    const categories = [...new Set(this.links.map((link) => link.category?.trim()).filter(Boolean))];
    if (categories.length > 0) {
      const listId = `bookmark-categories-${++this.fieldSeq}`;
      const datalist = this.doc.createElement('datalist');
      datalist.id = listId;
      for (const category of categories) {
        const option = this.doc.createElement('option');
        option.value = category ?? '';
        datalist.appendChild(option);
      }
      const categoryInput = fields.get('category');
      if (categoryInput) categoryInput.setAttribute('list', listId);
      form.appendChild(datalist);
    }

    if (this.errors.length > 0) {
      const errors = this.doc.createElement('p');
      errors.className = 'bookmark-form__errors';
      errors.setAttribute('role', 'alert');
      errors.textContent = this.errors.map((code) => this.t(ERROR_MESSAGES[code])).join(' ');
      form.appendChild(errors);
    }

    const actions = this.doc.createElement('div');
    actions.className = 'bookmark-form__actions';

    const save = this.doc.createElement('button');
    save.type = 'submit';
    save.className = 'button button--primary';
    save.textContent = this.t('bookmarks.save');

    const cancel = this.doc.createElement('button');
    cancel.type = 'button';
    cancel.className = 'button';
    cancel.textContent = this.t('bookmarks.cancel');
    cancel.addEventListener('click', () => {
      this.mode = null;
      this.draft = null;
      this.errors = [];
      this.focusField = null;
      this.render();
    });

    actions.append(save, cancel);
    form.appendChild(actions);

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      this.submit(fields, editing);
    });

    if (this.focusField) {
      const target = fields.get(this.focusField);
      this.focusField = null;
      if (target) {
        requestAnimationFrame(() => target.focus({ preventScroll: true }));
      }
    }

    return form;
  }

  private submit(fields: Map<string, HTMLInputElement>, editing?: Link): void {
    const value = (name: string): string => fields.get(name)?.value ?? '';
    const draft: LinkDraft = {
      id: editing?.id,
      name: value('name'),
      url: value('url'),
      key: value('key'),
      category: value('category'),
      search: value('search'),
      keywords: value('keywords'),
      featured: fields.get('featured')?.checked ?? false,
      color: value('color'),
    };

    const others = editing
      ? this.links.filter((link) => link.id !== editing.id)
      : this.links;
    const fallbackId = editing ? undefined : createLinkId(draft.name, this.links);
    const result = validateLinkDraft(draft, others, fallbackId);

    if (!result.ok || !result.link) {
      this.draft = draft;
      this.errors = result.errors.map((error) => error.code);
      const field = result.errors
        .map((error) => ERROR_FIELDS[error.code])
        .find((name): name is string => Boolean(name));
      this.focusField = field ?? null;
      this.render();
      return;
    }

    const next = editing
      ? this.links.map((link) => (link.id === editing.id ? (result.link as Link) : link))
      : [...this.links, result.link];

    this.links = next;
    this.mode = null;
    this.draft = null;
    this.errors = [];
    this.focusField = null;
    this.render();
    this.onChange(next);
  }

  private move(index: number, delta: number): void {
    const target = index + delta;
    const current = this.links[index];
    const swap = this.links[target];
    if (!current || !swap) return;

    const next = [...this.links];
    next[index] = swap;
    next[target] = current;
    this.links = next;
    this.pendingDelete = null;
    this.render();
    this.onChange(next);
  }

  private requestDelete(id: string): void {
    if (this.pendingDelete === id) {
      this.pendingDelete = null;
      if (this.deleteTimer !== undefined) clearTimeout(this.deleteTimer);
      this.deleteTimer = undefined;

      const next = this.links.filter((link) => link.id !== id);
      this.links = next;
      if (this.mode?.type === 'edit' && this.mode.id === id) {
        this.mode = null;
        this.draft = null;
        this.errors = [];
      }
      this.render();
      this.onChange(next);
      return;
    }

    this.pendingDelete = id;
    if (this.deleteTimer !== undefined) clearTimeout(this.deleteTimer);
    this.deleteTimer = setTimeout(() => {
      this.pendingDelete = null;
      this.deleteTimer = undefined;
      this.render();
    }, 5000);
    this.render();
  }
}
