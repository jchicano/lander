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
- **`~`** or **`Ctrl+,`** (**Cmd+,** on macOS) open and close settings.
- **Click the clock** to toggle seconds. The change is saved in settings.
- **In the palette:** arrows or `Tab` move, `Enter` opens, `Esc` clears the
  query and then closes. `Ctrl+N` / `Ctrl+P` also move through the list.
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

Keys are case-sensitive: `s` is Steam and `S` is Spotify.

## Configuration

Defaults live in `src/config.ts`:

- `DEFAULT_SETTINGS`: clock options, search engine, suggestions, language and
  dimming.
- `DEFAULT_LINKS`: example bookmarks with `id`, `name`, `url`, `key`,
  `category`, `search`, `keywords` and the optional `featured` flag.
- `FEATURED_LINK_IDS`: default bookmark ids shown on the home page. The array
  keeps its order; matching defaults are exported with `featured: true`.
- `SEARCH_ENGINES`: available engines (`google` and `duckduckgo`).
- `STORAGE_KEYS`: localStorage keys.

The settings panel lets you change the clock, appearance, language, bookmarks
and data. The bookmark editor supports adding, editing, reordering and deleting
bookmarks, with validation for name, URL, key (1–3 characters, no spaces or
`: / ? ~ *`), category, search template and keywords. Tick **Show on home** on a
bookmark to add it to the curated **Main bookmarks** section; untick it to hide
it there. The palette still indexes every bookmark.

Data is stored in localStorage under these keys:

| Key                  | Content                    |
| -------------------- | -------------------------- |
| `lander.settings.v1` | Clock and search settings  |
| `lander.links.v1`    | Bookmarks                  |
| `lander.history.v1`  | Query history              |

**Bookmarks** lets you import/export bookmarks only; **Data** exports/imports
everything as JSON, clears history and resets settings, bookmarks or all data.
Imports are validated before writing: invalid JSON, an unknown version or a bad
bookmark leaves the current data untouched. If localStorage is blocked, the app
keeps working in memory for the session.

The UI defaults to English. Spanish is available in **Settings → Appearance**.

## Privacy

- No analytics, tracking cookies, backend, external fonts or external assets.
- The only network request is Google Suggest (JSONP), and only after typing at
  least two characters in the palette. Disable it with
  `search.suggestions: false` in `DEFAULT_SETTINGS` (`src/config.ts`) or by
  importing a settings JSON; the settings panel does not expose that switch
  yet.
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

The screenshots in `docs/` are generated from the production build with
headless Chrome:

```bash
npm run build
npm run preview -- --port 4173

"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless=new --hide-scrollbars --force-device-scale-factor=1 \
  --window-size=1440,900 --virtual-time-budget=3000 \
  --user-data-dir="$(mktemp -d)" \
  --screenshot=docs/screenshot.png \
  http://localhost:4173/lander/

"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless=new --hide-scrollbars --force-device-scale-factor=1 \
  --window-size=1440,900 --virtual-time-budget=3000 \
  --user-data-dir="$(mktemp -d)" \
  --screenshot=docs/bookmarks.png \
  "http://localhost:4173/lander/#bookmarks"
```

Both use a temporary empty profile and contain no personal data. The second URL
opens the curated **Main bookmarks** section directly.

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
- Clock inspired by [Fliqlo](https://fliqlo.com/) by Yuji Adachi. No
  affiliation or original code/assets.

Attribution details are in [NOTICE](NOTICE).

## License

MIT. See [LICENSE](LICENSE).
