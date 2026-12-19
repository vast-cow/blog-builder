# Static Blog Builder

Builds a static blog from the Markdown articles in `posts/` with Node.js 22.18 or later on the Node.js 22 release line. Articles can use any language and do not need a filename suffix other than `.md`.

```sh
npm ci
npm run preview
```

Open http://localhost:4173/. Edit the site title in `site.config.ts`. Set `BLOG_PUBLIC_URL` to the site's public base URL before running `npm run build`, then publish `dist/` to a static web server.

Run `npm run check` for type checking, `npm test` for automated verification, or `npm run clean` to remove the build output and cache.

## Search browsers

The build uses installed browsers to segment articles. On Linux, install Google Chrome (`google-chrome` or `google-chrome-stable`), Chromium (`chromium` or `chromium-browser`), Firefox (`firefox`), and WebKitGTK's `MiniBrowser` to index vocabulary from all four. WebKitGTK also requires `Xvfb`. Install the distribution package that provides `MiniBrowser`, often a WebKitGTK development package.

Configure `search` in `site.config.ts`. Set each `search.browsers` entry to `true` to auto-detect it, `false` to disable it, or a string such as `"/opt/google/chrome/google-chrome"` to select an executable. Auto-detection skips missing browsers. At least one enabled browser must be available, and an invalid explicit executable fails the build. Set `search.concurrency` to limit simultaneous browsers and `search.timeout` to adjust the browser timeout in milliseconds. A browser failure leaves the previous `dist/` intact.

The build reuses per-article results in `.cache/search/` for unchanged searchable content and browser versions. Use `npm run build -- --refresh-search-cache` to regenerate results for all selected browsers, or set `search.cache` to `false` to bypass the cache. Visitors use their browser's own `Intl.Segmenter`. Browsers without it can search article titles.
