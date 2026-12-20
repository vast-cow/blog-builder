import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { search, siteBase } from "../site.config.ts";
import { articleFilename, articleUrl, assertUniqueOutputs, listFilename, loadPosts, pageSize, parsePost } from "../src/build/posts.ts";
import type { Post } from "../src/build/posts.ts";
import { parseArticle, renderArticle, walk } from "../src/markdown/markdown.ts";
import { createRenderers } from "../src/markdown/renderers.ts";
import { combineSegmentations, createUnsplitIndex, splitIndex } from "../src/search/build.ts";
import { collectPostings, collectShardPostings, intersectPostings, restoreIndex } from "../src/search/engine.ts";
import { collectSegmentations } from "../src/search/segmentation.ts";
import { searchKinds } from "../src/search/types.ts";
import type { ArticleDetails, SearchManifest, SegmentedDocument } from "../src/search/types.ts";
import { articlePage, publicPath } from "../src/templates/pages.ts";
import { rankSearchResults } from "../src/client/search-results.ts";
import { checkBrowserSearch } from "./browser-search.ts";
import { createBuildFixture } from "./build-fixture.ts";

function searchDocument(id: string, fields: Partial<SegmentedDocument>): SegmentedDocument {
  return { id, title: [], headings: [], description: [], body: [], code: [], ...fields };
}

function sample(body = "", filename = "sample.md", date = "2026-04-13T12:15:00", extra = ""): Post {
  return parsePost(filename, [
    "---", 'title: "Using `date`"', "description: A description", "pubDatetime: " + date,
    ...(extra ? [extra] : []), "---", body,
  ].join("\n"));
}

test("front matter is validated and filenames are kept verbatim", () => {
  const post = sample("text\r\n", "A #+` 日本語-en.md", "2026-04-13T12:15:00", "updatedDate: 2026-04-14T03:30:00+00:00");
  assert.equal(post.body, "text\r\n");
  assert.equal(post.published.toISOString(), "2026-04-13T03:15:00.000Z");
  assert.equal(post.updated?.toISOString(), "2026-04-14T03:30:00.000Z");
  assert.equal(articleFilename(post.id), "A #+` 日本語-en.html");
  assert.equal(decodeURIComponent(articleUrl(post.id)), "/A #+` 日本語-en.html");
  assert.match(articleUrl(post.id), /%20%23%2B%60/);
  for (const filename of ["20261219-example-ja.md", "20261219-example-en.md", "20261219-example.md", "Any-article-name.md"]) {
    assert.equal(sample("", filename).filename, filename);
    assert.equal(articleFilename(sample("", filename).id), filename.replace(/\.md$/, ".html"));
  }
  assert.throws(() => sample("", "sample.md", "2026-02-31T12:00:00Z"), /Invalid pubDatetime/);
  assert.throws(() => assertUniqueOutputs([post, post]), /Output collision/);
  assert.throws(() => assertUniqueOutputs([{ ...post, id: "index" }]), /Output collision/);
});

test("Markdown recognizes math, headings, GFM, notes and alerts in their proper contexts", async () => {
  const article = parseArticle(sample(String.raw`
## A title
### A title

> [!TIP]
> **Read** this.

:::note warn
A [link](https://example.com/).
:::

First reference[^note] and another[^note].

[^note]: Footnote text.

| Formula | Note |
| --- | --- |
| \(x^2\) | \[y^2\] |

\[
k
=
m
\]

$$z^2$$

` + [
    "", "`\\(raw\\)`", "`$$()`", "\\(https://example.com/\\)", "[\\(link\\)](https://example.com/)",
    "$single$",
    '<script>alert("raw")</script>', "",
    "[bad link](javascript:alert)", "",
    "```javascript", "const codeMarker = $$();", "```",
    "```mermaid", "flowchart TD", 'A["First<br/>日本語"] --> B', "```",
    "```mermaid", "flowchart TD", "A --> B", "```",
  ].join("\n")));
  const math = [...walk(article.tree)].filter((node) => node.type === "blogMath");
  assert.deepEqual(math.map((node) => node.display), [false, true, true, true]);
  assert.deepEqual(article.headings.map(({ id }) => id), ["a-title", "a-title-2"]);
  assert.equal(article.titleHtml, "Using <code>date</code>");
  assert.match(article.search.body, /single/);
  assert.doesNotMatch(article.search.body, /x\^2|z\^2|codeMarker/);
  assert.match(article.search.code, /codeMarker/);
  assert.doesNotMatch(article.search.code, /flowchart/);
  const cache = await mkdtemp(join(tmpdir(), "blog-render-test-"));
  const renderers = await createRenderers(cache, "test");
  try {
    const diagnostics: string[] = [];
    const body = await renderArticle(article, renderers, (warning) => diagnostics.push(warning));
    const { html, hasMath } = body;
    assert.deepEqual(diagnostics, []);
    assert.ok(hasMath);
    assert.equal((html.match(/jax="CHTML"/g) ?? []).length, math.length);
    assert.doesNotMatch(html, /jax="SVG"/);
    assert.match(html, /callout-tip/);
    assert.match(html, /callout-warning/);
    assert.match(html, /<td><span class="math math-inline"/);
    assert.ok(/(?:&lt;|&#x3C;)script>/.test(html));
    assert.doesNotMatch(html, /href="javascript:/);
    assert.match(html, /class="shiki/);
    assert.match(html, /日本語/);
    assert.match(html, /<tspan/);
    assert.match(html, /<h2[^>]*data-i18n="footnotes"[^>]*>Footnotes<\/h2>/);
    for (const reference of ["1", "1-2"]) {
      assert.ok(html.includes(`aria-label="Back to reference ${reference}"`));
      assert.ok(html.includes(`data-i18n-aria="footnoteBack" data-i18n-reference="${reference}"`));
    }
    const page = articlePage(siteBase(), {
      siteCss: "assets/static/site-test.css", siteJs: "assets/static/site-test.js",
      searchWorker: "assets/static/search-worker-test.js", icuModule: "assets/static/icu-test/tokenize.js",
    }, { title: "Technical Blog" }, article, body);
    const main = page.slice(page.indexOf("<main"), page.indexOf("</main>"));
    assert.doesNotMatch(main, /\b(?:href)?lang=|language-tag|class="translation"/);
    const diagramIds = Array.from(html.matchAll(/\sid="(mermaid-diagram-[^"]+)"/g), (match) => match[1]);
    assert.ok(diagramIds.length >= 2);
    assert.equal(new Set(diagramIds).size, diagramIds.length);
  } finally {
    renderers.dispose();
    await rm(cache, { recursive: true, force: true });
  }
});

test("math assets cover every article across builds and disappear when all conversions fail", { timeout: 90_000 }, async (t) => {
  const { build, directory, posts, output } = await createBuildFixture(t);
  const source = (body: string) => `---\ntitle: Math\ndescription: Formula examples\npubDatetime: 2026-01-01T00:00:00Z\n---\n${body}\n`;
  await Promise.all([
    appendFile(join(directory, "site.config.ts"), '\nsite.publicUrl = "https://example.com/blog/nested/";\n'),
    writeFile(join(posts, "first.md"), source(String.raw`\(\frac{x}{y}\) and \(\frac{x}{y}\)

\[\frac{x}{y}\]`)),
    writeFile(join(posts, "second.md"), source(String.raw`$$\sqrt{z}$$`)),
    writeFile(join(posts, "invalid.md"), source(String.raw`\(\frac{<&\)`)),
    writeFile(join(posts, "plain.md"), source(String.raw`Regular text.

[^unused]: \(x^2\)`)),
  ]);
  const published = (file: string) => readFile(join(output, file), "utf8");
  const assets = join(output, "assets/static");
  let previousFiles: string[] | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = build();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stderr, /^invalid\.md:6: Missing close brace\s*$/);
    const files = (await readdir(assets)).sort();
    if (previousFiles) assert.deepEqual(files, previousFiles);
    previousFiles = files;
    const mathCss = files.find((file) => /^mathjax-[a-f0-9]{16}\.css$/.test(file));
    assert.ok(mathCss);
    const css = await readFile(join(assets, mathCss), "utf8");
    assert.equal(mathCss, `mathjax-${createHash("sha256").update(css).digest("hex").slice(0, 16)}.css`);
    assert.match(css, /mjx-mfrac\s*\{/);
    assert.match(css, /mjx-msqrt\s*\{/);
    const fonts = files.find((file) => /^fonts-[a-f0-9]{16}$/.test(file));
    assert.ok(fonts);
    const fontUrls = [...css.matchAll(/url\("\.\/([^"]+)"\)/g)].map((match) => match[1]);
    assert.ok(fontUrls.length > 0);
    assert.deepEqual([...new Set(fontUrls)].sort(), (await readdir(join(assets, fonts))).sort().map((file) => `${fonts}/${file}`));
    const first = await published("first.html");
    const second = await published("second.html");
    for (const html of [first, second]) {
      assert.ok(html.includes(`<link rel="stylesheet" href="/blog/nested/assets/static/${mathCss}">`));
      assert.doesNotMatch(html, /<svg|<script[^>]+src="[^"]*mathjax/i);
    }
    assert.equal((first.match(/jax="CHTML"[^>]*>/g) ?? []).length, 3);
    assert.equal((first.match(/jax="CHTML"[^>]*display="true"/g) ?? []).length, 1);
    assert.match(second, /jax="CHTML"[^>]*display="true"/);
    const invalid = await published("invalid.html");
    assert.match(invalid, /<code>\\frac\{&lt;&amp;<\/code>/);
    assert.doesNotMatch(invalid, /<mjx-/);
    for (const file of ["invalid.html", "plain.html", "index.html", "404.html"]) {
      assert.doesNotMatch(await published(file), /mathjax-[\w-]+\.css/);
    }
  }
  await Promise.all([rm(join(posts, "first.md")), rm(join(posts, "second.md"))]);
  const result = build();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /^invalid\.md:6: Missing close brace\s*$/);
  assert.ok(!(await readdir(assets)).some((file) => /^(?:mathjax|fonts)-/.test(file)));
});

test("both index layouts retain the union of four batches and maximum counts per article and field", () => {
  const documents = combineSegmentations([
    [searchDocument("a", { title: [["alpha", 2]], body: [["alpha", 1]] })],
    [searchDocument("a", { title: [["alpha", 1], ["beta", 3]] })],
    [searchDocument("a", { title: [["gamma", 1]], body: [["alpha", 4]] })],
    [searchDocument("a", { title: [["delta", 1], ["beta", 2]] })],
  ]);
  for (const kind of ["title", "text"] as const) {
    const unsplit = createUnsplitIndex(documents, kind).toJSON();
    const split = splitIndex(documents, kind, 200).map(({ json }) => restoreIndex<string>(kind, json).toJSON());
    for (const indexes of [[unsplit], split]) {
      const postings = new Map(indexes.flatMap(({ index }) => index));
      if (kind === "title") {
        assert.deepEqual(postings.get("alpha"), { 0: { 0: 2 } });
        assert.deepEqual(postings.get("beta"), { 0: { 0: 3 } });
        assert.deepEqual(postings.get("gamma"), { 0: { 0: 1 } });
      } else {
        assert.deepEqual(postings.get("alpha"), { 2: { 0: 4 } });
      }
    }
  }
});

test("split search preserves ranking, cross-index AND, and code opt-in", async () => {
  const documents = [
    searchDocument("a", { title: [["wsl", 1]], body: [["dns", 1], ["systemd", 1], ["resolved", 1]], code: [["import", 1]] }),
    searchDocument("b", { title: [["wsl2", 1]], body: [["dns", 1], ["構築", 1]] }),
    searchDocument("c", { headings: [["wsl", 1]], body: [["c", 1], ["日本語", 1]] }),
    searchDocument("d", { title: [["dns", 1]], body: [["dns", 1], ["構成", 1]], code: [["import", 1]] }),
  ];
  const title = splitIndex(documents, "title", 180);
  const text = splitIndex(documents, "text", 180);
  const code = splitIndex(documents, "code", 180);
  assert.ok(text.length > 1);
  const shards = {
    title: title.map(({ shard }) => shard), text: text.map(({ shard }) => shard), code: code.map(({ shard }) => shard),
  };
  const index = new Map([...title, ...text, ...code].map(({ shard, json }) => [shard.file, json]));
  const loaded: string[] = [];
  const withShards = async (terms: string[], includeCode: boolean) =>
    intersectPostings(await collectShardPostings(shards, async (kind, shard) => {
      loaded.push(kind);
      return restoreIndex<string>(kind, index.get(shard.file)!);
    }, terms, includeCode ? searchKinds : ["title", "text"]));

  assert.deepEqual(await withShards(["wsl", "dns"], false), [{ id: "a", score: 22 }]);
  assert.deepEqual(await withShards(["wsl", "import"], false), []);
  assert.ok(!loaded.includes("code"));
  assert.deepEqual(await withShards(["wsl", "dns", "imp"], true), [{ id: "a", score: 22.5 }]);
  assert.ok(loaded.includes("code"));
  assert.deepEqual(new Map((await withShards(["dns", "構"], false)).map(({ id, score }) => [id, score])),
    new Map([["b", 3], ["d", 21]]));
  const unsplit = searchKinds.map((kind) => createUnsplitIndex(documents, kind));
  for (const terms of [["dns"], ["dns", "構築"], ["c"], ["dns", "import"], ["systemd"], ["systemd", "resolved"], ["ws"]]) {
    for (const includeCode of [true, false]) {
      const actual = await withShards(terms, includeCode);
      const expected = intersectPostings(await collectPostings(terms, async () => includeCode ? unsplit : unsplit.slice(0, 2)));
      const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
      assert.deepEqual(actual.sort(byId), expected.sort(byId), terms.join(" "));
    }
  }
});

test("malformed code fences report mismatched and unclosed delimiters", () => {
  const warnings: string[] = [];
  parseArticle(sample(["```bash", "echo example", "~~~"].join("\n")), (warning) => warnings.push(warning));
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /mismatched closing code fence/);
  assert.match(warnings[1], /unclosed code fence/);
});

test("the fixture articles build with stable sources, static math and equivalent browser search rankings", { timeout: 180_000 }, async (t) => {
  const { posts: input, output, work: workDirectory, build } = await createBuildFixture(t, true);
  const posts = await loadPosts(input);
  assert.ok(posts.length > pageSize, "The fixture must exercise pagination");
  const base = siteBase();
  const pages = Math.ceil(posts.length / pageSize);
  const urls = posts.map(({ id }) => publicPath(base, articleUrl(id)));
  const hash = async (filename: string) =>
    createHash("sha256").update(await readFile(join(input, filename))).digest("hex");
  const before = await Promise.all(posts.map((post) => hash(post.filename)));
  const result = build();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, "");
  const files = await readdir(output);
  assert.deepEqual(files.filter((file) => file.endsWith(".html")).sort(),
    ["404.html", ...posts.map(({ id }) => articleFilename(id)),
      ...Array.from({ length: pages }, (_, index) => listFilename(index + 1))].sort());
  assert.ok(!files.includes("ja") && !files.includes("en"));
  assert.deepEqual(await Promise.all(posts.map((post) => hash(post.filename))), before);
  const listedUrls = [];
  for (let page = 1; page <= pages; page++) {
    const html = await readFile(join(output, listFilename(page)), "utf8");
    assert.doesNotMatch(html, /article-filter|data-list-template|search-language|language-tag|\?lang=|mathjax-[\w-]+\.css/);
    listedUrls.push(...Array.from(html.matchAll(/<h2><a href="([^"]+)">/g), (match) => match[1]));
  }
  assert.deepEqual(listedUrls, urls);
  const featured = await readFile(join(output, articleFilename("Linux DNS #+ 日本語")), "utf8");
  assert.match(featured, /class="math math-display"><mjx-container[^>]+jax="CHTML"/);
  assert.match(featured, /class="math math-inline"><mjx-container[^>]+jax="CHTML"/);
  assert.match(featured, /<svg[^>]+data-mermaid-version/);
  assert.match(featured, /class="shiki/);
  const feed = await readFile(join(output, "feed.xml"), "utf8");
  assert.equal((feed.match(/<item>/g) ?? []).length, 20);
  const sitemap = await readFile(join(output, "sitemap.xml"), "utf8");
  assert.equal((sitemap.match(/<loc>/g) ?? []).length, posts.length + pages);

  const manifest: SearchManifest = JSON.parse(await readFile(join(output, "search/manifest.json"), "utf8"));
  assert.equal(manifest.version, 2);
  assert.ok(!(await readdir(join(output, "search"))).some((file) => file.startsWith("documents-")));
  const recent: ArticleDetails[] = JSON.parse(await readFile(join(output, "search", manifest.recent), "utf8"));
  assert.deepEqual(recent.map(({ url }) => url), urls.slice(0, 20));
  const details: ArticleDetails[] = (await Promise.all(manifest.details.map(async (file) =>
    JSON.parse(await readFile(join(output, "search", file), "utf8"))))).flat();
  assert.deepEqual(details.map(({ url }) => url), urls.toReversed());
  assert.ok(details.every((document) => Object.keys(document).join() === "title,description,url"));
  const searchDocs = posts.map((post) => parseArticle(post, () => {}).search);
  const assets = join(output, "assets/static");
  const icu = (await readdir(assets)).find((file) => /^icu-[a-f0-9]{16}$/.test(file));
  assert.ok(icu);
  assert.deepEqual((await readdir(join(assets, icu))).sort(), ["LICENSE.txt", "icu_capi.wasm", "tokenize.js"]);
  const shards = new Map();
  for (const kind of searchKinds) {
    for (const [i, shard] of manifest[kind].entries()) {
      assert.equal(shard.end, manifest[kind][i + 1]?.start ?? null);
      assert.match(shard.file, new RegExp(`^${kind}-[a-f0-9]{16}\\.json$`));
      const json = await readFile(join(output, "search", shard.file), "utf8");
      assert.equal(shard.size, gzipSync(json).length);
      assert.ok(shard.size <= 64 * 1024);
      shards.set(shard.file, restoreIndex(kind, json));
    }
  }
  const mixed = "ＤＮＳ Ｌｉｎｕｘ C++ .gitignore /etc/hosts --import example.com 1,234.5 日本語 ÉCOLE Σ ++ もも";
  const sample = { id: "segmentation-example", title: mixed, description: "", headings: "", body: "", code: "" };
  const batches = await collectSegmentations([...searchDocs, sample], { ...search, cache: false }, {
    cacheDirectory: join(workDirectory, "cache"), workDirectory,
  });
  const combined = combineSegmentations(batches.map((batch) => batch.slice(0, -1)))
    .map((document, index, entries) => ({ ...document, id: entries.length - 1 - index }));
  const unsplit = searchKinds.map((kind) => createUnsplitIndex(combined, kind));
  const byId = (a: { id: number }, b: { id: number }) => a.id - b.id;
  for (const [index, browser] of (await checkBrowserSearch(search, base, output, workDirectory, mixed)).entries()) {
    assert.deepEqual(batches[index].at(-1)?.title, browser.sample, browser.name);
    for (const { query, terms, includeCode, order, urls: observed } of browser.searches) {
      const actual = intersectPostings(await collectShardPostings<number>(manifest, async (_, shard) => shards.get(shard.file), terms,
        includeCode ? searchKinds : ["title", "text"]));
      const expected = intersectPostings(await collectPostings(terms, async () => includeCode ? unsplit : unsplit.slice(0, 2)));
      const titleIds = intersectPostings(await collectPostings(terms, async () => [unsplit[0]])).map(({ id }) => id);
      assert.deepEqual(actual.sort(byId), expected.sort(byId), `${browser.name}: ${query}`);
      const expectedUrls = rankSearchResults(expected, titleIds, order).slice(0, 20).map((id) => details[id].url);
      assert.deepEqual(observed, expectedUrls, `${browser.name}: ${query}, ${order}`);
    }
    t.diagnostic(`${browser.name}, 10,000 simulated articles: ${JSON.stringify(browser.measurements)}`);
  }
});
