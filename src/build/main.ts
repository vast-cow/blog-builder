import { build } from "esbuild";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { search, siteBase } from "../../site.config.ts";
import { parseArticle, renderArticle } from "../markdown/markdown.ts";
import { createRenderers } from "../markdown/renderers.ts";
import { combineSegmentations, writeSearchData } from "../search/build.ts";
import { findBrowsers } from "../search/browsers.ts";
import { cleanSearchCache, collectSegmentations } from "../search/segmentation.ts";
import type { DisplayDocument } from "../search/types.ts";
import { searchKinds } from "../search/types.ts";
import { rss, sitemap } from "../templates/feeds.ts";
import { articlePage, articlesPage, notFoundPage, publicPath } from "../templates/pages.ts";
import { cache, output, root, runBuildOperation } from "./operation.ts";
import { articleFilename, articleUrl, listFilename, loadPosts, pageSize } from "./posts.ts";

const searchCache = join(cache, "search");

async function writeAssets(directory: string, signal: AbortSignal) {
  const assets = join(directory, "assets");
  const icu = join(assets, "icu");
  const icuSource = fileURLToPath(new URL("../", import.meta.resolve("icu")));
  await mkdir(icu, { recursive: true });
  const target = ["chrome120", "firefox121", "safari17"];
  signal.throwIfAborted();
  // Wait for every writer before staging can be removed.
  const writes = await Promise.allSettled([
    copyFile(join(root, "src/styles/site.css"), join(assets, "site.css")),
    build({
      absWorkingDir: root, entryPoints: { site: "src/client/site.ts", "search-worker": "src/client/search-worker.ts" },
      bundle: true, format: "esm", platform: "browser", target,
      outdir: assets, splitting: true, minify: true, logLevel: "warning", chunkNames: "[name]-[hash]",
    }),
    // Keep ICU4X in its own entry so failed module loads can be retried independently.
    build({
      absWorkingDir: root, entryPoints: ["src/search/icu-tokenizer.ts"],
      bundle: true, format: "esm", platform: "browser", target, external: ["fs"],
      outfile: join(icu, "tokenize.js"), minify: true, logLevel: "warning",
    }),
    copyFile(join(icuSource, "icu_capi.wasm"), join(icu, "icu_capi.wasm")),
    copyFile(join(icuSource, "LICENSE"), join(icu, "LICENSE.txt")),
  ]);
  for (const write of writes) if (write.status === "rejected") throw write.reason;
}

async function writeMathAssets(directory: string, css: string, signal: AbortSignal) {
  const assets = join(directory, "assets");
  const requireFromMathJax = createRequire(import.meta.resolve("mathjax"));
  const fontPackage = requireFromMathJax.resolve("@mathjax/mathjax-newcm-font/package.json");
  const source = join(dirname(fontPackage), "chtml", "woff2");
  const fonts = (await readdir(source)).filter((file) => file.endsWith(".woff2"));
  if (fonts.length !== 105) {
    throw new Error(`Expected 105 MathJax New Computer Modern fonts in ${source}, found ${fonts.length}.`);
  }
  const destination = join(assets, "fonts");
  await mkdir(destination);
  for (const file of fonts) {
    signal.throwIfAborted();
    await copyFile(join(source, file), join(destination, file));
  }
  signal.throwIfAborted();
  await writeFile(join(assets, "mathjax.css"), css);
}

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
  const base = siteBase();
  const browsers = await findBrowsers(search, signal);
  signal.throwIfAborted();
  const posts = await loadPosts(join(root, "posts"));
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
    await writeAssets(staging, signal);
    signal.throwIfAborted();
    const renderers = await createRenderers(join(cache, "render"), mermaid.version, work);
    try {
      let hasMath = false;
      for (const [index, article] of articles.entries()) {
        signal.throwIfAborted();
        const { post } = article;
        const body = await renderArticle(article, renderers);
        hasMath ||= body.hasMath;
        const html = articlePage(base, article, body, articles[index - 1], articles[index + 1]);
        await save(articleFilename(post.id), html);
      }
      signal.throwIfAborted();
      if (hasMath) await writeMathAssets(staging, await renderers.mathStylesheet(), signal);
    } finally {
      renderers.dispose();
    }

    for (let page = 1; page <= pages; page++) await save(listFilename(page), articlesPage(base, articles, page));
    for (const [filename, contents] of [
      ["404.html", notFoundPage(base)],
      ["feed.xml", rss(base, articles)],
      ["sitemap.xml", sitemap(base, articles, pages)],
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
