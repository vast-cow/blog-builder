import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { search, siteBase } from "../../site.config.ts";
import { parseArticle, renderArticle } from "../markdown/markdown.ts";
import type { RenderedArticle } from "../markdown/markdown.ts";
import { createRenderers } from "../markdown/renderers.ts";
import { combineSegmentations, writeSearchData } from "../search/build.ts";
import { findBrowsers } from "../search/browsers.ts";
import { cleanSearchCache, collectSegmentations } from "../search/segmentation.ts";
import type { DisplayDocument } from "../search/types.ts";
import { searchKinds } from "../search/types.ts";
import { rss, sitemap } from "../templates/feeds.ts";
import { articlePage, articlesPage, notFoundPage, publicPath } from "../templates/pages.ts";
import { writeAssets, writeMathAssets } from "./assets.ts";
import { cloudflareHeaders } from "./cache-policy.ts";
import { cache, output, root, runBuildOperation } from "./operation.ts";
import { articleFilename, articleUrl, listFilename, loadPosts, pageSize } from "./posts.ts";
import { loadSiteConfiguration } from "./site-configuration.ts";

const searchCache = join(cache, "search");

async function publish(staging: string, work: string) {
  const previous = join(work, "previous");
  let moved = false;
  try {
    await rename(output, previous);
    moved = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await rename(staging, output);
  } catch (error) {
    if (moved) await rename(previous, output);
    throw error;
  }
}

await runBuildOperation("Build", async (signal) => {
  const start = performance.now();
  const contentDirectory = resolve(root, process.env.BLOG_CONTENT_DIR ?? "");
  const site = await loadSiteConfiguration(contentDirectory, new Date());
  signal.throwIfAborted();
  const base = siteBase();
  const browsers = await findBrowsers(search, signal);
  signal.throwIfAborted();
  const posts = await loadPosts(join(contentDirectory, "posts"));
  signal.throwIfAborted();
  const work = await mkdtemp(join(cache, "build-"));
  let published = false;
  try {
    const staging = join(work, "site");
    await mkdir(staging);
    const articles = posts.map((post) => parseArticle(post));
    const segmented = combineSegmentations(await collectSegmentations(articles.map(({ search }) => search), search, {
      browsers,
      cacheDirectory: searchCache,
      workDirectory: work,
      signal,
      refresh: process.argv.slice(2).includes("--refresh-search-cache"),
    }));
    const display: DisplayDocument[] = articles.map(({ post, title }) => ({
      id: post.id, title, description: post.description,
      published: post.published.toISOString(), url: publicPath(base, articleUrl(post.id)),
    }));
    const pages = Math.max(1, Math.ceil(posts.length / pageSize));
    const save = (filename: string, contents: string) => {
      signal.throwIfAborted();
      return writeFile(join(staging, filename), contents);
    };
    const mermaid = JSON.parse(await readFile(join(root, "node_modules/mermaid/package.json"), "utf8"));
    const assets = await writeAssets(staging, signal);
    signal.throwIfAborted();
    const renderers = await createRenderers(join(cache, "render"), mermaid.version, work);
    const bodies: RenderedArticle[] = [];
    try {
      for (const article of articles) {
        signal.throwIfAborted();
        const body = await renderArticle(article, renderers);
        bodies.push(body);
      }
      signal.throwIfAborted();
      if (bodies.some(({ hasMath }) => hasMath)) {
        assets.mathCss = await writeMathAssets(staging, await renderers.mathStylesheet(), signal);
      }
    } finally {
      renderers.dispose();
    }

    for (const [index, article] of articles.entries()) {
      await save(articleFilename(article.post.id), articlePage(
        base, assets, site, article, bodies[index], articles[index - 1], articles[index + 1],
      ));
    }
    for (let page = 1; page <= pages; page++) {
      await save(listFilename(page), articlesPage(base, assets, site, articles, page));
    }
    for (const [filename, contents] of [
      ["404.html", notFoundPage(base, assets, site)],
      ["feed.xml", rss(base, site, articles)],
      ["sitemap.xml", sitemap(base, articles, pages)],
      ["_headers", cloudflareHeaders(base)],
      ["_routes.json", JSON.stringify({ version: 1, include: [`${base.pathname}*.html`], exclude: [] }, null, 2) + "\n"],
    ]) await save(filename, contents);

    const manifest = await writeSearchData(join(staging, "search"), segmented, display, signal);
    signal.throwIfAborted();
    // Finish publishing or rolling back once the first rename starts.
    await publish(staging, work);
    published = true;
    signal.throwIfAborted();
    if (search.cache) await cleanSearchCache(searchCache, posts.map(({ id }) => id), signal);
    const kib = (sizes: { size: number }[]) => (sizes.reduce((sum, shard) => sum + shard.size, 0) / 1024).toFixed(1);
    console.log(`Built ${posts.length} articles and ${pages} list pages in ${((performance.now() - start) / 1000).toFixed(2)} s.`);
    const sizes = searchKinds.map((kind) => `${manifest[kind].length} ${kind}, ${kib(manifest[kind])} KiB`);
    console.log(`Search shards (gzip): ${sizes.join("; ")}.`);
  } finally {
    const previous = join(work, "previous");
    const needsRecovery = !published && await lstat(previous).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    });
    if (needsRecovery) console.error(`The previous output is still available at ${previous}.`);
    else await rm(work, { recursive: true, force: true });
  }
});
