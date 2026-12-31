import { DEFAULT_WEATHER_PLACE, STORAGE_KEYS } from '../config.ts';
import type { Language } from '../types.ts';

export type WeatherKind =
  | 'clear'
  | 'clouds'
  | 'rain'
  | 'drizzle'
  | 'snow'
  | 'storm'
  | 'fog'
  | 'unknown';

export interface WeatherPoint {
  /** Local ISO time from Open-Meteo, for example `2026-12-02T15:00`. */
  time: string;
  temperature: number;
  /** WMO weather code. */
  code: number;
  kind: WeatherKind;
}

export interface WeatherForecast {
  place: string;
  label: string;
  latitude: number;
  longitude: number;
  points: WeatherPoint[];
  /** Feels-like differences: now vs yesterday and tomorrow vs today. */
  trends: WeatherTrends;
  fetchedAt: number;
}

export interface WeatherTrends {
  /** Current apparent temperature minus the same hour yesterday. */
  now: number | null;
  /** Tomorrow's maximum apparent temperature minus today's. */
  tomorrow: number | null;
}

export interface GeocodeResult {
  latitude: number;
  longitude: number;
  name: string;
  label: string;
}

export interface WeatherStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface WeatherServiceOptions {
  storage?: WeatherStorage | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface WeatherCache extends WeatherForecast {
  key: string;
}

export const FORECAST_TTL_MS = 30 * 60 * 1000;
export const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
export const GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';

const WEATHER_KINDS: ReadonlySet<string> = new Set<WeatherKind>([
  'clear',
  'clouds',
  'rain',
  'drizzle',
  'snow',
  'storm',
  'fog',
  'unknown',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function normalizeWeatherPlace(value: string): string {
  return value.trim().replace(/\s+/g, ' ') || DEFAULT_WEATHER_PLACE;
}

/** Maps the WMO code returned by Open-Meteo to one of our icon families. */
export function weatherKindFromCode(code: number): WeatherKind {
  if (code === 0 || code === 1) return 'clear';
  if (code === 2 || code === 3) return 'clouds';
  if (code === 45 || code === 48) return 'fog';
  if (code >= 51 && code <= 57) return 'drizzle';
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 95 && code <= 99) return 'storm';
  return 'unknown';
}

export function buildForecastUrl(latitude: number, longitude: number): string {
  const params = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    current: 'temperature_2m,weather_code,apparent_temperature',
    hourly: 'temperature_2m,weather_code,apparent_temperature',
    timezone: 'auto',
    past_days: '1',
    forecast_days: '2',
  });

  return `${FORECAST_URL}?${params.toString()}`;
}

interface PlaceQuery {
  name: string;
  postalCode: string | null;
}

function parsePlaceQuery(place: string): PlaceQuery {
  const trimmed = place.trim();
  const comma = trimmed.lastIndexOf(',');
  if (comma > 0) {
    const name = trimmed.slice(0, comma).trim();
    const tail = trimmed.slice(comma + 1).trim();
    if (name && /\d/.test(tail) && /^[A-Za-z0-9][A-Za-z0-9 -]{1,9}$/.test(tail)) {
      return { name, postalCode: tail };
    }
  }
  return { name: trimmed, postalCode: null };
}

export function buildGeocodeUrl(
  name: string,
  language: Language = 'en',
  count = 1,
): string {
  const params = new URLSearchParams({
    name: name.trim(),
    count: String(Math.max(1, Math.floor(count))),
    language,
    format: 'json',
  });

  return `${GEOCODE_URL}?${params.toString()}`;
}

export function parseGeocode(
  payload: unknown,
  postalCode: string | null = null,
): GeocodeResult | null {
  if (!isRecord(payload) || !Array.isArray(payload.results) || payload.results.length === 0) {
    return null;
  }

  const wantedPostal = postalCode?.trim().toLowerCase() ?? null;
  const candidates = payload.results;
  let first: Record<string, unknown> | null = null;

  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    if (wantedPostal !== null) {
      const postcodes = Array.isArray(candidate.postcodes) ? candidate.postcodes : [];
      const matches = postcodes.some(
        (value) => typeof value === 'string' && value.trim().toLowerCase() === wantedPostal,
      );
      if (!matches) continue;
    }
    first = candidate;
    break;
  }

  if (!first) return null;

  const latitude = finiteNumber(first.latitude);
  const longitude = finiteNumber(first.longitude);
  const name = typeof first.name === 'string' ? first.name.trim() : '';
  if (latitude === null || longitude === null || !name) return null;

  const country = typeof first.country === 'string' ? first.country.trim() : '';
  const label = [name, country].filter(Boolean).join(', ');

  return { latitude, longitude, name, label };
}

function shiftIso(iso: string, hours: number): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;

  date.setHours(date.getHours() + hours);
  const pad = (value: number): string => String(value).padStart(2, '0');

  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function pointFor(time: string, temperature: number, code: number): WeatherPoint {
  return {
    time,
    temperature,
    code,
    kind: weatherKindFromCode(code),
  };
}

/**
 * Takes the current reading plus the following points at `stepHours` intervals.
 * The API returns local ISO times, so the labels can be read without converting
 * time zones.
 */
export function parseForecast(
  payload: unknown,
  limit = 6,
  stepHours = 3,
): WeatherPoint[] {
  const record = isRecord(payload) ? payload : {};
  const hourly = isRecord(record.hourly) ? record.hourly : {};
  const times = Array.isArray(hourly.time) ? hourly.time : [];
  const temperatures = Array.isArray(hourly.temperature_2m) ? hourly.temperature_2m : [];
  const codes = Array.isArray(hourly.weather_code) ? hourly.weather_code : [];
  const count = Math.min(times.length, temperatures.length, codes.length);
  const rows: WeatherPoint[] = [];

  for (let index = 0; index < count; index += 1) {
    const time = times[index];
    const temperature = finiteNumber(temperatures[index]);
    const code = finiteNumber(codes[index]);
    if (typeof time !== 'string' || temperature === null || code === null) continue;
    rows.push(pointFor(time, temperature, code));
  }

  const wanted = Math.max(1, Math.floor(limit));
  const step = Math.max(1, Math.floor(stepHours));
  const current = isRecord(record.current) ? record.current : {};
  const currentTime = typeof current.time === 'string' ? current.time : '';
  const currentTemperature = finiteNumber(current.temperature_2m);
  const currentCode = finiteNumber(current.weather_code);
  const points: WeatherPoint[] = [];

  if (currentTime && currentTemperature !== null && currentCode !== null) {
    points.push(pointFor(currentTime, currentTemperature, currentCode));
  }

  let start = 0;
  if (currentTime) {
    const target = shiftIso(`${currentTime.slice(0, 13)}:00`, step);
    start =
      target === null
        ? 0
        : rows.findIndex((row) => row.time >= target);
    if (start < 0) start = rows.length;
  }

  for (let index = start; index < rows.length && points.length < wanted; index += step) {
    const point = rows[index];
    if (point) points.push(point);
  }

  return points;
}

/**
 * Compares feels-like temperatures: the current reading with the same hour
 * yesterday, and tomorrow's daily maximum with today's. Missing values yield
 * null so the UI can omit the indicator.
 */
export function parseWeatherTrends(payload: unknown): WeatherTrends {
  const record = isRecord(payload) ? payload : {};
  const current = isRecord(record.current) ? record.current : {};
  const hourly = isRecord(record.hourly) ? record.hourly : {};
  const times = Array.isArray(hourly.time) ? hourly.time : [];
  const apparent = Array.isArray(hourly.apparent_temperature)
    ? hourly.apparent_temperature
    : [];
  const count = Math.min(times.length, apparent.length);
  const currentTime = typeof current.time === 'string' ? current.time : '';
  const currentApparent = finiteNumber(current.apparent_temperature);

  let now: number | null = null;
  if (currentTime && currentApparent !== null) {
    const yesterday = shiftIso(`${currentTime.slice(0, 13)}:00`, -24)?.slice(0, 13);
    if (yesterday) {
      for (let index = 0; index < count; index += 1) {
        const time = times[index];
        if (typeof time !== 'string' || time.slice(0, 13) !== yesterday) continue;
        const value = finiteNumber(apparent[index]);
        if (value !== null) {
          now = currentApparent - value;
          break;
        }
      }
    }
  }

  let tomorrow: number | null = null;
  if (currentTime) {
    const todayDate = currentTime.slice(0, 10);
    const tomorrowDate = shiftIso(`${todayDate}T12:00`, 24)?.slice(0, 10);
    if (tomorrowDate) {
      let todayMax: number | null = null;
      let tomorrowMax: number | null = null;

      for (let index = 0; index < count; index += 1) {
        const time = times[index];
        const value = finiteNumber(apparent[index]);
        if (typeof time !== 'string' || value === null) continue;

        const date = time.slice(0, 10);
        if (date === todayDate) {
          todayMax = todayMax === null ? value : Math.max(todayMax, value);
        } else if (date === tomorrowDate) {
          tomorrowMax = tomorrowMax === null ? value : Math.max(tomorrowMax, value);
        }
      }

      if (todayMax !== null && tomorrowMax !== null) {
        tomorrow = tomorrowMax - todayMax;
      }
    }
  }

  return { now, tomorrow };
}

function isWeatherPoint(value: unknown): value is WeatherPoint {
  if (!isRecord(value)) return false;
  return (
    typeof value.time === 'string' &&
    finiteNumber(value.temperature) !== null &&
    finiteNumber(value.code) !== null &&
    typeof value.kind === 'string' &&
    WEATHER_KINDS.has(value.kind)
  );
}

function isWeatherTrends(value: unknown): value is WeatherTrends {
  if (!isRecord(value)) return false;
  return (
    (value.now === null || finiteNumber(value.now) !== null) &&
    (value.tomorrow === null || finiteNumber(value.tomorrow) !== null)
  );
}

function isWeatherCache(value: unknown): value is WeatherCache {
  if (!isRecord(value)) return false;
  return (
    typeof value.key === 'string' &&
    typeof value.place === 'string' &&
    typeof value.label === 'string' &&
    finiteNumber(value.latitude) !== null &&
    finiteNumber(value.longitude) !== null &&
    finiteNumber(value.fetchedAt) !== null &&
    isWeatherTrends(value.trends) &&
    Array.isArray(value.points) &&
    value.points.length > 0 &&
    value.points.every(isWeatherPoint)
  );
}

function defaultStorage(): WeatherStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export class WeatherService {
  private readonly storage: WeatherStorage | null;
  private readonly fetchImpl: typeof fetch | null;
  private readonly now: () => number;
  private memory: WeatherCache | null = null;

  constructor(options: WeatherServiceOptions = {}) {
    this.storage = options.storage === undefined ? defaultStorage() : options.storage;
    this.fetchImpl =
      options.fetchImpl ??
      (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    this.now = options.now ?? (() => Date.now());
  }

  async load(place: string, language: Language): Promise<WeatherForecast> {
    const normalized = normalizeWeatherPlace(place);
    const key = `${normalized.toLowerCase()}|${language}`;
    const cached = this.read();
    if (cached && cached.key === key && this.now() - cached.fetchedAt < FORECAST_TTL_MS) {
      return cached;
    }

    let latitude = cached?.key === key ? cached.latitude : null;
    let longitude = cached?.key === key ? cached.longitude : null;
    let label = cached?.key === key ? cached.label : '';

    if (latitude === null || longitude === null) {
      const geocode = await this.geocode(normalized, language);
      latitude = geocode.latitude;
      longitude = geocode.longitude;
      label = geocode.label;
    }

    if (!this.fetchImpl) throw new Error('Weather fetch is unavailable');

    try {
      const response = await this.fetchImpl(buildForecastUrl(latitude, longitude));
      if (!response.ok) throw new Error(`Weather request failed: ${response.status}`);

      const payload: unknown = await response.json();
      const points = parseForecast(payload);
      if (points.length === 0) throw new Error('Weather response is empty');

      const next: WeatherCache = {
        key,
        place: normalized,
        label: label || normalized,
        latitude,
        longitude,
        points,
        trends: parseWeatherTrends(payload),
        fetchedAt: this.now(),
      };
      this.write(next);
      return next;
    } catch (error) {
      if (cached?.key === key) return cached;
      throw error;
    }
  }

  private async geocode(place: string, language: Language): Promise<GeocodeResult> {
    if (!this.fetchImpl) throw new Error('Weather fetch is unavailable');

    const query = parsePlaceQuery(place);
    const response = await this.fetchImpl(
      buildGeocodeUrl(query.name, language, query.postalCode ? 20 : 1),
    );
    if (!response.ok) throw new Error(`Geocoding request failed: ${response.status}`);

    const payload: unknown = await response.json();
    const result = parseGeocode(payload, query.postalCode);
    if (!result) throw new Error('Weather place not found');
    return result;
  }

  private read(): WeatherCache | null {
    if (this.memory) return this.memory;
    if (!this.storage) return null;

    try {
      const raw = this.storage.getItem(STORAGE_KEYS.weather);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return isWeatherCache(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private write(cache: WeatherCache): void {
    this.memory = cache;
    if (!this.storage) return;

    try {
      this.storage.setItem(STORAGE_KEYS.weather, JSON.stringify(cache));
    } catch {
      // Storage can be blocked or full; the in-memory cache still works.
    }
  }
}
