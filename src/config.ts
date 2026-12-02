import type { Link, Settings } from './types.ts';

export const STORAGE_KEYS = {
  settings: 'lander.settings.v1',
  links: 'lander.links.v1',
  history: 'lander.history.v1',
  weather: 'lander.weather.v1',
} as const;

export const DEFAULT_CATEGORY = 'Other';

/** Used when the weather preview is enabled without a city. */
export const DEFAULT_WEATHER_PLACE = 'Madrid';

export const SEARCH_ENGINES = {
  google: {
    name: 'Google',
    url: 'https://www.google.com/search?q={}',
  },
  duckduckgo: {
    name: 'DuckDuckGo',
    url: 'https://duckduckgo.com/?q={}',
  },
} as const;

export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  clock: {
    format: 24,
    seconds: false,
    date: true,
    flaps: true,
    cascade: true,
    sound: false,
    volume: 0.25,
    scale: 1,
  },
  search: {
    engine: 'google',
    suggestions: true,
    suggestionsLimit: 4,
    newTab: false,
    instantRedirect: false,
  },
  ui: {
    language: 'en',
    dimAfterMinutes: 0,
    idleAfterSeconds: 30,
    showFavicons: true,
  },
  weather: {
    enabled: false,
    place: DEFAULT_WEATHER_PLACE,
  },
};

export const DEFAULT_SUGGESTIONS: Record<string, string[]> = {
  g: ['gist.github.com', 'g/trending', 'g/issues', 'g/pulls'],
  r: ['r/r/webdev', 'r/r/web_design', 'r/r/coding', 'r/r/FrontEnd'],
};

/**
 * Every named command from tilde's default list is shown on the home page, in
 * the same order, so lander opens with the same markers. The bookmarks editor
 * exposes the same flag as "Show on home"; the palette still indexes every
 * link.
 */
export const FEATURED_LINK_IDS: ReadonlySet<string> = new Set([
  'claude',
  'convex',
  'discord',
  'cloudflare',
  'github',
  'proton',
  'quickbooks',
  'reddit',
  'slack',
  'ticktick',
  'tailscale',
  'youtube',
]);

/**
 * Default accent colors for the markers. They are plain hex values so the
 * browser can use them safely as CSS backgrounds and borders.
 */
export const DEFAULT_LINK_COLORS: Readonly<Record<string, string>> = {
  claude: '#d97757',
  convex: '#f3b01c',
  discord: '#5865f2',
  cloudflare: '#f38020',
  github: '#6dabd6',
  proton: '#6d4aff',
  quickbooks: '#2ca01c',
  reddit: '#ff4500',
  slack: '#36c5f0',
  ticktick: '#4772fa',
  tailscale: '#7c8798',
  youtube: '#ff0000',
};

/**
 * The named commands from the original tilde repository, in the same order.
 * Nested commands and the author's self-hosted `x/...` services are not
 * markers, so they are intentionally left out.
 */
const BASE_LINKS: Link[] = [
  {
    id: 'claude',
    name: 'Claude',
    key: 'a',
    category: 'AI',
    url: 'https://claude.ai/new',
    search: '/new?q={}',
    keywords: ['anthropic', 'ai', 'chat'],
  },
  {
    id: 'convex',
    name: 'Convex',
    key: 'c',
    category: 'Work',
    url: 'https://dashboard.convex.dev',
    keywords: ['backend', 'database'],
  },
  {
    id: 'discord',
    name: 'Discord',
    key: 'd',
    category: 'Social',
    url: 'https://discord.com/channels/@me',
    keywords: ['chat', 'voice'],
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    key: 'f',
    category: 'Work',
    url: 'https://dash.cloudflare.com',
    keywords: ['dns', 'cdn', 'infra'],
  },
  {
    id: 'github',
    name: 'GitHub',
    key: 'g',
    category: 'Work',
    url: 'https://github.com',
    search: '/search?q={}',
    keywords: ['git', 'code', 'repos'],
  },
  {
    id: 'proton',
    name: 'Proton',
    key: 'p',
    category: 'Work',
    url: 'https://mail.proton.me/u/0/inbox',
    keywords: ['mail', 'email', 'privacy'],
  },
  {
    id: 'quickbooks',
    name: 'QuickBooks',
    key: 'q',
    category: 'Work',
    url: 'https://qbo.intuit.com',
    keywords: ['accounting', 'invoices', 'finance'],
  },
  {
    id: 'reddit',
    name: 'Reddit',
    key: 'r',
    category: 'Social',
    url: 'https://www.reddit.com',
    search: '/search?q={}',
    keywords: ['subreddits', 'forum'],
  },
  {
    id: 'slack',
    name: 'Slack',
    key: 's',
    category: 'Work',
    url: 'https://app.slack.com/client/T03VB9LJ0AF',
    keywords: ['chat', 'team'],
  },
  {
    id: 'ticktick',
    name: 'TickTick',
    key: 't',
    category: 'Work',
    url: 'https://ticktick.com/webapp/#q/today/tasks',
    keywords: ['tasks', 'todo', 'productivity'],
  },
  {
    id: 'tailscale',
    name: 'Tailscale',
    key: 'x',
    category: 'Work',
    url: 'https://login.tailscale.com/admin',
    keywords: ['vpn', 'network'],
  },
  {
    id: 'youtube',
    name: 'YouTube',
    key: 'y',
    category: 'Media',
    url: 'https://www.youtube.com/feed/subscriptions',
    search: '/results?search_query={}',
    keywords: ['video', 'videos', 'music'],
  },
];

/** Defaults keep their order; featured entries gain the home flag and colors. */
export const DEFAULT_LINKS: Link[] = BASE_LINKS.map((link) => {
  const color = DEFAULT_LINK_COLORS[link.id];
  return {
    ...link,
    ...(FEATURED_LINK_IDS.has(link.id) ? { featured: true } : {}),
    ...(color ? { color } : {}),
  };
});
