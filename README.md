# lander

A personal startpage with a Fliqlo-inspired flip clock and tilde's keyboard
mechanics. Built with Vite + TypeScript, without frameworks or runtime
dependencies.

![lander: flip clock and date on a black background](docs/screenshot.png)

![lander: curated main bookmarks grid below the clock](docs/bookmarks.png)

> **Preliminary version.** The public version is a work in progress: the clock,
> palette, settings and bookmark editor already work, but the API and stored
> data may change before version 1.0.

lander fills the window with a large flip clock and the date below. There is no
visible address bar or menu: typing opens a search palette that understands
URLs, domains, bookmark shortcuts and history.

The default markers are the named commands from the original
[tilde](https://github.com/xvvvyz/tilde) repository (Claude, Convex, Discord,
Cloudflare, GitHub, Proton, QuickBooks, Reddit, Slack, TickTick, Tailscale and
YouTube), in the same order. Each marker shows its site favicon and reveals the
shortcut key on hover or keyboard focus.

Below the clock, a curated **Main bookmarks** screen shows only the bookmarks
marked as featured. Scroll down, use the `↓` cue, or open
`https://your-domain/#bookmarks` directly. **All bookmarks** in that section
opens the full searchable index.

## Usage

- **Type** any letter to open the palette and search. Press `?` to open the
  bookmark index.
- **`?`** opens the bookmark index: every bookmark grouped by category, with
  its shortcut key, scrollable.
- **Scroll down** or use the **`↓`** cue above the bottom hint to reach the
  curated **Main bookmarks** screen. **All bookmarks** there opens the full
  searchable index.
- **Scroll up at the top** to reveal the compact weather preview, if enabled in
  **Settings → Appearance**. Scroll up again, scroll down, press `Esc` or open
  a panel to hide it. The strip also compares feels-like temperature with
  yesterday and tomorrow with today. The city is configurable there.
- **`~`** or **`Ctrl+,`** (**Cmd+,** on macOS) open and close settings.
- **Click the clock** to toggle seconds. The change is saved in settings.
- **Idle:** after the configured delay (30 s by default) settings close, the
  page returns to the clock and the bookmarks, hints and controls fade out.
  Move the pointer or press a key to bring them back. Choose another delay or
  disable it in **Settings → Appearance**.
- **In the palette:** typing shows live search suggestions in a list directly
  below the input, with the matched text highlighted. Arrows or `Tab` move,
  `Enter` opens, `Esc` clears the query and then closes. `Ctrl+N` / `Ctrl+P`
  also move through the list. `Ctrl+Enter` / `Cmd+Enter` or `Ctrl+click` /
  `Cmd+click` opens the selected result in a new tab regardless of the
  "Open in a new tab" setting.
- **On touch devices:** the bookmark index opens without focusing the search
  field, so the keyboard does not cover the list. Tap the field to search, and
  use the `esc` control (or the backdrop) to close it.
- **In settings:** `Tab` stays inside the panel, `Esc` closes it and focus
  returns to the element that opened it.
- **Deep links:** `https://your-domain/?q=react` resolves the query and
  navigates; if it cannot be resolved, it opens the palette with the text. The
  OpenSearch descriptor in `public/opensearch.xml` lets you add lander as a
  browser search engine.

Palette syntax:

| Input          | Result                                                |
| -------------- | ----------------------------------------------------- |
| `react`        | Search with the configured engine                     |
| `github.com`   | Open the URL (adds `https://`)                        |
| `g`            | Open the bookmark with key `g`                        |
| `g:react`      | Search `react` inside that bookmark                   |
| `g/user/repo`  | Open a path inside that bookmark's host               |
| `?`            | Bookmark index                                        |

Keys are case-sensitive: `s` is Slack while `S` is a web search.

## Configuration

Defaults live in `src/config.ts`:

- `DEFAULT_SETTINGS`: clock options, search engine, suggestions, language,
  dimming, the idle screensaver delay, the bookmark icon style (favicons on by
  default) and the weather preview (off by default, with a city).
- `DEFAULT_LINKS`: tilde's named markers with `id`, `name`, `url`, `key`,
  `category`, `search`, `keywords`, the optional `featured` flag and an
  optional `color` (`#rgb`, `#rrggbb` or `#rrggbbaa`).
- `DEFAULT_LINK_COLORS`: accent color applied to each default bookmark id.
- `FEATURED_LINK_IDS`: the same tilde markers shown on the home page, in their
  declaration order.
- `SEARCH_ENGINES`: available engines (`google` and `duckduckgo`).
- `STORAGE_KEYS`: localStorage keys.

The settings panel lets you change the clock, appearance, language, bookmarks
and data. The bookmark editor supports adding, editing, reordering and deleting
bookmarks, with validation for name, URL, key (1–3 characters, no spaces or
`: / ? ~ *`), category, search template, keywords and an optional accent color
(hex, for example `#6dabd6`; leave it empty for monochrome). Tick **Show on
home** on a bookmark to add it to the curated **Main bookmarks** section; untick
it to hide it there. The palette still indexes every bookmark.

Data is stored in localStorage under these keys:

| Key                  | Content                            |
| -------------------- | ---------------------------------- |
| `lander.settings.v1` | Clock, search and weather settings |
| `lander.links.v1`    | Bookmarks                          |
| `lander.history.v1`  | Query history                      |
| `lander.weather.v1`  | Cached weather forecast            |

**Bookmarks** lets you import/export bookmarks only; **Data** exports/imports
everything as JSON, clears history and resets settings, bookmarks or all data.
Imports are validated before writing: invalid JSON, an unknown version or a bad
bookmark leaves the current data untouched. If localStorage is blocked, the app
keeps working in memory for the session.

The UI defaults to English. Spanish is available in **Settings → Appearance**.
That tab controls dimming, the idle screensaver delay, the bookmark icon style
and the weather preview. Favicons are on by default and show the shortcut key on
hover; turning the option off always shows the letter. The weather preview is
off by default; enable it there and set a city (Madrid is the initial value).
**Clock zoom** lives in the **Clock** tab and scales the clock only; interface
text keeps its size. The **Search** tab chooses the search engine and controls
live suggestions (including how many are shown), opening results in a new tab
and instant shortcut redirects.

## Privacy

- No analytics, tracking cookies, backend, external fonts or bundled external
  assets.
- DuckDuckGo autocomplete (JSONP) powers the live suggestion list and only runs
  after typing at least two characters in the palette. Turn it off in
  **Settings → Search**, with `search.suggestions: false` in `DEFAULT_SETTINGS`
  (`src/config.ts`) or by importing a settings JSON. Content blockers, DNS
  filters and strict privacy modes can block `duckduckgo.com/ac/`; in that case
  the palette works normally but shows no remote suggestions.
- **Show site icons** is on by default. The browser requests `/favicon.ico`
  directly from each bookmark's site to replace the letter, and reveals the
  shortcut key on hover. No third-party icon service is involved, and a missing
  or broken icon falls back to the letter.
- **Weather** is off by default. When enabled, the city is geocoded and the
  forecast is requested from [Open-Meteo](https://open-meteo.com/) only after
  the preview is revealed; the result is cached for 30 minutes. No API key,
  geolocation permission or third-party weather widget is used.
- Links added from the panel stay in your browser. They are never sent to a
  server or committed to the repository. If you publish your own copy, do not
  commit personal links: use the panel or the JSON import/export under **Data**.
- `index.html` includes `noindex` so search engines do not index the page.

## Development

Requires Node.js 24 or later.

```bash
npm install
npm run dev
```

The app is served at `http://localhost:5173/lander/` because `base` is
`/lander/` to match GitHub Pages.

```bash
npm run typecheck  # TypeScript without emitting
npm test           # node --test tests/*.test.ts
npm run build      # typecheck + production build in dist/
npm run preview    # serve dist/ locally
```

Pure logic (query parser, validation, history, clock formatting, suggestions
and i18n) is separated from the DOM and tested with `node --test`.

### Screenshots

The screenshots in `docs/` are generated from the production build at
1440×900:

```bash
npm run build
npm run preview -- --port 4173
npm run screenshots
```

`scripts/capture-screenshots.mjs` drives headless Chrome through the DevTools
protocol, so it can lay the page out at the exact viewport size and scroll to
the curated **Main bookmarks** section before capturing. It uses a temporary
profile and contains no personal data. Set `LANDER_BASE_URL` to point at another
preview URL or `CHROME_PATH` to use a different Chrome binary.

## Deployment

`.github/workflows/ci.yml` runs `npm ci`, typecheck, tests and build on every
push and pull request. `.github/workflows/pages.yml` builds and publishes
`dist/` to GitHub Pages on every push to `master` (or manually from
**Actions**), with minimal permissions and concurrency.

To publish your own copy:

1. Push the project to GitHub and choose **GitHub Actions** as the source under
   **Settings → Pages**.
2. If the repository is not called `lander`, change `base` in `vite.config.ts`
   and the URL in `public/opensearch.xml`.
3. Push to `master` and let the `Deploy to GitHub Pages` workflow publish the
   site at `https://<user>.github.io/lander/`.

The live site is [https://jchicano.github.io/lander/](https://jchicano.github.io/lander/).

## Credits

- Inspired by [tilde](https://github.com/xvvvyz/tilde) by Cade Scroggins.
- Weather data by [Open-Meteo](https://open-meteo.com/) (CC BY 4.0). The
  weather icons are original inline SVG drawings.
- Clock inspired by [Fliqlo](https://fliqlo.com/) by Yuji Adachi. No
  affiliation or original code/assets.

Attribution details are in [NOTICE](NOTICE).

## License

MIT. See [LICENSE](LICENSE).
