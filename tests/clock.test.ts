import assert from 'node:assert/strict';
import test from 'node:test';

import {
  formatDate,
  formatTimeLabel,
  getClockParts,
  isTickLate,
  msUntilNextBoundary,
  pad,
  timeBucket,
  toISODate,
} from '../src/clock/format.ts';

test('pad zero-pads to two digits', () => {
  assert.equal(pad(0), '00');
  assert.equal(pad(7), '07');
  assert.equal(pad(23), '23');
});

test('12h format maps midnight to 12 AM', () => {
  const parts = getClockParts(new Date(2026, 0, 1, 0, 0, 0), {
    format: 12,
    seconds: false,
  });
  assert.equal(parts.hours, '12');
  assert.equal(parts.minutes, '00');
  assert.equal(parts.meridiem, 'AM');
});

test('12h format maps noon to 12 PM', () => {
  const parts = getClockParts(new Date(2026, 0, 1, 12, 0, 0), {
    format: 12,
    seconds: false,
  });
  assert.equal(parts.hours, '12');
  assert.equal(parts.meridiem, 'PM');
});

test('24h format has no meridiem and pads hours', () => {
  const parts = getClockParts(new Date(2026, 0, 1, 13, 5, 9), {
    format: 24,
    seconds: false,
  });
  assert.equal(parts.hours, '13');
  assert.equal(parts.minutes, '05');
  assert.equal(parts.meridiem, '');
  assert.deepEqual(parts.groups, ['1', '3', '0', '5']);
});

test('seconds grouping appends SS to the digit list', () => {
  const parts = getClockParts(new Date(2026, 0, 1, 7, 5, 9), {
    format: 24,
    seconds: true,
  });
  assert.equal(parts.seconds, '09');
  assert.deepEqual(parts.groups, ['0', '7', '0', '5', '0', '9']);
});

test('date is localized and uppercased for es and en', () => {
  const date = new Date(2026, 10, 28, 13, 5, 9);
  assert.equal(formatDate(date, 'es'), 'SÁB 28 NOV');
  assert.equal(formatDate(date, 'en'), 'SAT NOV 28');
});

test('msUntilNextBoundary targets the next minute', () => {
  assert.equal(msUntilNextBoundary(new Date(2026, 0, 1, 12, 30, 0, 0), false), 60000);
  assert.equal(msUntilNextBoundary(new Date(2026, 0, 1, 12, 30, 15, 250), false), 44750);
});

test('msUntilNextBoundary targets the next second', () => {
  assert.equal(msUntilNextBoundary(new Date(2026, 0, 1, 12, 30, 15, 0), true), 1000);
  assert.equal(msUntilNextBoundary(new Date(2026, 0, 1, 12, 30, 15, 250), true), 750);
});

test('formatTimeLabel builds the full spoken time', () => {
  const date = new Date(2026, 0, 1, 13, 5, 9);
  assert.equal(formatTimeLabel(date, { format: 24, seconds: false }), '13:05');
  assert.equal(formatTimeLabel(date, { format: 12, seconds: true }), '01:05:09 PM');
});

test('toISODate formats a local calendar date', () => {
  assert.equal(toISODate(new Date(2026, 10, 28)), '2026-11-28');
});

test('rollover keeps parts consistent at 23:59:59', () => {
  const parts = getClockParts(new Date(2026, 0, 1, 23, 59, 59), {
    format: 24,
    seconds: true,
  });
  assert.equal(parts.hours, '23');
  assert.equal(parts.minutes, '59');
  assert.equal(parts.seconds, '59');
});

test('timeBucket changes only when the displayed unit changes', () => {
  const start = new Date(2026, 0, 1, 12, 30, 0, 0);
  const sameMinute = new Date(2026, 0, 1, 12, 30, 59, 999);
  const nextMinute = new Date(2026, 0, 1, 12, 31, 0, 0);

  assert.equal(timeBucket(start, false), timeBucket(sameMinute, false));
  assert.notEqual(timeBucket(start, false), timeBucket(nextMinute, false));

  assert.equal(timeBucket(start, true), timeBucket(new Date(2026, 0, 1, 12, 30, 0, 999), true));
  assert.notEqual(timeBucket(start, true), timeBucket(new Date(2026, 0, 1, 12, 30, 1, 0), true));
});

test('isTickLate detects throttled or suspended timers', () => {
  assert.equal(isTickLate(10_000, 10_400, 1000), false);
  assert.equal(isTickLate(10_000, 11_000, 1000), false);
  assert.equal(isTickLate(10_000, 11_001, 1000), true);
  assert.equal(isTickLate(10_000, 70_000, 1000), true);
});

