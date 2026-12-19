import { build } from "esbuild";
import { copyFile, mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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
import { articleFilename, articleUrl, listFilename, loadPosts, pageSize } from "./posts.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const output = join(root, "dist");
const cache = join(root, ".cache");
const searchCache = join(cache, "search");
const base = siteBase();

async function writeAssets(directory: string) {
  const assets = join(directory, "assets");
  const icu = join(assets, "icu");
  const icuSource = fileURLToPath(new URL("../", import.meta.resolve("icu")));
  await mkdir(icu, { recursive: true });
  const target = ["chrome120", "firefox121", "safari17"];
  await Promise.all([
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
}

async function writeMathAssets(directory: string, css: string) {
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
  for (const file of fonts) await copyFile(join(source, file), join(destination, file));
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

const start = performance.now();
const browsers = await findBrowsers(search);
const posts = await loadPosts(join(root, "posts"));
await mkdir(cache, { recursive: true });
const lockPath = join(cache, "build.lock");
const lock = await open(lockPath, "wx").catch((error: NodeJS.ErrnoException) => {
  if (error.code === "EEXIST") throw new Error("A build is already running or left a lock in .cache/build.lock.");
  throw error;
});

let work: string | undefined;
try {
  work = await mkdtemp(join(cache, "build-"));
  const staging = join(work, "site");
  await mkdir(staging);
  const articles = posts.map((post) => parseArticle(post));
  const segmented = combineSegmentations(await collectSegmentations(articles.map(({ search }) => search), search, {
    browsers,
    cacheDirectory: searchCache,
    workDirectory: work,
    refresh: process.argv.slice(2).includes("--refresh-search-cache"),
  }));
  const display: DisplayDocument[] = articles.map(({ post, title }) => ({
    id: post.id, title, description: post.description,
    published: post.published.toISOString(), url: publicPath(base, articleUrl(post.id)),
  }));
  const pages = Math.max(1, Math.ceil(posts.length / pageSize));
  const save = (filename: string, contents: string) => writeFile(join(staging, filename), contents);
  const mermaid = JSON.parse(await readFile(join(root, "node_modules/mermaid/package.json"), "utf8"));
  await writeAssets(staging);
  const renderers = await createRenderers(join(cache, "render"), mermaid.version);
  try {
    let hasMath = false;
    for (const [index, article] of articles.entries()) {
      const { post } = article;
      const body = await renderArticle(article, renderers);
      hasMath ||= body.hasMath;
      const html = articlePage(base, article, body, articles[index - 1], articles[index + 1]);
      await save(articleFilename(post.id), html);
    }
    if (hasMath) await writeMathAssets(staging, await renderers.mathStylesheet());
  } finally {
    renderers.dispose();
  }

  for (let page = 1; page <= pages; page++) await save(listFilename(page), articlesPage(base, articles, page));
  await Promise.all([
    save("404.html", notFoundPage(base)),
    save("feed.xml", rss(base, articles)),
    save("sitemap.xml", sitemap(base, articles, pages)),
  ]);

  const manifest = await writeSearchData(join(staging, "search"), segmented, display);
  await publish(staging, work);
  if (search.cache) await cleanSearchCache(searchCache, posts.map(({ id }) => id));
  const kib = (sizes: { size: number }[]) => (sizes.reduce((sum, shard) => sum + shard.size, 0) / 1024).toFixed(1);
  console.log(`Built ${posts.length} articles and ${pages} list pages in ${((performance.now() - start) / 1000).toFixed(2)} s.`);
  const sizes = searchKinds.map((kind) => `${manifest[kind].length} ${kind}, ${kib(manifest[kind])} KiB`);
  console.log(`Search shards (gzip): ${sizes.join("; ")}.`);
} finally {
  await lock.close();
  await rm(lockPath, { force: true });
  if (work) await rm(work, { recursive: true, force: true });
}
