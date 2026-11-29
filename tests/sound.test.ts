import assert from 'node:assert/strict';
import test from 'node:test';

import { createSound } from '../src/clock/sound.ts';

test('sound stays silent and safe without an AudioContext', () => {
  const sound = createSound({ enabled: true, volume: 0.5 });

  assert.doesNotThrow(() => sound.unlock());
  assert.doesNotThrow(() => sound.play());

  sound.update(false, 0);
  assert.doesNotThrow(() => sound.play());
});

test('out-of-range volumes are clamped without throwing', () => {
  const sound = createSound({ enabled: true, volume: 9 });
  assert.doesNotThrow(() => sound.play());

  sound.update(true, -4);
  assert.doesNotThrow(() => sound.play());
});
