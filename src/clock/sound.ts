export interface SoundOptions {
  enabled: boolean;
  volume: number;
}

export interface FlipSound {
  /** Resumes/creates the audio context from within a user gesture. */
  unlock(): void;
  play(): void;
  update(enabled: boolean, volume: number): void;
}

type AudioContextConstructor = new () => AudioContext;

function audioContextConstructor(): AudioContextConstructor | null {
  const scope = globalThis as unknown as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function playClick(context: AudioContext, volume: number): void {
  if (volume <= 0) return;

  const now = context.currentTime;
  const duration = 0.035;
  const frames = Math.max(1, Math.floor(context.sampleRate * duration));
  const buffer = context.createBuffer(1, frames, context.sampleRate);
  const data = buffer.getChannelData(0);

  for (let index = 0; index < frames; index += 1) {
    const decay = 1 - index / frames;
    data[index] = (Math.random() * 2 - 1) * decay ** 3;
  }

  const source = context.createBufferSource();
  source.buffer = buffer;

  const filter = context.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = 2200;
  filter.Q.value = 0.9;

  const gain = context.createGain();
  gain.gain.setValueAtTime(Math.max(0.0001, volume * 0.6), now);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

  source.connect(filter).connect(gain).connect(context.destination);
  source.start(now);
  source.stop(now + duration);
}

/**
 * Synthesized flip click. No assets and no network: a short filtered noise
 * burst whose gain follows the stored volume. The context is created lazily and
 * resumed from the first user gesture; a blocked context stays silent.
 */
export function createSound(options: SoundOptions): FlipSound {
  let enabled = options.enabled;
  let volume = clampVolume(options.volume);
  let context: AudioContext | null = null;
  let unavailable = false;

  function ensureContext(): AudioContext | null {
    if (context) return context;
    if (unavailable) return null;

    const Constructor = audioContextConstructor();
    if (!Constructor) {
      unavailable = true;
      return null;
    }

    try {
      context = new Constructor();
    } catch {
      unavailable = true;
      context = null;
    }

    return context;
  }

  function unlock(): void {
    const audio = ensureContext();
    if (!audio) return;

    if (audio.state === 'suspended') {
      void audio.resume().catch(() => {
        // Autoplay policies can reject resume until a later gesture.
      });
    }
  }

  function play(): void {
    if (!enabled) return;

    const audio = ensureContext();
    if (!audio) return;

    if (audio.state === 'suspended') unlock();

    try {
      playClick(audio, volume);
    } catch {
      // A context that was closed or blocked must never break the clock.
    }
  }

  function update(nextEnabled: boolean, nextVolume: number): void {
    enabled = nextEnabled;
    volume = clampVolume(nextVolume);
  }

  return { unlock, play, update };
}
