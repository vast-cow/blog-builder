# Static Blog Builder

Builds a static blog from the Markdown articles in `posts/` with Node.js 22.18 or later on the Node.js 22 release line. Articles can use any language and do not need a filename suffix other than `.md`.

```sh
npm ci
npm run preview
```

Open http://localhost:4173/. Set `BLOG_PUBLIC_URL` to the site's public base URL before running `npm run build`, then publish `dist/` to a static web server.

Run `npm run check` for type checking, `npm test` for automated verification, or `npm run clean` to remove the build output and cache. Tests use dedicated articles and temporary build directories. The browser tests run in every enabled search browser.

On Linux, `npm run build` and `npm run clean` require the util-linux `flock` command on `PATH`. Only one build or clean can run at a time. After a forced termination on Linux, the next build or clean restores any previous output left mid-replacement and removes abandoned build work.

## Content directory and site settings

The builder reads `posts/*.md` and optional `site.yaml` from `BLOG_CONTENT_DIR`. Use an absolute path or a path relative to the builder root. When the variable is unset, the builder root is the content directory. The generated site and cache live under the builder in `dist/` and `.cache/`.

With `blog-posts` checked out next to the builder, run these commands from the builder after `npm ci` and [search browser setup](#search-browsers).

```sh
BLOG_CONTENT_DIR=../blog-posts npm run preview
BLOG_CONTENT_DIR=../blog-posts BLOG_PUBLIC_URL=https://example.com/ npm run build
```

To set the site name and add a footer copyright notice, create `site.yaml` next to `posts/`.

```yaml
title: "Vast Cow's Blog"
copyright:
  holder: "Vast Cow"
  startYear: 2026
```

Provide a non-blank `title` or omit it to use `Technical Blog`. Omit `copyright` to hide the notice. If you include `copyright`, provide a non-blank `holder`. Its optional `startYear` must be a positive integer up to the build year in UTC. The notice shows the build year alone when `startYear` is omitted or matches it, and a year range otherwise. Rebuild to update the year. Invalid values, unsupported or duplicate keys, and YAML aliases fail the build.

## Search browsers

By default, the build uses Chromium (`chromium` or `chromium-browser`) and WebKitGTK's `MiniBrowser` to segment articles. On Linux, install Chromium, the distribution package that provides `MiniBrowser` (often a WebKitGTK development package), and `Xvfb` for WebKitGTK. The build always includes ICU4X, which is installed with the npm dependencies.

Configure `search` in `site.config.ts`. Set each `search.browsers` entry to `true` to auto-detect its executable, `false` to disable it, or a string to select an executable path. Chrome and Firefox are optional. Enable `search.browsers.chrome` or `search.browsers.firefox` with `true` to detect `google-chrome` or `google-chrome-stable` for Chrome and `firefox` for Firefox, or specify a path such as `"/opt/google/chrome/google-chrome"` or `"/usr/bin/firefox"`. The build requires at least one enabled browser and verifies that every enabled executable is available before it starts. If WebKitGTK is enabled, `Xvfb` must be on `PATH`. A browser failure leaves the previous `dist/` intact.

Set `search.concurrency` to limit simultaneous browsers and `search.timeout` to set the browser startup and per-batch deadlines in milliseconds. Uncached articles are transferred in batches targeting 1 MiB of UTF-8 JSON. A larger article travels in its own batch.

The build combines vocabulary from the enabled browsers and ICU4X, keeping the highest count per word and field. It reuses per-article results in `.cache/search/` for unchanged searchable content and segmenter versions. After a successful build it removes entries for deleted or renamed articles, including entries from disabled browsers. Use `npm run build -- --refresh-search-cache` to regenerate results for all enabled browsers and ICU4X. Setting `search.cache` to `false` bypasses cache reads, writes, and cleanup even with the refresh flag.

The search dialog loads the 20 latest articles on open. Search uses separate title, text, and code indexes, with results displayed 20 at a time. Visitors use their browser's own `Intl.Segmenter` when available and load ICU4X on the first search otherwise. Serve `assets/static/icu-*/icu_capi.wasm` with `Content-Type: application/wasm`. If full-text search fails temporarily, visitors can continue searching titles and use **Retry** to restore full-text and code search.

## Deploy to Cloudflare Pages

With the search browsers available in your build environment, set `BLOG_PUBLIC_URL` to the deployed URL and run `npm run build`. For Direct Upload, run `wrangler pages deploy dist` from the project root so Wrangler finds `functions/`. Dragging and dropping `dist/` in the dashboard does not deploy the middleware. [Cloudflare Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/#functions)

With Pages Git integration, use the project root, set the build command to `npm run build`, and set the build output directory to `dist`. Set `BLOG_PUBLIC_URL` in the Pages build environment and make sure the article content and configured search browsers are available there. [Pages Git integration](https://developers.cloudflare.com/pages/get-started/git-integration/#configure-your-build-settings)

For a blog served at a path such as `/blog/`, add a packaging step after the build to place the generated site files under `dist/blog/`. Keep `_headers` and `_routes.json` at the root of `dist/`. The build uses the path from `BLOG_PUBLIC_URL` for page URLs, header rules, and the Functions route.

The middleware serves GET and HEAD requests for `.html` URLs without redirecting the browser. The generated `_routes.json` limits Functions invocations to `.html` URLs under the configured base path. These invocations count toward the Functions usage allowance. CSS, JavaScript, and search indexes are still served as static assets. [Pages Functions pricing](https://developers.cloudflare.com/pages/functions/pricing/)

Check a valid article on a Pages preview deployment with a GET request. Substitute the preview deployment URL and an existing article path, including the blog subdirectory if applicable. Expect a direct `200` response.

```sh
curl -q -sS -o /dev/null -w '%{http_code}\n' https://PREVIEW.PROJECT.pages.dev/article.html
```

The generated `_headers` lets browsers cache content-hashed files under `assets/static/` and hashed search JSON for one year. The browser revalidates `search/manifest.json` to discover the current search index. HTML, RSS, and the sitemap use Pages' default revalidation. Local preview applies the same explicit cache rules to successful responses and uses `no-cache` for other files and 404s. [Pages headers](https://developers.cloudflare.com/pages/configuration/headers/) · [Pages serving and caching](https://developers.cloudflare.com/pages/configuration/serving-pages/)
