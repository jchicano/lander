export type Language = 'es' | 'en';

export type ClockFormat = 12 | 24;

export type SearchEngine = 'google' | 'duckduckgo';

export interface Link {
  id: string;
  name: string;
  url: string;
  key?: string;
  category?: string;
  search?: string;
  keywords?: string[];
  featured?: boolean;
  color?: string;
}

export interface ClockSettings {
  format: ClockFormat;
  seconds: boolean;
  date: boolean;
  flaps: boolean;
  cascade: boolean;
  sound: boolean;
  volume: number;
  scale: number;
}

export interface SearchSettings {
  engine: SearchEngine;
  suggestions: boolean;
  suggestionsLimit: number;
  newTab: boolean;
  instantRedirect: boolean;
}

export interface UiSettings {
  language: Language;
  dimAfterMinutes: number;
  idleAfterSeconds: number;
  showFavicons: boolean;
}

export interface WeatherSettings {
  enabled: boolean;
  place: string;
}

export interface Settings {
  version: 1;
  clock: ClockSettings;
  search: SearchSettings;
  ui: UiSettings;
  weather: WeatherSettings;
}

export interface HistoryEntry {
  query: string;
  count: number;
  lastUsed: number;
}

export interface LanderExport {
  version: 1;
  exportedAt: string;
  settings: Settings;
  links: Link[];
  history: HistoryEntry[];
}
