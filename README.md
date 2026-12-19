# Static Blog Builder

Builds a static blog from the Markdown articles in `posts/` with Node.js 22.18 or later on the Node.js 22 release line. Articles can use any language and do not need a filename suffix other than `.md`.

```sh
npm ci
npm run preview
```

Open http://localhost:4173/. Edit the site title in `site.config.ts`. Set `BLOG_PUBLIC_URL` to the site's public base URL before running `npm run build`, then publish `dist/` to a static web server.

Run `npm run check` for type checking, `npm test` for automated verification, or `npm run clean` to remove the build output and cache.
