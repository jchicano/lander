import { DEFAULT_WEATHER_PLACE } from '../config.ts';
import type { Language, Settings } from '../types.ts';
import {
  createTranslator,
  type MessageKey,
  type Translator,
} from '../settings/i18n.ts';
import {
  normalizeWeatherPlace,
  WeatherService,
  type WeatherForecast,
  type WeatherKind,
  type WeatherPoint,
} from '../weather/weather.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';

const KIND_KEYS: Record<WeatherKind, MessageKey> = {
  clear: 'weather.kind.clear',
  clouds: 'weather.kind.clouds',
  rain: 'weather.kind.rain',
  drizzle: 'weather.kind.drizzle',
  snow: 'weather.kind.snow',
  storm: 'weather.kind.storm',
  fog: 'weather.kind.fog',
  unknown: 'weather.kind.unknown',
};

function svgElement(doc: Document, tag: string, attributes: Record<string, string>): SVGElement {
  const element = doc.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function cloud(doc: Document, svg: SVGElement, top = 0): void {
  svg.appendChild(
    svgElement(doc, 'path', {
      d: `M7 ${18 + top}h9a3.5 3.5 0 0 0 .4-7A5 5 0 0 0 7 ${9.7 + top} 4.2 4.2 0 0 0 7 ${18 + top}Z`,
    }),
  );
}

/** Small, original line icons, tuned for the weather strip instead of a CDN. */
function createWeatherIcon(doc: Document, kind: WeatherKind): SVGElement {
  const svg = svgElement(doc, 'svg', {
    viewBox: '0 0 24 24',
    class: `weather-preview__icon weather-preview__icon--${kind}`,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.6',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });

  switch (kind) {
    case 'clear':
      svg.appendChild(
        svgElement(doc, 'circle', { cx: '12', cy: '12', r: '3.4' }),
      );
      for (const [x1, y1, x2, y2] of [
        ['12', '2.6', '12', '4.6'],
        ['12', '19.4', '12', '21.4'],
        ['2.6', '12', '4.6', '12'],
        ['19.4', '12', '21.4', '12'],
        ['5.4', '5.4', '6.8', '6.8'],
        ['17.2', '17.2', '18.6', '18.6'],
        ['18.6', '5.4', '17.2', '6.8'],
        ['6.8', '17.2', '5.4', '18.6'],
      ] as const) {
        svg.appendChild(svgElement(doc, 'path', { d: `M${x1} ${y1}L${x2} ${y2}` }));
      }
      break;
    case 'clouds':
      cloud(doc, svg);
      svg.appendChild(svgElement(doc, 'path', { d: 'M5 20h9' }));
      break;
    case 'rain':
      cloud(doc, svg);
      for (const x of ['8', '12', '16']) {
        svg.appendChild(svgElement(doc, 'path', { d: `M${x} 18.8l-.8 2.6` }));
      }
      break;
    case 'drizzle':
      cloud(doc, svg);
      for (const x of ['9', '14']) {
        svg.appendChild(svgElement(doc, 'path', { d: `M${x} 19.2l-.5 1.6` }));
      }
      break;
    case 'snow':
      cloud(doc, svg);
      for (const [x, y] of [
        ['8.5', '20'],
        ['12', '21'],
        ['15.5', '20'],
      ] as const) {
        svg.appendChild(
          svgElement(doc, 'circle', {
            cx: x,
            cy: y,
            r: '0.8',
            fill: 'currentColor',
            stroke: 'none',
          }),
        );
      }
      break;
    case 'storm':
      cloud(doc, svg);
      svg.appendChild(
        svgElement(doc, 'path', {
          d: 'M13 16l-2.2 3.3h2.1l-1 3 3.7-4.5h-2.1l1-1.8Z',
        }),
      );
      break;
    case 'fog':
      cloud(doc, svg, -1.5);
      for (const y of ['19', '21.5']) {
        svg.appendChild(svgElement(doc, 'path', { d: `M4.5 ${y}h15` }));
      }
      break;
    case 'unknown':
      cloud(doc, svg);
      break;
  }

  return svg;
}

function formatHour(time: string): string {
  const match = /T(\d{2}):(\d{2})/.exec(time);
  return match ? `${match[1]}:${match[2]}` : time;
}

export interface WeatherPreviewOptions {
  document?: Document;
  settings: Settings;
  service?: WeatherService;
}

/**
 * Compact forecast revealed when the user scrolls up from the clock. It only
 * asks Open-Meteo for data when it is actually shown, and caches the result in
 * localStorage for the next reveal.
 */
export class WeatherPreview {
  readonly element: HTMLElement;

  private readonly doc: Document;
  private readonly service: WeatherService;
  private settings: Settings;
  private t: Translator;
  private forecast: WeatherForecast | null = null;
  private status: 'idle' | 'loading' | 'error' = 'idle';
  private requestToken = 0;
  private visible = false;

  constructor(options: WeatherPreviewOptions) {
    this.doc = options.document ?? document;
    this.settings = options.settings;
    this.service = options.service ?? new WeatherService();
    this.t = createTranslator(this.settings.ui.language);

    this.element = this.doc.createElement('section');
    this.element.className = 'weather-preview';
    this.element.setAttribute('aria-label', this.t('weather.title'));
    this.element.setAttribute('aria-hidden', 'true');
    this.element.inert = true;

    this.render();
  }

  setSettings(settings: Settings): void {
    const placeChanged = settings.weather.place !== this.settings.weather.place;
    const languageChanged = settings.ui.language !== this.settings.ui.language;

    this.settings = settings;
    if (languageChanged) this.t = createTranslator(settings.ui.language);

    if (!settings.weather.enabled) {
      this.hide();
    } else if (placeChanged) {
      this.forecast = null;
      this.status = 'idle';
      this.requestToken += 1;
      if (this.visible) this.load();
    } else if (languageChanged && this.visible) {
      this.load();
    }

    this.element.setAttribute('aria-label', this.t('weather.title'));
    this.render();
  }

  isEnabled(): boolean {
    return this.settings.weather.enabled;
  }

  isVisible(): boolean {
    return this.visible;
  }

  show(): void {
    if (!this.settings.weather.enabled || this.visible) return;

    this.visible = true;    this.element.classList.add('is-visible');
    this.element.removeAttribute('aria-hidden');
    this.element.inert = false;

    if (!this.forecast) this.status = 'loading';
    this.render();
    void this.load();
  }

  hide(): void {
    this.visible = false;
    this.element.classList.remove('is-visible');
    this.element.setAttribute('aria-hidden', 'true');
    this.element.inert = true;
  }

  destroy(): void {
    this.requestToken += 1;
    this.element.remove();
  }

  private async load(): Promise<void> {
    const place = normalizeWeatherPlace(this.settings.weather.place);
    const language: Language = this.settings.ui.language;
    const token = ++this.requestToken;

    if (!this.forecast) {
      this.status = 'loading';
      this.render();
    }

    try {
      const forecast = await this.service.load(place, language);
      if (token !== this.requestToken) return;
      this.forecast = forecast;
      this.status = 'idle';
    } catch {
      if (token !== this.requestToken) return;
      if (!this.forecast) this.status = 'error';
    }

    this.render();
  }

  private render(): void {
    this.element.textContent = '';

    const inner = this.doc.createElement('div');
    inner.className = 'weather-preview__inner';

    const head = this.doc.createElement('div');
    head.className = 'weather-preview__head';

    const title = this.doc.createElement('span');
    title.className = 'weather-preview__title';
    title.textContent = this.t('weather.title');

    const place = this.doc.createElement('span');
    place.className = 'weather-preview__place';
    place.textContent =
      this.forecast?.label ||
      normalizeWeatherPlace(this.settings.weather.place || DEFAULT_WEATHER_PLACE);

    const trends = this.doc.createElement('span');
    trends.className = 'weather-preview__trends';

    const nowTrend = this.trendChip('now', this.forecast?.trends.now ?? null);
    if (nowTrend) trends.appendChild(nowTrend);

    const tomorrowTrend = this.trendChip('tomorrow', this.forecast?.trends.tomorrow ?? null);
    if (tomorrowTrend) trends.appendChild(tomorrowTrend);

    const credit = this.doc.createElement('a');
    credit.className = 'weather-preview__credit';
    credit.href = 'https://open-meteo.com/';
    credit.target = '_blank';
    credit.rel = 'noopener noreferrer';
    credit.textContent = 'Open-Meteo';
    credit.title = this.t('weather.credit');

    head.append(title, place);
    if (nowTrend || tomorrowTrend) head.appendChild(trends);
    head.appendChild(credit);
    inner.appendChild(head);

    if (this.forecast && this.forecast.points.length > 0) {
      inner.appendChild(this.renderRail(this.forecast.points));
    } else {
      const status = this.doc.createElement('p');
      status.className = 'weather-preview__status';
      if (this.status === 'error') {
        status.classList.add('weather-preview__status--error');
        status.textContent = this.t('weather.error');
      } else {
        status.textContent = this.t('weather.loading');
      }
      inner.appendChild(status);
    }

    this.element.appendChild(inner);
  }

  private trendChip(kind: 'now' | 'tomorrow', delta: number | null): HTMLElement | null {
    if (delta === null || !Number.isFinite(delta)) return null;

    const rounded = Math.round(Math.abs(delta));
    const tone = rounded === 0 ? 'equal' : delta > 0 ? 'warm' : 'cold';
    const key: MessageKey =
      rounded === 0
        ? kind === 'now'
          ? 'weather.trend.nowEqual'
          : 'weather.trend.tomorrowEqual'
        : delta > 0
          ? kind === 'now'
            ? 'weather.trend.nowWarm'
            : 'weather.trend.tomorrowWarm'
          : kind === 'now'
            ? 'weather.trend.nowCold'
            : 'weather.trend.tomorrowCold';

    const chip = this.doc.createElement('span');
    chip.className = `weather-preview__trend weather-preview__trend--${tone}`;
    chip.textContent = this.t(key, { delta: rounded });
    chip.title = `${this.t('weather.feels')}: ${chip.textContent}`;

    return chip;
  }

  private renderRail(points: readonly WeatherPoint[]): HTMLUListElement {
    const rail = this.doc.createElement('ul');
    rail.className = 'weather-preview__rail';
    rail.style.setProperty('--weather-count', String(points.length));

    points.forEach((point, index) => {
      const item = this.doc.createElement('li');
      item.className = 'weather-preview__item';

      const time = this.doc.createElement('span');
      time.className = 'weather-preview__time';
      time.textContent = index === 0 ? this.t('weather.now') : formatHour(point.time);

      const icon = this.doc.createElement('span');
      icon.className = 'weather-preview__icon-wrap';
      icon.appendChild(createWeatherIcon(this.doc, point.kind));

      const temperature = this.doc.createElement('span');
      temperature.className = 'weather-preview__temp';
      temperature.textContent = `${Math.round(point.temperature)}°`;

      const label = `${time.textContent}, ${this.t(KIND_KEYS[point.kind])}, ${temperature.textContent}`;
      item.title = label;
      item.setAttribute('aria-label', label);

      item.append(time, icon, temperature);
      rail.appendChild(item);
    });

    return rail;
  }
}
