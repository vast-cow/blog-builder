# Static Blog Builder

Builds a static blog from the Markdown articles in `posts/` with Node.js 22.18 or later on the Node.js 22 release line. Articles can use any language and do not need a filename suffix other than `.md`.

```sh
npm ci
npm run preview
```

Open http://localhost:4173/. Edit the site title in `site.config.ts`. Set `BLOG_PUBLIC_URL` to the site's public base URL before running `npm run build`, then publish `dist/` to a static web server.

Run `npm run check` for type checking, `npm test` for automated verification, or `npm run clean` to remove the build output and cache. Tests use dedicated articles and temporary build directories. The browser tests run in every enabled search browser.

On Linux, `npm run build` and `npm run clean` require the util-linux `flock` command on `PATH`. Only one build or clean can run at a time. After a forced termination on Linux, the next build or clean restores any previous output left mid-replacement and removes abandoned build work.

## Search browsers

The build uses installed browsers to segment articles. On Linux, install Google Chrome (`google-chrome` or `google-chrome-stable`), Chromium (`chromium` or `chromium-browser`), Firefox (`firefox`), and WebKitGTK's `MiniBrowser` to index vocabulary from all four. WebKitGTK also requires `Xvfb`. Install the distribution package that provides `MiniBrowser`, often a WebKitGTK development package.

Configure `search` in `site.config.ts`. Set each `search.browsers` entry to `true` to auto-detect it, `false` to disable it, or a string such as `"/opt/google/chrome/google-chrome"` to select an executable. The build requires at least one enabled browser and verifies that every enabled executable is available before it starts. If WebKitGTK is enabled, `Xvfb` must be on `PATH`. A browser failure leaves the previous `dist/` intact.

Set `search.concurrency` to limit simultaneous browsers and `search.timeout` to set the browser startup and per-batch deadlines in milliseconds. Uncached articles are transferred in batches targeting 1 MiB of UTF-8 JSON. A larger article travels in its own batch.

The build combines vocabulary from the enabled browsers and ICU4X, keeping the highest count per word and field. It reuses per-article results in `.cache/search/` for unchanged searchable content and segmenter versions. After a successful build it removes entries for deleted or renamed articles, including entries from disabled browsers. Use `npm run build -- --refresh-search-cache` to regenerate results for all enabled browsers and ICU4X. Setting `search.cache` to `false` bypasses cache reads, writes, and cleanup even with the refresh flag.

The search dialog loads the 20 latest articles on open. Search uses separate title, text, and code indexes, with results displayed 20 at a time. Visitors use their browser's own `Intl.Segmenter` when available and load ICU4X on the first search otherwise. Serve `assets/static/icu-*/icu_capi.wasm` with `Content-Type: application/wasm`. If full-text search fails temporarily, visitors can continue searching titles and use **Retry** to restore full-text and code search.

## Deploy to Cloudflare Pages

With the search browsers available in your build environment, set `BLOG_PUBLIC_URL` to the deployed URL and run `npm run build`. Upload `dist/` to your Cloudflare Pages project. For a blog served at a path such as `/blog/`, place the generated site files under that path in the upload directory and keep the generated `_headers` at the upload directory root. The build prefixes the header rules and page URLs with the path from `BLOG_PUBLIC_URL`. [Cloudflare Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/)

The generated `_headers` lets browsers cache content-hashed files under `assets/static/` and hashed search JSON for one year. The browser revalidates `search/manifest.json` to discover the current search index. HTML, RSS, and the sitemap use Pages' default revalidation. Local preview applies the same explicit cache rules to successful responses and uses `no-cache` for other files and 404s. [Pages headers](https://developers.cloudflare.com/pages/configuration/headers/) · [Pages serving and caching](https://developers.cloudflare.com/pages/configuration/serving-pages/)
