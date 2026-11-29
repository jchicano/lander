import type { ClockFormat, Language } from '../types.ts';

export interface ClockParts {
  hours: string;
  minutes: string;
  seconds: string;
  meridiem: '' | 'AM' | 'PM';
  /** Individual digits in display order, e.g. ['0','7','0','5'] for HH:MM. */
  groups: string[];
}

export interface GetClockPartsOptions {
  format: ClockFormat;
  seconds: boolean;
}

export function pad(value: number): string {
  return value.toString().padStart(2, '0');
}

export function getClockParts(date: Date, opts: GetClockPartsOptions): ClockParts {
  const hours24 = date.getHours();
  let hoursDisplay = hours24;
  let meridiem: '' | 'AM' | 'PM' = '';

  if (opts.format === 12) {
    meridiem = hours24 < 12 ? 'AM' : 'PM';
    hoursDisplay = hours24 % 12;
    if (hoursDisplay === 0) hoursDisplay = 12;
  }

  const hours = pad(hoursDisplay);
  const minutes = pad(date.getMinutes());
  const seconds = pad(date.getSeconds());

  const segments = [hours, minutes];
  if (opts.seconds) segments.push(seconds);

  return {
    hours,
    minutes,
    seconds,
    meridiem,
    groups: segments.join('').split(''),
  };
}

export function formatTimeLabel(date: Date, opts: GetClockPartsOptions): string {
  const parts = getClockParts(date, opts);
  const core = opts.seconds
    ? `${parts.hours}:${parts.minutes}:${parts.seconds}`
    : `${parts.hours}:${parts.minutes}`;
  return parts.meridiem ? `${core} ${parts.meridiem}` : core;
}

export function formatDate(date: Date, lang: Language): string {
  const locale = lang === 'es' ? 'es-ES' : 'en-US';
  const parts = new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
  }).formatToParts(date);

  const value = (type: Intl.DateTimeFormatPartTypes): string =>
    (parts.find((part) => part.type === type)?.value ?? '').replace(/\./g, '').toUpperCase();

  const weekday = value('weekday');
  const day = value('day');
  const month = value('month');

  return lang === 'es' ? `${weekday} ${day} ${month}` : `${weekday} ${month} ${day}`;
}

export function toISODate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function msUntilNextBoundary(date: Date, seconds: boolean): number {
  const ms = date.getMilliseconds();
  if (seconds) {
    return 1000 - ms;
  }
  const sec = date.getSeconds();
  return (60 - sec) * 1000 - ms;
}

/** Identifies the minute or second the clock is currently displaying. */
export function timeBucket(date: Date, seconds: boolean): number {
  return Math.floor(date.getTime() / (seconds ? 1000 : 60_000));
}

/** A tick is late when the timer callback arrives well past its deadline. */
export function isTickLate(expectedAt: number, now: number, toleranceMs = 1000): boolean {
  return now - expectedAt > toleranceMs;
}
