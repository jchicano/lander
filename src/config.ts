import type { Link, Settings } from './types.ts';

export const STORAGE_KEYS = {
  settings: 'lander.settings.v1',
  links: 'lander.links.v1',
  history: 'lander.history.v1',
} as const;

export const DEFAULT_CATEGORY = 'Other';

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
    showFavicons: false,
  },
};

export const DEFAULT_SUGGESTIONS: Record<string, string[]> = {
  g: ['gist.github.com', 'g/trending', 'g/issues', 'g/pulls'],
  r: ['r/r/webdev', 'r/r/web_design', 'r/r/coding', 'r/r/FrontEnd'],
  t: ['t/explore', 't/notifications', 't/messages', 't/profile'],
};

/**
 * Curated subset shown on the home page below the clock. The bookmarks editor
 * exposes the same flag as "Show on home"; the palette still indexes every
 * link.
 */
export const FEATURED_LINK_IDS: ReadonlySet<string> = new Set([
  'github',
  'reddit',
  'twitter',
  'spotify',
  'steam',
  'product-hunt',
  'xataka',
  'forocoches',
]);

/**
 * Default accent colors, derived from the original tilde command palette.
 * They are plain hex values so the browser can use them safely as CSS
 * backgrounds and borders.
 */
export const DEFAULT_LINK_COLORS: Readonly<Record<string, string>> = {
  github: '#6dabd6',
  codepen: '#444857',
  dev: '#f0f17d',
  reddit: '#ff4500',
  twitter: '#1da1f2',
  discord: '#5865f2',
  spotify: '#1db954',
  dixmax: '#ff9113',
  trakt: '#ed1c24',
  feedly: '#2bb24c',
  'product-hunt': '#da552f',
  xataka: '#78a432',
  forocoches: '#d90000',
  burbuja: '#166eac',
  bhw: '#d7a11a',
  steam: '#0e578f',
  '9gag': '#383838',
  raindrop: '#21cceb',
  steamgifts: '#2e3c7d',
};

const BASE_LINKS: Link[] = [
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
    id: 'codepen',
    name: 'CodePen',
    key: 'c',
    category: 'Work',
    url: 'https://codepen.io',
    search: '/search/pens?q={}',
    keywords: ['pens', 'frontend'],
  },
  {
    id: 'dev',
    name: 'DEV',
    key: 'd',
    category: 'Work',
    url: 'https://dev.to',
    search: '/search?q={}',
    keywords: ['blog', 'articles'],
  },
  {
    id: 'reddit',
    name: 'Reddit',
    key: 'r',
    category: 'Lurk',
    url: 'https://www.reddit.com',
    search: '/search?q={}',
    keywords: ['subreddits'],
  },
  {
    id: 'twitter',
    name: 'Twitter',
    key: 't',
    category: 'Lurk',
    url: 'https://www.twitter.com',
    search: '/search?q={}',
    keywords: ['x', 'social'],
  },
  {
    id: 'discord',
    name: 'Discord',
    key: 'i',
    category: 'Lurk',
    url: 'https://discord.com/app',
    keywords: ['chat', 'voice'],
  },
  {
    id: 'spotify',
    name: 'Spotify',
    key: 'S',
    category: 'Media',
    url: 'https://open.spotify.com',
    search: '/search/{}',
    keywords: ['music', 'podcasts'],
  },
  {
    id: 'dixmax',
    name: 'DixMax',
    key: 'D',
    category: 'Media',
    url: 'https://dixmax.cc',
    search: '/?view=search&q={}',
    keywords: ['movies', 'series', 'streaming'],
  },
  {
    id: 'trakt',
    name: 'Trakt',
    key: 'T',
    category: 'Media',
    url: 'https://trakt.tv',
    search: '/search?query={}',
    keywords: ['tv', 'movies', 'tracking'],
  },
  {
    id: 'feedly',
    name: 'Feedly',
    key: 'F',
    category: 'Read',
    url: 'https://feedly.com/i',
    search: '/discover/sources/search/topic/{}',
    keywords: ['rss', 'news'],
  },
  {
    id: 'product-hunt',
    name: 'Product Hunt',
    key: 'p',
    category: 'Read',
    url: 'https://www.producthunt.com',
    search: '/search?q={}',
    keywords: ['hunt', 'products', 'startups'],
  },
  {
    id: 'xataka',
    name: 'Xataka',
    key: 'x',
    category: 'Read',
    url: 'https://www.xataka.com',
    keywords: ['tech', 'news', 'spanish'],
  },
  {
    id: 'forocoches',
    name: 'ForoCoches',
    key: 'f',
    category: 'Forums',
    url: 'https://forocoches.com',
    keywords: ['fc', 'forum'],
  },
  {
    id: 'burbuja',
    name: 'Burbuja',
    key: 'b',
    category: 'Forums',
    url: 'https://www.burbuja.info/inmobiliaria/forums/#',
    keywords: ['real-estate', 'forum'],
  },
  {
    id: 'bhw',
    name: 'BHW',
    key: 'B',
    category: 'Forums',
    url: 'https://www.blackhatworld.com/',
    keywords: ['seo', 'marketing', 'forum'],
  },
  {
    id: 'steam',
    name: 'Steam',
    key: 's',
    category: 'Personal',
    url: 'https://store.steampowered.com',
    search: '/search/?term={}',
    keywords: ['games', 'gaming'],
  },
  {
    id: '9gag',
    name: '9GAG',
    key: '9',
    category: 'Personal',
    url: 'https://9gag.com',
    search: '/search/?query={}',
    keywords: ['memes', 'fun'],
  },
  {
    id: 'raindrop',
    name: 'Raindrop',
    key: '-',
    category: 'Personal',
    url: 'https://app.raindrop.io/my/-1',
    keywords: ['bookmarks', 'links'],
  },
  {
    id: 'steamgifts',
    name: 'SteamGifts',
    key: 'sg',
    category: 'Personal',
    url: 'https://steamgifts.com',
    search: '/giveaways/search?q={}',
    keywords: ['giveaways', 'steam'],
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
