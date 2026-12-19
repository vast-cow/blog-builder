import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { articleFilename, articleUrl, assertUniqueOutputs, loadPosts, parsePost } from "../src/build/posts.ts";
import type { Post } from "../src/build/posts.ts";
import { parseArticle, renderArticle, walk } from "../src/markdown/markdown.ts";
import { createRenderers } from "../src/markdown/renderers.ts";
import { createUnsplitIndex, splitIndex } from "../src/search/build.ts";
import { restoreIndex, searchIndexes, searchShards } from "../src/search/engine.ts";
import { createIntlTokenizer } from "../src/search/tokenize.ts";
import { createIcuTokenizer } from "../src/search/tokenize-icu.ts";
import type { SearchDocument, SearchManifest } from "../src/search/types.ts";

const tokenize = createIntlTokenizer();
const tokenizeIcu = createIcuTokenizer();

function searchDocument(id: string, fields: Partial<SearchDocument>): SearchDocument {
  return { id, title: "", headings: "", description: "", body: "", code: "", language: "en", ...fields };
}

function sample(body = "", filename = "sample-en.md", date = "2026-04-13T12:15:00", extra = ""): Post {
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
  assert.throws(() => sample("", "sample.md"), /-ja.md or -en.md/);
  assert.throws(() => sample("", "sample-en.md", "2026-02-31T12:00:00Z"), /Invalid pubDatetime/);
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
  const renderers = await createRenderers(cache, { mathjax: "test", mermaid: "test" });
  try {
    const diagnostics: string[] = [];
    const html = await renderArticle(article, renderers, (warning) => diagnostics.push(warning));
    assert.deepEqual(diagnostics, []);
    assert.match(html, /callout-tip/);
    assert.match(html, /callout-warning/);
    assert.match(html, /<td><span class="math math-inline"/);
    assert.ok(/(?:&lt;|&#x3C;)script>/.test(html));
    assert.doesNotMatch(html, /href="javascript:/);
    assert.match(html, /class="shiki/);
    assert.match(html, /日本語/);
    assert.match(html, /<tspan/);
    const diagramIds = Array.from(html.matchAll(/\sid="(mermaid-diagram-[^"]+)"/g), (match) => match[1]);
    assert.ok(diagramIds.length >= 2);
    assert.equal(new Set(diagramIds).size, diagramIds.length);
  } finally {
    renderers.dispose();
    await rm(cache, { recursive: true, force: true });
  }
});

test("both segmenters handle mixed text and preserve technical terms", () => {
  for (const segment of [tokenize, tokenizeIcu]) {
    assert.deepEqual(segment("ＤＮＳ 構築、Ｌｉｎｕｘ。"), ["dns", "構築", "linux"]);
    assert.deepEqual(segment("C++ --import .gitignore /etc/hosts systemd-resolved"), [
      "c++", "--import", ".gitignore", "/etc/hosts", "systemd-resolved",
    ]);
    assert.deepEqual(segment("systemd-resolved", true), ["systemd-resolved", "systemd", "resolved"]);
    assert.deepEqual(segment("日本語abc漢字"), ["日本語", "abc", "漢字"]);
    assert.deepEqual(segment("++ $@"), []);
  }
});

test("both index layouts retain the maximum token count across the two segmenters per field", () => {
  const title = "すもももももももものうち も DNS ＤＮＳ";
  assert.notDeepEqual(tokenize(title), tokenizeIcu(title));
  const documents = [searchDocument("a", { title, body: "DNS", language: "ja" })];
  const unsplit = createUnsplitIndex(documents, "text").toJSON();
  const split = splitIndex(documents, "text", 200).map(({ json }) => restoreIndex("text", json).toJSON());
  assert.ok(split.length > 1);
  for (const indexes of [[unsplit], split]) {
    const postings = new Map(indexes.flatMap(({ index }) => index));
    assert.deepEqual(postings.get("dns"), { 0: { 0: 2 }, 3: { 0: 1 } });
    assert.deepEqual(postings.get("も"), { 0: { 0: 6 } });
    assert.deepEqual(postings.get("もも"), { 0: { 0: 3 } });
  }
});

test("split search preserves ranking, cross-index AND, and code opt-in", async () => {
  const documents = [
    searchDocument("a", { title: "WSL", body: "DNS systemd-resolved", code: "--import" }),
    searchDocument("b", { title: "WSL2", body: "DNS 構築" }),
    searchDocument("c", { headings: "WSL", body: "C++ 日本語" }),
    searchDocument("d", { title: "DNS", body: "DNS 構成", code: "--import" }),
  ];
  const text = splitIndex(documents, "text", 180);
  const code = splitIndex(documents, "code", 180);
  assert.ok(text.length > 1);
  const manifest: SearchManifest = { version: 1, documents: "", text: text.map(({ shard }) => shard), code: code.map(({ shard }) => shard) };
  const index = new Map([...text, ...code].map(({ shard, json }) => [shard.file, json]));
  const loaded: string[] = [];
  const withShards = (query: string, includeCode: boolean) =>
    searchShards(manifest, async (kind, shard) => {
      loaded.push(kind);
      return restoreIndex(kind, index.get(shard.file)!);
    }, tokenize(query), includeCode);

  assert.deepEqual(await withShards("WSL --import", false), []);
  assert.ok(!loaded.includes("code"));
  assert.deepEqual(await withShards("WSL --import", true), [{ id: "a", score: 21 }]);
  assert.ok(loaded.includes("code"));
  assert.deepEqual(new Map((await withShards("DNS 構", false)).map(({ id, score }) => [id, score])),
    new Map([["b", 3], ["d", 21]]));
  const unsplitText = createUnsplitIndex(documents, "text");
  const unsplitCode = createUnsplitIndex(documents, "code");
  for (const query of ["dns", "DNS 構築", "C++", "DNS --import", "systemd", "systemd-resolved", "ws"]) {
    for (const includeCode of [true, false]) {
      const actual = await withShards(query, includeCode);
      const expected = await searchIndexes(tokenize(query), includeCode, async (_, __, useCode) =>
        useCode ? [unsplitText, unsplitCode] : [unsplitText]);
      const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
      assert.deepEqual(actual.sort(byId), expected.sort(byId), query);
    }
  }
});

test("the corpus builds with stable sources, native SVG and equivalent search shards", { timeout: 120_000 }, async () => {
  const posts = await loadPosts("posts");
  assert.equal(posts.length, 349);
  const hash = async (filename: string) =>
    createHash("sha256").update(await readFile(join("posts", filename))).digest("hex");
  const before = await Promise.all(posts.map((post) => hash(post.filename)));
  const result = spawnSync(process.execPath, ["src/build/main.ts"], { encoding: "utf8", timeout: 110_000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /:183: mismatched closing code fence/);
  assert.doesNotMatch(result.stderr, /mathjax|could not render|parse error/i);
  const files = await readdir("dist");
  assert.equal(files.filter((file) => /-(en|ja)\.html$/.test(file)).length, 349);
  assert.equal(files.filter((file) => /^page-\d+\.html$/.test(file)).length, 17);
  assert.ok(!files.includes("ja") && !files.includes("en"));
  assert.deepEqual(await Promise.all(posts.map((post) => hash(post.filename))), before);
  for (const post of posts.filter((entry) => entry.id.includes("coarse-graining"))) {
    const html = await readFile(join("dist", articleFilename(post.id)), "utf8");
    assert.equal((html.match(/class="math math-display"/g) ?? []).length, 63, post.filename);
    assert.equal((html.match(/class="math math-inline"/g) ?? []).length, 48, post.filename);
  }
  for (const post of posts.filter((entry) => entry.id.includes("split-horizon"))) {
    const html = await readFile(join("dist", articleFilename(post.id)), "utf8");
    assert.equal((html.match(/<svg[^>]+data-mermaid-version/g) ?? []).length, 12, post.filename);
  }
  const feed = await readFile("dist/feed.xml", "utf8");
  assert.equal((feed.match(/<item>/g) ?? []).length, 20);
  const sitemap = await readFile("dist/sitemap.xml", "utf8");
  assert.equal((sitemap.match(/<loc>/g) ?? []).length, 367);

  const manifest: SearchManifest = JSON.parse(await readFile("dist/search/manifest.json", "utf8"));
  const searchDocs = posts.map((post) => parseArticle(post, () => {}).search);
  const unsplit = { text: createUnsplitIndex(searchDocs, "text"), code: createUnsplitIndex(searchDocs, "code") };
  const shards = new Map();
  for (const kind of ["text", "code"] as const) {
    for (const [i, shard] of manifest[kind].entries()) {
      assert.equal(shard.end, manifest[kind][i + 1]?.start ?? null);
      assert.match(shard.file, new RegExp(`^${kind}-[a-f0-9]{16}\\.json$`));
      const json = await readFile(join("dist/search", shard.file), "utf8");
      assert.equal(shard.size, gzipSync(json).length);
      assert.ok(shard.size <= 64 * 1024);
      shards.set(shard.file, restoreIndex(kind, json));
    }
  }
  for (const query of ["Linux", "DNS 構築", "systemd 構", "C++", "WSL --import", ".gitignore", "/etc/hosts",
    "systemd-resolved", "bash apt", "Python スクリプト", "構"]) {
    for (const segment of [tokenize, tokenizeIcu]) {
      for (const includeCode of [true, false]) {
        const terms = segment(query);
        const actual = await searchShards(manifest, async (_, shard) => shards.get(shard.file), terms, includeCode);
        const expected = await searchIndexes(terms, includeCode, async (_, __, useCode) =>
          useCode ? [unsplit.text, unsplit.code] : [unsplit.text]);
        const order = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
        assert.deepEqual(actual.sort(order), expected.sort(order), query);
        if (["Linux", "DNS 構築", "systemd 構", "C++"].includes(query)) {
          assert.ok(actual.length > 0, query);
        }
      }
    }
  }
});
