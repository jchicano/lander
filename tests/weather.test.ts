import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildForecastUrl,
  buildGeocodeUrl,
  FORECAST_TTL_MS,
  GEOCODE_URL,
  parseForecast,
  parseGeocode,
  parseWeatherTrends,
  WeatherService,
  weatherKindFromCode,
  type WeatherStorage,
} from '../src/weather/weather.ts';

function dayTimes(date: string): string[] {
  return Array.from(
    { length: 24 },
    (_, hour) => `${date}T${String(hour).padStart(2, '0')}:00`,
  );
}

const TIMES = [
  ...dayTimes('2026-12-01'),
  ...dayTimes('2026-12-02'),
  ...dayTimes('2026-12-03'),
];

function apparentFor(time: string): number {
  const hour = Number(time.slice(11, 13));
  if (time.startsWith('2026-12-01') && hour === 14) return 6;
  if (time.startsWith('2026-12-02') && hour === 15) return 20;
  if (time.startsWith('2026-12-03') && hour === 15) return 24;
  return 15;
}

function forecastPayload() {
  return {
    current: {
      time: '2026-12-02T14:00',
      temperature_2m: 18.4,
      weather_code: 1,
      apparent_temperature: 18,
    },
    hourly: {
      time: TIMES,
      temperature_2m: TIMES.map((_, index) => 10 + (index % 24)),
      weather_code: TIMES.map((time) => {
        if (time.startsWith('2026-12-02') && time.slice(11, 13) === '17') return 61;
        if (time.startsWith('2026-12-02') && time.slice(11, 13) === '20') return 71;
        if (time.startsWith('2026-12-02') && time.slice(11, 13) === '23') return 95;
        return 3;
      }),
      apparent_temperature: TIMES.map(apparentFor),
    },
  };
}

test('WMO weather codes map to the icon families', () => {
  assert.equal(weatherKindFromCode(0), 'clear');
  assert.equal(weatherKindFromCode(1), 'clear');
  assert.equal(weatherKindFromCode(3), 'clouds');
  assert.equal(weatherKindFromCode(45), 'fog');
  assert.equal(weatherKindFromCode(53), 'drizzle');
  assert.equal(weatherKindFromCode(63), 'rain');
  assert.equal(weatherKindFromCode(82), 'rain');
  assert.equal(weatherKindFromCode(73), 'snow');
  assert.equal(weatherKindFromCode(86), 'snow');
  assert.equal(weatherKindFromCode(96), 'storm');
  assert.equal(weatherKindFromCode(999), 'unknown');
});

test('weather URLs request only the data the strip needs', () => {
  const forecast = new URL(buildForecastUrl(40.4165, -3.70256));
  assert.equal(forecast.origin, 'https://api.open-meteo.com');
  assert.equal(forecast.pathname, '/v1/forecast');
  assert.equal(forecast.searchParams.get('latitude'), '40.4165');
  assert.equal(forecast.searchParams.get('longitude'), '-3.70256');
  assert.equal(
    forecast.searchParams.get('current'),
    'temperature_2m,weather_code,apparent_temperature',
  );
  assert.equal(
    forecast.searchParams.get('hourly'),
    'temperature_2m,weather_code,apparent_temperature',
  );
  assert.equal(forecast.searchParams.get('timezone'), 'auto');
  assert.equal(forecast.searchParams.get('past_days'), '1');

  const geocode = new URL(buildGeocodeUrl('A Coruña', 'es'));
  assert.equal(geocode.origin, 'https://geocoding-api.open-meteo.com');
  assert.equal(geocode.searchParams.get('name'), 'A Coruña');
  assert.equal(geocode.searchParams.get('language'), 'es');
  assert.equal(geocode.searchParams.get('count'), '1');
});

test('parseGeocode reads the first valid result and labels it', () => {
  assert.deepEqual(
    parseGeocode({
      results: [
        {
          name: 'Madrid',
          latitude: 40.4165,
          longitude: -3.70256,
          country: 'España',
        },
      ],
    }),
    {
      latitude: 40.4165,
      longitude: -3.70256,
      name: 'Madrid',
      label: 'Madrid, España',
    },
  );

  assert.equal(parseGeocode({ results: [] }), null);
  assert.equal(parseGeocode({ results: [{ name: 'Broken' }] }), null);
  assert.equal(parseGeocode(null), null);
});

test('parseForecast uses the current reading then 3-hour steps', () => {
  const points = parseForecast(forecastPayload(), 4, 3);

  assert.deepEqual(
    points.map((point) => point.time),
    ['2026-12-02T14:00', '2026-12-02T17:00', '2026-12-02T20:00', '2026-12-02T23:00'],
  );
  assert.deepEqual(
    points.map((point) => point.kind),
    ['clear', 'rain', 'snow', 'storm'],
  );
  assert.equal(points[0]?.temperature, 18.4);
});

test('parseForecast aligns slots to the current hour when the current time has minutes', () => {
  const payload = forecastPayload();
  payload.current.time = '2026-12-02T14:15';

  const points = parseForecast(payload, 4, 3);

  assert.deepEqual(
    points.map((point) => point.time),
    ['2026-12-02T14:15', '2026-12-02T17:00', '2026-12-02T20:00', '2026-12-02T23:00'],
  );
});

test('parseForecast starts the future slots at 02:00 when the current time is 23:15', () => {
  const payload = forecastPayload();
  payload.current.time = '2026-12-02T23:15';

  const points = parseForecast(payload, 3, 3);

  assert.deepEqual(
    points.map((point) => point.time),
    ['2026-12-02T23:15', '2026-12-03T02:00', '2026-12-03T05:00'],
  );
});

test('parseForecast tolerates malformed payloads', () => {
  assert.deepEqual(parseForecast(null), []);
  assert.deepEqual(parseForecast({}), []);
  assert.deepEqual(parseForecast({ hourly: { time: [], temperature_2m: [] } }), []);
});

test('parseWeatherTrends compares feels-like with yesterday and tomorrow', () => {
  assert.deepEqual(parseWeatherTrends(forecastPayload()), { now: 12, tomorrow: 4 });
  assert.deepEqual(parseWeatherTrends(null), { now: null, tomorrow: null });
  assert.deepEqual(parseWeatherTrends({ current: { time: '2026-12-02T14:00' } }), {
    now: null,
    tomorrow: null,
  });
});

test('WeatherService resolves a place name with a postal code', async () => {
  const storage: WeatherStorage | null = null;
  let geocodeName = '';
  let geocodeCount = '';

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.origin === 'https://geocoding-api.open-meteo.com') {
      geocodeName = url.searchParams.get('name') ?? '';
      geocodeCount = url.searchParams.get('count') ?? '';
      const payload = geocodeName === 'testville'
        ? {
            results: [
              {
                name: 'Testville',
                latitude: 1.23456,
                longitude: 2.34567,
                country: 'Testlandia Norte',
              },
              {
                name: 'Testville',
                latitude: 3.45678,
                longitude: 4.56789,
                postcodes: ['12345'],
                country: 'Testlandia Sur',
              },
            ],
          }
        : {};
      return new Response(JSON.stringify(payload), { status: 200 });
    }
    return new Response(JSON.stringify(forecastPayload()), { status: 200 });
  }) as typeof fetch;

  const service = new WeatherService({ storage, fetchImpl });

  const forecast = await service.load('testville, 12345', 'es');
  assert.equal(geocodeName, 'testville');
  assert.ok(Number(geocodeCount) > 1);
  assert.equal(forecast.label, 'Testville, Testlandia Sur');
  assert.equal(forecast.latitude, 3.45678);
  assert.equal(forecast.longitude, 4.56789);
});

test('WeatherService geocodes, caches and reuses the forecast', async () => {
  const data = new Map<string, string>();
  const storage: WeatherStorage = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };

  let calls = 0;
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls += 1;
    const url = String(input);
    if (url.startsWith(GEOCODE_URL)) {
      return new Response(
        JSON.stringify({
          results: [
            { name: 'Madrid', latitude: 40.4165, longitude: -3.70256, country: 'España' },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify(forecastPayload()), { status: 200 });
  }) as typeof fetch;

  let now = 1_000;
  const service = new WeatherService({
    storage,
    fetchImpl,
    now: () => now,
  });

  const forecast = await service.load('Madrid', 'es');
  assert.equal(forecast.label, 'Madrid, España');
  assert.equal(forecast.points.length, 6);
  assert.deepEqual(forecast.trends, { now: 12, tomorrow: 4 });
  assert.equal(calls, 2);

  now += FORECAST_TTL_MS - 1;
  const cached = await service.load('Madrid', 'es');
  assert.equal(cached.fetchedAt, forecast.fetchedAt);
  assert.equal(calls, 2);

  now += 2;
  await service.load('Madrid', 'es');
  assert.equal(calls, 3);
});
