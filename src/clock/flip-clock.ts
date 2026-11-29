import type { ClockSettings, Language } from '../types.ts';
import {
  formatDate,
  formatTimeLabel,
  getClockParts,
  isTickLate,
  msUntilNextBoundary,
  timeBucket,
  toISODate,
  type ClockParts,
  type GetClockPartsOptions,
} from './format.ts';
import { createSound, type FlipSound } from './sound.ts';

interface FlipCard {
  card: HTMLElement;
  flap: HTMLElement;
  upper: HTMLElement;
  lower: HTMLElement;
  front: HTMLElement;
  back: HTMLElement;
  digit: string;
  timer?: ReturnType<typeof setTimeout>;
}

const FLIP_DURATION_MS = 500;
const FLIP_SETTLE_MS = FLIP_DURATION_MS + 20;
const TICK_BUFFER_MS = 30;
const LATE_TICK_MS = 1000;
const CASCADE_STEP_MS = 90;
const CASCADE_DURATION_MS = 480;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export interface FlipClockOptions {
  /** Persists the seconds toggle so the clock and the store stay in sync. */
  onToggleSeconds?: (seconds: boolean) => void;
}

export class FlipClock {
  private settings: ClockSettings;
  private lang: Language;
  private readonly sound: FlipSound;
  private readonly onToggleSeconds?: (seconds: boolean) => void;
  private readonly root: HTMLDivElement;
  private readonly scaleEl: HTMLDivElement;
  private readonly timeEl: HTMLSpanElement;
  private readonly dateEl: HTMLTimeElement;
  private meridiemEl: HTMLSpanElement | null = null;
  private cards: FlipCard[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private cascadeTimer: ReturnType<typeof setTimeout> | undefined;
  private lastBucket = -1;

  constructor(settings: ClockSettings, lang: Language, options: FlipClockOptions = {}) {
    this.settings = { ...settings };
    this.lang = lang;
    this.onToggleSeconds = options.onToggleSeconds;
    this.sound = createSound({ enabled: settings.sound, volume: settings.volume });

    this.root = document.createElement('div');
    this.root.className = 'clock';
    this.root.setAttribute('role', 'button');
    this.root.tabIndex = 0;

    this.scaleEl = document.createElement('div');
    this.scaleEl.className = 'clock__scale';

    this.timeEl = document.createElement('span');
    this.timeEl.className = 'clock__time';

    this.dateEl = document.createElement('time');
    this.dateEl.className = 'clock__date';

    this.scaleEl.append(this.timeEl, this.dateEl);
    this.root.appendChild(this.scaleEl);

    this.root.addEventListener('click', this.onToggle);
    this.root.addEventListener('keydown', this.onKeydown);
  }

  mount(parent: HTMLElement): void {
    this.applySettings();
    this.rebuild();

    if (this.settings.cascade) this.playCascade();

    parent.appendChild(this.root);
    this.scheduleTick();
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    window.addEventListener('pageshow', this.onPageShow);
  }

  private playCascade(): void {
    if (prefersReducedMotion()) return;

    this.scaleEl.classList.remove('clock--cascade');
    void this.scaleEl.offsetWidth;
    this.scaleEl.classList.add('clock--cascade');

    if (this.cascadeTimer !== undefined) clearTimeout(this.cascadeTimer);
    const total = this.cards.length * CASCADE_STEP_MS + CASCADE_DURATION_MS;
    this.cascadeTimer = setTimeout(() => {
      this.scaleEl.classList.remove('clock--cascade');
      this.cascadeTimer = undefined;
    }, total);
  }

  private stopCascade(): void {
    if (this.cascadeTimer !== undefined) {
      clearTimeout(this.cascadeTimer);
      this.cascadeTimer = undefined;
    }
    this.scaleEl.classList.remove('clock--cascade');
  }

  destroy(): void {
    this.clearTimer();
    this.clearCardTimers();

    if (this.cascadeTimer !== undefined) {
      clearTimeout(this.cascadeTimer);
      this.cascadeTimer = undefined;
    }

    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.removeEventListener('pageshow', this.onPageShow);
    this.root.remove();
  }

  /** Applies new clock settings/language in place, rebuilding only when the
   * number of cards changes. */
  update(settings: ClockSettings, lang: Language): void {
    const rebuild =
      settings.seconds !== this.settings.seconds || settings.format !== this.settings.format;
    const cascadeStarted = settings.cascade && !this.settings.cascade;
    const cascadeStopped = !settings.cascade && this.settings.cascade;

    this.settings = { ...settings };
    this.lang = lang;
    this.sound.update(settings.sound, settings.volume);
    this.applySettings();

    if (cascadeStopped) this.stopCascade();

    if (rebuild) {
      this.rebuild();
      this.scheduleTick();
    } else {
      this.render(true);
    }

    if (cascadeStarted) this.playCascade();
  }

  /** Called from the first pointer/key gesture so WebAudio can start. */
  unlockSound(): void {
    this.sound.unlock();
  }

  private readonly onToggle = (): void => {
    this.settings = { ...this.settings, seconds: !this.settings.seconds };
    this.applySettings();
    this.rebuild();
    this.scheduleTick();
    this.onToggleSeconds?.(this.settings.seconds);
  };

  private readonly onKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.onToggle();
    }
  };

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') {
      this.render(true);
      this.scheduleTick();
    }
  };

  private readonly onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) {
      this.render(true);
      this.scheduleTick();
    }
  };

  private options(): GetClockPartsOptions {
    return { format: this.settings.format, seconds: this.settings.seconds };
  }

  private applySettings(): void {
    this.root.dataset.seconds = String(this.settings.seconds);
    this.root.dataset.format = String(this.settings.format);
    this.root.dataset.flaps = String(this.settings.flaps);
    this.scaleEl.style.setProperty('--scale', String(this.settings.scale));
    this.scaleEl.style.setProperty('--flip-duration', `${FLIP_DURATION_MS}ms`);
  }

  private rebuild(): void {
    this.clearCardTimers();
    this.timeEl.textContent = '';
    this.cards = [];
    this.meridiemEl = null;

    const now = new Date();
    const parts = getClockParts(now, this.options());
    this.lastBucket = timeBucket(now, this.settings.seconds);

    const segments = [parts.hours, parts.minutes];
    if (this.settings.seconds) segments.push(parts.seconds);

    let digitIndex = 0;
    segments.forEach((segment, index) => {
      if (index > 0) {
        this.timeEl.appendChild(this.createSeparator());
      }
      const group = document.createElement('span');
      group.className = 'clock__group';
      for (const char of segment) {
        group.appendChild(this.createCard(char, digitIndex));
        digitIndex += 1;
      }
      this.timeEl.appendChild(group);
    });

    if (this.settings.format === 12) {
      this.meridiemEl = document.createElement('span');
      this.meridiemEl.className = 'clock__meridiem';
      this.meridiemEl.setAttribute('aria-hidden', 'true');
      this.timeEl.appendChild(this.meridiemEl);
    }

    this.updateMeridiem(parts);
    this.updateLabel(now);
    this.updateDate(now);
  }

  private createSeparator(): HTMLSpanElement {
    const separator = document.createElement('span');
    separator.className = 'clock__sep';
    separator.setAttribute('aria-hidden', 'true');

    const dotTop = document.createElement('i');
    const dotBottom = document.createElement('i');
    separator.append(dotTop, dotBottom);

    return separator;
  }

  private createCard(digit: string, index: number): HTMLSpanElement {
    const slot = document.createElement('span');
    slot.className = 'flip-card__slot';
    slot.style.setProperty('--i', String(index));

    const card = document.createElement('span');
    card.className = 'flip-card';
    card.setAttribute('aria-hidden', 'true');

    const upper = document.createElement('span');
    upper.className = 'flip-card__half flip-card__half--top';
    const upperDigit = document.createElement('span');
    upperDigit.className = 'flip-card__digit';
    upperDigit.textContent = digit;
    upper.appendChild(upperDigit);

    const lower = document.createElement('span');
    lower.className = 'flip-card__half flip-card__half--bottom';
    const lowerDigit = document.createElement('span');
    lowerDigit.className = 'flip-card__digit';
    lowerDigit.textContent = digit;
    lower.appendChild(lowerDigit);

    const flap = document.createElement('span');
    flap.className = 'flip-card__flap';
    const front = document.createElement('span');
    front.className = 'flip-card__face flip-card__face--front';
    const frontDigit = document.createElement('span');
    frontDigit.className = 'flip-card__digit';
    frontDigit.textContent = digit;
    front.appendChild(frontDigit);
    const back = document.createElement('span');
    back.className = 'flip-card__face flip-card__face--back';
    const backDigit = document.createElement('span');
    backDigit.className = 'flip-card__digit';
    backDigit.textContent = digit;
    back.appendChild(backDigit);
    flap.append(front, back);

    const shade = document.createElement('span');
    shade.className = 'flip-card__shade';

    const hingeLeft = document.createElement('span');
    hingeLeft.className = 'flip-card__hinge flip-card__hinge--left';
    const hingeRight = document.createElement('span');
    hingeRight.className = 'flip-card__hinge flip-card__hinge--right';

    card.append(upper, lower, flap, shade);
    slot.appendChild(card);
    // Hinges live outside the card's 3D context so the rotating flap cannot
    // cover their lower half during the flip.
    slot.append(hingeLeft, hingeRight);

    this.cards.push({
      card,
      flap,
      upper: upperDigit,
      lower: lowerDigit,
      front: frontDigit,
      back: backDigit,
      digit,
    });

    return slot;
  }

  private render(instant: boolean): void {
    const now = new Date();
    const parts = getClockParts(now, this.options());
    const instantUpdate = instant || prefersReducedMotion();
    let changed = false;

    for (let i = 0; i < this.cards.length; i += 1) {
      const card = this.cards[i];
      const target = parts.groups[i];
      if (card === undefined || target === undefined || card.digit === target) continue;

      changed = true;
      if (instantUpdate) {
        this.setDigit(card, target);
      } else {
        this.flipTo(card, target);
      }
    }

    this.lastBucket = timeBucket(now, this.settings.seconds);
    this.updateMeridiem(parts);
    this.updateLabel(now);
    this.updateDate(now);

    if (changed && !instantUpdate) {
      this.sound.play();
    }
  }

  private setDigit(card: FlipCard, digit: string): void {
    if (card.timer !== undefined) {
      clearTimeout(card.timer);
      card.timer = undefined;
    }

    card.digit = digit;
    card.upper.textContent = digit;
    card.lower.textContent = digit;
    card.front.textContent = digit;
    card.back.textContent = digit;
    card.card.classList.remove('is-flipping');
  }

  private flipTo(card: FlipCard, next: string): void {
    if (card.digit === next) return;

    if (prefersReducedMotion()) {
      this.setDigit(card, next);
      return;
    }

    if (card.timer !== undefined) {
      clearTimeout(card.timer);
      card.timer = undefined;
    }

    const previous = card.digit;
    card.digit = next;

    card.upper.textContent = next;
    card.lower.textContent = previous;
    card.front.textContent = previous;
    card.back.textContent = next;

    card.card.classList.remove('is-flipping');
    void card.card.offsetWidth;
    card.card.classList.add('is-flipping');

    card.timer = setTimeout(() => {
      card.timer = undefined;
      card.upper.textContent = next;
      card.lower.textContent = next;
      card.front.textContent = next;
      card.back.textContent = next;
      card.card.classList.remove('is-flipping');
    }, FLIP_SETTLE_MS);
  }

  private updateMeridiem(parts: ClockParts): void {
    if (this.meridiemEl !== null) {
      this.meridiemEl.textContent = parts.meridiem;
    }
  }

  private updateLabel(now: Date): void {
    this.root.setAttribute('aria-label', formatTimeLabel(now, this.options()));
  }

  private updateDate(now: Date): void {
    const visible = this.settings.date;
    this.dateEl.hidden = !visible;
    if (visible) {
      const text = formatDate(now, this.lang);
      if (this.dateEl.textContent !== text) {
        this.dateEl.textContent = text;
      }
      this.dateEl.dateTime = toISODate(now);
    }
  }

  private scheduleTick(): void {
    this.clearTimer();

    let now = new Date();
    if (timeBucket(now, this.settings.seconds) !== this.lastBucket) {
      this.render(true);
      now = new Date();
    }

    const delay = msUntilNextBoundary(now, this.settings.seconds) + TICK_BUFFER_MS;
    const expectedAt = Date.now() + delay;

    this.timer = setTimeout(() => {
      const late = isTickLate(expectedAt, Date.now(), LATE_TICK_MS);
      const hidden = document.visibilityState === 'hidden';
      this.render(late || hidden);
      this.scheduleTick();
    }, delay);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private clearCardTimers(): void {
    for (const card of this.cards) {
      if (card.timer !== undefined) {
        clearTimeout(card.timer);
        card.timer = undefined;
      }
    }
  }
}
