import './styles/base.css';
import './styles/clock.css';
import './styles/palette.css';
import './styles/settings.css';
import './styles/home.css';

import { DEFAULT_LINKS, DEFAULT_SETTINGS, SEARCH_ENGINES, STORAGE_KEYS } from './config.ts';
import { FlipClock } from './clock/flip-clock.ts';
import { Palette } from './palette/palette.ts';
import { planInitialQuery } from './palette/query-parser.ts';
import { createHistory } from './palette/history.ts';
import { createTranslator } from './settings/i18n.ts';
import { createStore } from './settings/store.ts';
import { mergeSettings, validateLinks } from './settings/validate.ts';
import { HomeBookmarks } from './ui/home-bookmarks.ts';
import { SettingsOverlay } from './ui/settings-overlay.ts';
import { isHtmlElement } from './ui/dom.ts';
import type { Link, Settings } from './types.ts';

const app = document.querySelector<HTMLDivElement>('#app');

if (!app) {
  throw new Error('Missing #app element');
}

const settingsStore = createStore<Settings>({
  key: STORAGE_KEYS.settings,
  defaultValue: DEFAULT_SETTINGS,
  parse: (raw, fallback) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return fallback;
    return mergeSettings(raw, fallback);
  },
});

const linksStore = createStore<Link[]>({
  key: STORAGE_KEYS.links,
  defaultValue: DEFAULT_LINKS,
  parse: (raw, fallback) => {
    const result = validateLinks(raw);
    return result.ok ? result.links : fallback;
  },
});

const history = createHistory();

document.documentElement.lang = settingsStore.get().ui.language;

const home = document.createElement('main');
home.className = 'home';
home.id = 'home';

const screen = document.createElement('section');
screen.className = 'home-screen';
home.appendChild(screen);

const clock = new FlipClock(settingsStore.get().clock, settingsStore.get().ui.language, {
  onToggleSeconds: (seconds) => {
    settingsStore.update((settings) => ({
      ...settings,
      clock: { ...settings.clock, seconds },
    }));
  },
});
clock.mount(screen);

app.appendChild(home);

const palette = new Palette({
  links: linksStore.get(),
  settings: settingsStore.get(),
  background: home,
  history,
  onOpenChange: (open) => {
    document.body.classList.toggle('palette-open', open);
  },
});
palette.mount();

const bookmarks = new HomeBookmarks({
  links: linksStore.get(),
  settings: settingsStore.get(),
  onOpenAll: () => palette.open({ index: true }),
});
home.appendChild(bookmarks.element);
// The section carries id="bookmarks" so the native #bookmarks fragment scrolls
// once layout is ready, without racing the initial viewport.
bookmarks.element.id = 'bookmarks';

const t = createTranslator(settingsStore.get().ui.language);
const hint = document.createElement('div');
hint.className = 'home-hint';

const hintKey = document.createElement('button');
hintKey.type = 'button';
hintKey.className = 'home-hint__key';
hintKey.textContent = '?';
hintKey.setAttribute('aria-label', t('hint.bookmarks'));
hintKey.addEventListener('click', () => palette.open({ index: true }));

const hintLabel = document.createElement('span');
hintLabel.textContent = t('hint.bookmarks');

const hintSeparator = document.createElement('span');
hintSeparator.className = 'home-hint__sep';
hintSeparator.setAttribute('aria-hidden', 'true');
hintSeparator.textContent = '·';

const settingsHintKey = document.createElement('button');
settingsHintKey.type = 'button';
settingsHintKey.className = 'home-hint__key';
settingsHintKey.textContent = '~';
settingsHintKey.setAttribute('aria-label', t('settings.open'));

const settingsHintLabel = document.createElement('span');
settingsHintLabel.textContent = t('settings.title');

hint.append(hintKey, hintLabel, hintSeparator, settingsHintKey, settingsHintLabel);

const scrollCue = document.createElement('button');
scrollCue.type = 'button';
scrollCue.className = 'home-scroll';
scrollCue.textContent = '↓';
scrollCue.setAttribute('aria-label', t('home.scroll'));

const scrollBehavior = (): ScrollBehavior =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'instant'
    : 'smooth';

const pageToBookmarks = (): void => {
  bookmarks.element.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
};

const pageToClock = (): void => {
  window.scrollTo({ top: 0, behavior: scrollBehavior() });
};

scrollCue.addEventListener('click', pageToBookmarks);

screen.append(scrollCue, hint);

let wheelLockUntil = 0;
window.addEventListener(
  'wheel',
  (event) => {
    if (event.defaultPrevented || event.ctrlKey) return;
    if (
      document.body.classList.contains('palette-open') ||
      document.body.classList.contains('settings-open')
    ) {
      return;
    }

    const delta = event.deltaY;
    if (delta === 0) return;

    const now = performance.now();
    if (now < wheelLockUntil) {
      event.preventDefault();
      return;
    }

    const section = bookmarks.element;
    const atBookmarks = section.getBoundingClientRect().top <= 4;

    if (!atBookmarks) {
      if (delta > 0) {
        event.preventDefault();
        wheelLockUntil = now + 700;
        pageToBookmarks();
      }
      return;
    }

    const maxScroll = section.scrollHeight - section.clientHeight;
    if (maxScroll > 1) {
      if (delta > 0 && section.scrollTop < maxScroll - 1) return;
      if (delta < 0 && section.scrollTop > 1) return;
    }

    if (delta < 0) {
      event.preventDefault();
      wheelLockUntil = now + 700;
      pageToClock();
    }
  },
  { passive: false },
);

let settingsOpen = false;
let dimTimer: ReturnType<typeof setTimeout> | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleDim(minutes: number): void {
  if (dimTimer !== undefined) {
    clearTimeout(dimTimer);
    dimTimer = undefined;
  }
  if (minutes <= 0 || settingsOpen) return;

  dimTimer = setTimeout(() => {
    home.classList.add('is-dimmed');
    dimTimer = undefined;
  }, minutes * 60_000);
}

function wake(): void {
  home.classList.remove('is-dimmed');
  scheduleDim(settingsStore.get().ui.dimAfterMinutes);
}

window.addEventListener('pointermove', wake);
window.addEventListener('pointerdown', wake);
window.addEventListener('keydown', wake);
window.addEventListener('touchstart', wake);
window.addEventListener('scroll', wake, { passive: true });

const overlay = new SettingsOverlay({
  settings: settingsStore,
  links: linksStore,
  history,
  background: home,
  fallbackFocus: settingsHintKey,
  onOpenChange: (open) => {
    settingsOpen = open;
    document.body.classList.toggle('settings-open', open);
    palette.setSuppressed(open);
    if (open) {
      home.classList.remove('is-dimmed');
      if (dimTimer !== undefined) {
        clearTimeout(dimTimer);
        dimTimer = undefined;
      }
    } else {
      scheduleDim(settingsStore.get().ui.dimAfterMinutes);
    }
  },
});
overlay.mount();
scheduleDim(settingsStore.get().ui.dimAfterMinutes);

function scheduleIdle(seconds: number): void {
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  home.classList.remove('is-idle');
  if (seconds <= 0) return;

  idleTimer = setTimeout(enterIdle, seconds * 1000);
}

function enterIdle(): void {
  const seconds = settingsStore.get().ui.idleAfterSeconds;
  if (seconds <= 0) return;

  idleTimer = undefined;
  overlay.close();
  palette.close();
  home.classList.add('is-idle');
  window.scrollTo({ top: 0, behavior: scrollBehavior() });
}

function wakeIdle(): void {
  if (idleTimer === undefined && !home.classList.contains('is-idle')) return;
  scheduleIdle(settingsStore.get().ui.idleAfterSeconds);
}

window.addEventListener('pointermove', wakeIdle);
window.addEventListener('pointerdown', wakeIdle);
window.addEventListener('keydown', wakeIdle);
window.addEventListener('touchstart', wakeIdle);
window.addEventListener('wheel', wakeIdle, { passive: true });

scheduleIdle(settingsStore.get().ui.idleAfterSeconds);

settingsHintKey.addEventListener('click', () => {
  palette.close();
  overlay.open();
});

function isEditable(target: EventTarget | null): boolean {
  if (!isHtmlElement(target)) return false;
  if (target.isContentEditable) return true;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT';
}

document.addEventListener('keydown', (event) => {
  if (event.isComposing || event.defaultPrevented) return;

  const settingsShortcut =
    (event.ctrlKey || event.metaKey) && (event.key === ',' || event.code === 'Comma');

  // Like `~`, the shortcut is ignored while typing so a comma in a form or the
  // palette input never closes the current context by surprise.
  if (settingsShortcut && !isEditable(event.target)) {
    event.preventDefault();
    palette.close();
    overlay.toggle();
    return;
  }

  if (
    event.key === '~' &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !isEditable(event.target)
  ) {
    event.preventDefault();
    palette.close();
    overlay.toggle();
  }
});

document.addEventListener(
  'pointerdown',
  () => {
    clock.unlockSound();
  },
  { once: true },
);
document.addEventListener(
  'keydown',
  () => {
    clock.unlockSound();
  },
  { once: true },
);

settingsStore.subscribe((next) => {
  document.documentElement.lang = next.ui.language;
  clock.update(next.clock, next.ui.language);
  palette.setSettings(next);
  bookmarks.setSettings(next);
  overlay.onSettingsChanged(next);
  home.classList.remove('is-dimmed');
  scheduleDim(next.ui.dimAfterMinutes);
  scheduleIdle(next.ui.idleAfterSeconds);

  const translate = createTranslator(next.ui.language);
  hintKey.setAttribute('aria-label', translate('hint.bookmarks'));
  hintLabel.textContent = translate('hint.bookmarks');
  settingsHintKey.setAttribute('aria-label', translate('settings.open'));
  settingsHintLabel.textContent = translate('settings.title');
  scrollCue.setAttribute('aria-label', translate('home.scroll'));
});

linksStore.subscribe((next) => {
  palette.setLinks(next);
  bookmarks.setLinks(next);
  overlay.onLinksChanged(next);
});

const initialQuery = new URLSearchParams(window.location.search).get('q');
const initialAction = planInitialQuery(initialQuery, {
  links: linksStore.get(),
  engines: SEARCH_ENGINES,
  search: settingsStore.get().search,
});

if (initialAction.type === 'navigate') {
  if (initialAction.newTab) {
    // `window.open` returns null when `noopener` is used even if the tab opens,
    // so the return value cannot be used to detect a pop-up blocker.
    window.open(initialAction.url, '_blank', 'noopener,noreferrer');
  } else {
    window.location.replace(initialAction.url);
  }
} else if (initialAction.type === 'open') {
  palette.open({ query: initialAction.query });
}
