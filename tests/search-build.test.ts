import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, lstat, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { search } from "../site.config.ts";
import { findBrowsers } from "../src/search/browsers.ts";
import type { SearchConfig } from "../src/search/browsers.ts";
import { createUnsplitIndex, splitIndex, writeSearchData } from "../src/search/build.ts";
import { collectPostings, intersectPostings } from "../src/search/engine.ts";
import { validateSearchManifest } from "../src/search/manifest.ts";
import { collectSegmentations } from "../src/search/segmentation.ts";
import { searchManifestVersion } from "../src/search/types.ts";
import type { DisplayDocument, SearchDocument, SegmentedDocument } from "../src/search/types.ts";
import { createBuildFixture } from "./build-fixture.ts";

const disabled = { chrome: false, chromium: false, firefox: false, webkitgtk: false };
const config: SearchConfig = { browsers: disabled, timeout: 30_000, concurrency: 2, cache: true };
const article = (body: string) =>
  `---\ntitle: Browser Search\ndescription: Test indexing\npubDatetime: 2026-01-01T00:00:00Z\n---\n${body}\n`;

function writeBrowser(path: string, script: string) {
  return writeFile(path, `#!${process.execPath}
    (async () => {
      if (process.argv.includes("--version")) { console.log("Test Browser 1.0"); return; }
      ${script}
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `, { mode: 0o755 });
}

const browserRequests = `
  const url = process.argv.at(-1);
  const next = () => fetch(new URL("input", url));
  const post = (data) => fetch(new URL("result", url), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
  const documentsFor = (input) => input.map(({ id }) => ({
    id, title: [["browser", 1]], description: [], headings: [], body: [], code: []
  }));
`;
const respond = browserRequests + `
  while (true) {
    const response = await next();
    if (response.status === 204) break;
    const { batch, documents } = await response.json();
    if (!(await post({ batch, documents: documentsFor(documents) })).ok) break;
  }
`;
function searchArticle(id: string, body: string): SearchDocument {
  return { id, title: "Browser Search", description: "", headings: "", body, code: "" };
}

const cacheName = (id: string) => createHash("sha256").update(id).digest("hex") + ".json";

async function interruptionFixture(t: TestContext) {
  const fixture = await createBuildFixture(t);
  const browser = join(fixture.directory, "browser");
  await fixture.configure({ ...config, browsers: { ...disabled, chromium: browser } });
  await writeBrowser(browser, respond);
  await writeFile(join(fixture.posts, "first.md"), article("Published text"));
  const result = fixture.build();
  assert.equal(result.status, 0, result.stderr);
  const preserved = [
    join(fixture.output, "first.html"),
    join(fixture.output, "search/manifest.json"),
    join(fixture.cache, "search/chromium", cacheName("first")),
    join(fixture.cache, "search/icu4x", cacheName("first")),
  ];
  const snapshot = () => Promise.all(preserved.map((path) => readFile(path, "utf8")));
  const before = await snapshot();
  const assertPreserved = async () => {
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await readdir(fixture.cache)).sort(), ["render", "search"]);
  };
  return { ...fixture, browser, assertPreserved };
}

function runningBuild(t: TestContext, fixture: Awaited<ReturnType<typeof createBuildFixture>>) {
  const child = fixture.startBuild();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const finished = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
  t.after(async () => {
    child.kill("SIGKILL");
    await finished;
  });
  return {
    child, finished,
    async waitFor(path: string, withContents = false) {
      for (let attempt = 0; attempt < 500 && child.exitCode === null && child.signalCode === null; attempt++) {
        try {
          const contents = await readFile(path, "utf8");
          if (contents || !withContents) return contents;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await delay(20);
      }
      assert.fail(`Timed out waiting for ${path}\n${stdout}\n${stderr}`);
    },
  };
}

test("SIGINT lets active rendering finish before releasing the build and clean lock", { timeout: 30_000 }, async (t) => {
  const fixture = await interruptionFixture(t);
  const { directory, cache, posts } = fixture;
  await writeFile(join(posts, "second.md"), article("Unpublished text"));
  const ready = join(directory, "rendering");
  const interrupted = join(directory, "interrupted");
  const resume = join(directory, "resume-rendering");
  const completed = join(directory, "render-write-completed");
  const main = join(directory, "src/build/main.ts");
  const source = await readFile(main, "utf8");
  const render = "const body = await renderArticle(article, renderers);";
  assert.ok(source.includes(render));
  await writeFile(main, source.replace(render, `
      const { existsSync, writeFileSync } = await import("node:fs");
      const { setTimeout: delay } = await import("node:timers/promises");
      process.once("SIGINT", () => writeFileSync(${JSON.stringify(interrupted)}, ""));
      await writeFile(${JSON.stringify(ready)}, "");
      while (!existsSync(${JSON.stringify(resume)})) await delay(10);
      ${render}
      await writeFile(join(work, "render-finishing.tmp"), "completed write");
      await writeFile(${JSON.stringify(completed)}, "");`));
  const running = runningBuild(t, fixture);
  await running.waitFor(ready);
  assert.ok(running.child.kill("SIGINT"));
  await running.waitFor(interrupted);
  for (const command of ["main", "clean"]) {
    const competing = spawnSync(process.execPath, [`src/build/${command}.ts`], { cwd: directory, encoding: "utf8" });
    assert.equal(competing.status, 1, competing.error?.message ?? competing.stderr);
    assert.match(competing.stderr, /^A build or clean is already in progress\./);
  }
  assert.ok((await readdir(cache)).some((name) => name.startsWith("build-")));
  await writeFile(resume, "");
  const result = await running.finished;
  assert.equal(result.code, 130, result.stderr);
  assert.equal(result.signal, null);
  assert.equal(result.stderr.trim(), "Build interrupted by SIGINT.");
  assert.equal(await readFile(completed, "utf8"), "");
  await fixture.assertPreserved();
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} stops the search browser and allows the next build`, { timeout: 30_000 }, async (t) => {
    const fixture = await interruptionFixture(t);
    const { browser, directory, posts } = fixture;
    const ready = join(directory, "searching");
    await writeFile(join(posts, "second.md"), article("Unpublished text"));
    await writeBrowser(browser, browserRequests + `
      await (await next()).json();
      const { writeFileSync } = await import("node:fs");
      writeFileSync(${JSON.stringify(ready)}, String(process.pid));
      setTimeout(() => process.exit(1), 15_000);
    `);
    const running = runningBuild(t, fixture);
    const browserPid = Number(await running.waitFor(ready, true));
    assert.ok(Number.isSafeInteger(browserPid) && browserPid > 0);
    assert.ok(running.child.kill(signal));
    const result = await running.finished;
    assert.equal(result.code, signal === "SIGINT" ? 130 : 143, result.stderr);
    assert.equal(result.signal, null);
    assert.equal(result.stderr.trim(), `Build interrupted by ${signal}.`);
    assert.throws(() => process.kill(browserPid, 0), { code: "ESRCH" });
    await fixture.assertPreserved();

    await writeBrowser(browser, respond);
    const rebuilt = fixture.build();
    assert.equal(rebuilt.status, 0, rebuilt.stderr);
    assert.match(rebuilt.stdout, /Built 2 articles/);
  });
}

test("a Linux build recovers the previous dist after SIGKILL during publication", {
  timeout: 30_000, skip: process.platform !== "linux",
}, async (t) => {
  const fixture = await interruptionFixture(t);
  const { directory, cache, output, browser, posts } = fixture;
  const main = join(directory, "src/build/main.ts");
  const ready = join(directory, "previous-moved");
  const source = await readFile(main, "utf8");
  const moved = "await rename(output, previous);";
  assert.ok(source.includes(moved));
  await writeFile(main, source.replace(moved, `${moved}
    await writeFile(${JSON.stringify(ready)}, previous);
    await new Promise(() => setInterval(() => {}, 1000));`));
  await writeFile(join(posts, "second.md"), article("Unpublished text"));
  const running = runningBuild(t, fixture);
  const backup = await running.waitFor(ready, true);
  await assert.rejects(lstat(output), { code: "ENOENT" });
  assert.ok((await lstat(backup)).isDirectory());
  assert.ok(running.child.kill("SIGKILL"));
  assert.equal((await running.finished).signal, "SIGKILL");

  await writeFile(main, source);
  await fixture.configure(config);
  const recovered = fixture.build();
  assert.equal(recovered.status, 1, recovered.stderr);
  assert.match(recovered.stderr, /All search browsers are disabled/);
  await fixture.assertPreserved();
  await assert.rejects(lstat(backup), { code: "ENOENT" });

  await fixture.configure({ ...config, browsers: { ...disabled, chromium: browser } });
  const rebuilt = fixture.build();
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.match(rebuilt.stdout, /Built 2 articles/);
  assert.deepEqual((await readdir(cache)).sort(), ["render", "search"]);

  const cleaned = spawnSync(process.execPath, ["src/build/clean.ts"], { cwd: directory, encoding: "utf8" });
  assert.equal(cleaned.status, 0, cleaned.error?.message ?? cleaned.stderr);
  await assert.rejects(lstat(output), { code: "ENOENT" });
  await assert.rejects(lstat(cache), { code: "ENOENT" });
});

test("recovery leaves multiple possible backups in place for build and clean", async (t) => {
  const { directory, output, cache, build } = await createBuildFixture(t);
  const candidates = ["build-first", "build-second"].map((name) => join(cache, name, "previous"));
  for (const path of candidates) {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "index.html"), path);
  }
  for (const attempt of [build(), spawnSync(process.execPath, ["src/build/clean.ts"], { cwd: directory, encoding: "utf8" })]) {
    assert.equal(attempt.status, 1, attempt.error?.message ?? attempt.stderr);
    assert.match(attempt.stderr, /Cannot restore dist\/ because multiple previous builds are available/);
    for (const path of candidates) {
      assert.ok(attempt.stderr.includes(path));
      assert.equal(await readFile(join(path, "index.html"), "utf8"), path);
    }
    await assert.rejects(lstat(output), { code: "ENOENT" });
  }
});

test("search generations are deterministic and track metadata and index changes", async (t) => {
  const { output } = await createBuildFixture(t);
  const articles: DisplayDocument[] = [{ id: "test", title: "Title", description: "", published: "", url: "/test.html" }];
  const documents: SegmentedDocument[] = [{
    id: "test", title: [["title", 1]], description: [], headings: [], body: [["word", 1]], code: [["code", 1]],
  }];
  const first = await writeSearchData(output, documents, articles);
  const { generation, ...legacy } = first;
  assert.equal(legacy.version, searchManifestVersion);
  assert.equal(generation, createHash("sha256").update(JSON.stringify(legacy)).digest("hex").slice(0, 16));
  assert.deepEqual(await writeSearchData(output, documents, articles), first);
  assert.doesNotThrow(() => validateSearchManifest(first));
  assert.throws(() => validateSearchManifest({ ...first, generation: "" }), /invalid search manifest/i);
  assert.throws(() => validateSearchManifest({ ...first, code: first.code.map((shard) => ({ ...shard, end: "z" })) }));
  assert.ok(!(await readdir(output)).some((file) => file.startsWith("documents-")));

  articles[0].description = "New description";
  const changedMetadata = await writeSearchData(output, documents, articles);
  assert.notEqual(first.generation, changedMetadata.generation);
  assert.notEqual(first.recent, changedMetadata.recent);
  assert.notDeepEqual(first.details, changedMetadata.details);
  assert.deepEqual(changedMetadata.text, first.text);
  assert.deepEqual(changedMetadata.code, first.code);
  documents[0].body = [["new", 1]];
  const changedIndex = await writeSearchData(output, documents, articles);
  assert.notEqual(changedMetadata.generation, changedIndex.generation);
  assert.deepEqual(changedIndex.details, changedMetadata.details);
  assert.equal(changedIndex.recent, changedMetadata.recent);
  assert.deepEqual(JSON.parse(await readFile(join(output, "manifest.json"), "utf8")), changedIndex);
});

test("build limits Pages Functions to HTML URLs under the public base path", { timeout: 30_000 }, async (t) => {
  const { build, configure, directory, output } = await createBuildFixture(t);
  const browser = join(directory, "browser");
  await configure({ ...config, browsers: { ...disabled, chromium: browser } });
  await writeBrowser(browser, respond);
  for (const [publicUrl, pattern] of [
    ["https://example.com/", "/*.html"],
    ["https://example.com/blog", "/blog/*.html"],
  ]) {
    const result = build([], { publicUrl });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const routes = await readFile(join(output, "_routes.json"), "utf8");
    assert.deepEqual(JSON.parse(routes), { version: 1, include: [pattern], exclude: [] });
  }
});

test("static URLs track asset changes and cache rules use the public path", { timeout: 30_000 }, async (t) => {
  const { build, configure, directory, output, posts } = await createBuildFixture(t);
  const browser = join(directory, "browser");
  await configure({ ...config, browsers: { ...disabled, chromium: browser } });
  await writeBrowser(browser, respond);
  await appendFile(join(directory, "site.config.ts"), '\nsite.publicUrl = "https://example.com/blog/nested";\n');
  await writeFile(join(posts, "first.md"), article("Published text"));
  const base = "/blog/nested/";
  const assets = join(output, "assets/static");
  const published = (file: string) => readFile(join(output, file), "utf8");
  const rebuild = () => {
    const result = build();
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  const paths = async () => (await readdir(assets, { recursive: true })).sort();
  const pages = async () => {
    const html = await published("index.html");
    const path = (attribute: string, pattern: string) => {
      const match = html.match(new RegExp(`${attribute}="${base}assets/static/(${pattern})"`));
      assert.ok(match, `Missing hashed ${attribute} in the index page.`);
      return match[1];
    };
    return {
      css: path("href", "site-[a-f0-9]{16}\\.css"),
      js: path("src", "site-[A-Z0-9]{8}\\.js"),
      worker: path("data-worker", "search-worker-[A-Z0-9]{8}\\.js"),
      icu: path("data-icu", "icu-[a-f0-9]{16}/tokenize\\.js"),
    };
  };

  rebuild();
  const first = await pages();
  const files = await paths();
  for (const path of Object.values(first)) assert.ok(files.includes(join(...path.split("/"))));
  const search = await published("search/manifest.json");
  const headers = await published("_headers");
  const longCache = "public, max-age=31536000, immutable";
  assert.equal(headers, [
    ...["assets/static/*", "search/recent-*.json", "search/details-*.json", "search/title-*.json",
      "search/text-*.json", "search/code-*.json"].map((path) => `${base}${path}\n  Cache-Control: ${longCache}\n`),
    `${base}search/manifest.json\n  Cache-Control: no-cache\n`,
  ].join("\n"));

  await writeFile(join(posts, "second.md"), article("Added article"));
  rebuild();
  assert.deepEqual(await paths(), files);
  assert.deepEqual(await pages(), first);
  assert.notEqual(await published("search/manifest.json"), search);

  await appendFile(join(directory, "src/styles/site.css"), "\nbody { outline: 1px solid; }\n");
  rebuild();
  const styled = await pages();
  const cssHash = createHash("sha256").update(await readFile(join(assets, styled.css))).digest("hex").slice(0, 16);
  assert.equal(styled.css, `site-${cssHash}.css`);
  assert.notEqual(styled.css, first.css);
  assert.deepEqual({ ...styled, css: first.css }, first);

  const titleSource = join(directory, "src/client/title-search.ts");
  await appendFile(titleSource, '\nconsole.info("Updated title search");\n');
  rebuild();
  const scripted = await pages();
  assert.notEqual(scripted.js, styled.js);
  assert.deepEqual({ ...scripted, js: styled.js }, styled);
  const changed = await paths();
  for (const prefix of ["search-ui-", "title-search-"]) {
    const oldChunk = files.find((file) => file.startsWith(prefix));
    const newChunk = changed.find((file) => file.startsWith(prefix));
    assert.ok(oldChunk && newChunk && oldChunk !== newChunk);
  }

  await appendFile(titleSource, "\nconst =\n");
  const failed = build();
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /title-search\.ts/);
  assert.deepEqual(await paths(), changed);
  assert.deepEqual(await pages(), scripted);
  assert.equal(await published("_headers"), headers);
});

test("details use fixed-size batches in ascending ID order and preserve same-date article order", async (t) => {
  const { output } = await createBuildFixture(t);
  const articles: DisplayDocument[] = Array.from({ length: 65 }, (_, i) => ({
    id: `article-${i}`, title: `Title ${i}`, description: "", published: "2026-01-01", url: `/${i}.html`,
  }));
  const documents: SegmentedDocument[] = articles.map(({ id }) => ({
    id, title: [["title", 1]], description: [], headings: [], body: [], code: [],
  }));
  const first = await writeSearchData(output, documents, articles);
  const read = async (file: string) => JSON.parse(await readFile(join(output, file), "utf8"));
  const details = await Promise.all(first.details.map(read));
  assert.deepEqual(details.map((shard) => shard.length), [64, 1]);
  assert.deepEqual(details.flat().map(({ url }) => url), articles.toReversed().map(({ url }) => url));
  assert.deepEqual((await read(first.recent)).map(({ url }: { url: string }) => url), articles.slice(0, 20).map(({ url }) => url));

  const latest = { id: "latest", title: "Latest", description: "", published: "2026-01-02", url: "/latest.html" };
  const second = await writeSearchData(output, [...documents, { ...documents[0], id: latest.id }], [...articles, latest]);
  assert.equal(second.details[0], first.details[0]);
  assert.notEqual(second.details[1], first.details[1]);
  assert.equal((await read(second.recent))[0].url, latest.url);
});

test("browser configuration failures and invalid responses preserve published output", { timeout: 60_000 }, async (t) => {
  const { directory, posts, output, cache, configure, build } = await createBuildFixture(t);
  await mkdir(output);
  await Promise.all([
    writeFile(join(posts, "first.md"), article("DNS 設定")),
    writeFile(join(posts, "second.md"), article("Chrome C++ example.com")),
    writeFile(join(output, "existing.txt"), "previous output"),
  ]);
  const wrapper = join(directory, "browser");
  const detected = join(directory, "google-chrome");
  await symlink(process.execPath, detected);
  if (process.platform === "linux") {
    const flock = spawnSync("sh", ["-c", "command -v flock"], { encoding: "utf8" });
    assert.equal(flock.status, 0, flock.stderr);
    await symlink(flock.stdout.trim(), join(directory, "flock"));
  }
  const attempts = [
    { browsers: disabled, error: /all search browsers are disabled/i },
    { browsers: { ...disabled, firefox: true }, path: directory, error: /Missing search browser requirements: firefox/ },
    { browsers: { ...disabled, chrome: true, chromium: true, firefox: join(directory, "missing-firefox") },
      path: directory, error: /requirements: chromium .*firefox .*missing-firefox/ },
    { browsers: { ...disabled, webkitgtk: detected }, path: directory, error: /Xvfb \(required by webkitgtk\)/ },
    { browsers: { ...disabled, chrome: join(directory, "missing") }, error: /missing or cannot be executed/ },
    { browsers: { ...disabled, chromium: wrapper }, script: "process.exit(42);", error: /exit code 42/ },
    { browsers: { ...disabled, chromium: wrapper }, script: "setInterval(() => {}, 1000);", error: /timed out after 1000 ms/i },
    { browsers: { ...disabled, chromium: wrapper }, script: browserRequests + `
      const { batch } = await (await next()).json();
      await post({ batch, documents: [] });
    `, error: /expected segmentation for 2 article/i },
    { browsers: { ...disabled, chromium: wrapper }, script: browserRequests + `
      const { batch, documents } = await (await next()).json();
      await post({ batch, documents: documentsFor(documents).map((document) => ({ ...document, title: [["browser", 500]] })) });
    `, error: /token counts exceed the input length/i },
    { browsers: { ...disabled, chromium: wrapper }, script: browserRequests + `
      const { batch, documents } = await (await next()).json();
      await post({ batch, documents: documentsFor(documents).reverse() });
    `, error: /invalid segmentation document for first/i },
    { browsers: { ...disabled, chromium: wrapper }, script: browserRequests + `
      const { batch, documents } = await (await next()).json();
      const [first] = documentsFor(documents);
      await post({ batch, documents: [first, first] });
    `, error: /invalid segmentation document for second/i },
    { browsers: { ...disabled, chromium: wrapper }, script: browserRequests + `
      const { batch, documents } = await (await next()).json();
      await post({ batch: batch + 1, documents: documentsFor(documents) });
    `, error: /invalid segmentation response for batch 1/i },
    { browsers: { ...disabled, chromium: wrapper }, script: browserRequests + `
      const { batch, documents } = await (await next()).json();
      const result = { batch, documents: documentsFor(documents) };
      await post(result);
      await post(result);
    `, error: /unexpected search batch result/i },
  ];
  for (const { browsers, path, script, error } of attempts) {
    if (script) await writeBrowser(wrapper, script);
    const timesOut = script?.startsWith("setInterval");
    await configure({ ...config, browsers, cache: false, timeout: timesOut ? 1000 : 5000 });
    const result = build([], { path });
    assert.equal(result.status, 1, result.error?.message ?? result.stdout + result.stderr);
    assert.match(result.stderr, error);
    if (browsers !== disabled) assert.match(result.stderr, /In site.config.ts/);
    if (timesOut) assert.match(result.stdout, /Search segmentation chromium \(.*\): 0 cached, 2 to segment/);
    assert.deepEqual(await readdir(output), ["existing.txt"]);
    assert.equal(await readFile(join(output, "existing.txt"), "utf8"), "previous output");
    assert.deepEqual(await readdir(cache).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }), []);
  }
});

test("search cache tracks articles and browser versions and refreshes on demand", { timeout: 120_000 }, async (t) => {
  const [first, second] = await findBrowsers(search);
  const { directory, posts, cache, configure, build: invoke } = await createBuildFixture(t);
  await Promise.all([
    writeFile(join(posts, "first.md"), article("DNS 設定")),
    writeFile(join(posts, "second.md"), article("Chrome C++ example.com")),
  ]);
  const wrapper = join(directory, "browser");
  function writeVersion(version: string) {
    // Keep the same executable path across a simulated browser update.
    return writeFile(wrapper, `#!${process.execPath}
      const args = process.argv.slice(2);
      if (args.includes("--version")) console.log("Test Browser ${version}");
      else process.execve(${JSON.stringify(first.executable)}, [${JSON.stringify(first.executable)}, ...args], process.env);
    `, { mode: 0o755 });
  }
  const browsers = { ...disabled, [first.name]: wrapper, ...(second && { [second.name]: second.executable }) };
  let includeSecond = false;
  const build = (cached: number, pending: number, secondCached = cached, secondPending = pending, args: string[] = []) => {
    const result = invoke(args);
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`${first.name} \\(.*\\): ${cached} cached, ${pending} to segment`));
    if (second && includeSecond) {
      assert.match(result.stdout, new RegExp(`${second.name} \\(.*\\): ${secondCached} cached, ${secondPending} to segment`));
    } else if (second) {
      assert.ok(!result.stdout.includes(`Search segmentation ${second.name} (`));
    }
  };

  await writeVersion("1.0");
  await configure({ ...config, browsers: { ...disabled, [first.name]: wrapper } });
  build(0, 2);
  if (second) {
    await configure({ ...config, browsers, concurrency: 1 });
    includeSecond = true;
    build(2, 0, 0, 2);
  }
  build(2, 0);
  await writeFile(join(posts, "first.md"), article("Updated 日本語"));
  build(1, 1);
  await writeVersion("2.0");
  build(0, 2, 2, 0);
  const firstCache = join(cache, "search", first.name);
  const [entry] = await readdir(firstCache);
  await writeFile(join(firstCache, entry), "{");
  build(1, 1, 2, 0);
  build(0, 2, 0, 2, ["--refresh-search-cache"]);
  build(2, 0);
  const icu = join(cache, "search", "icu4x");
  assert.deepEqual((await readdir(icu)).sort(), ["first", "second"].map(cacheName).sort());
  const cached = JSON.parse(await readFile(join(icu, cacheName("first")), "utf8"));
  assert.ok(cached.document.body.some(([word]: [string]) => word === "日本語"));
  assert.match(invoke().stdout, /icu4x \(2\.2\.0\): 2 cached, 0 to segment/);
  assert.ok((await readdir(firstCache)).every((file) => file.endsWith(".json")));
});

test("cache cleanup removes obsolete hashes from known browser directories only after publication", { timeout: 60_000 }, async (t) => {
  const fixture = await createBuildFixture(t);
  const { directory, posts, cache, output } = fixture;
  const wrapper = join(directory, "browser");
  const browserConfig = { ...config, browsers: { ...disabled, chromium: wrapper } };
  const searchCache = join(cache, "search");
  await fixture.configure(browserConfig);
  await Promise.all([
    writeBrowser(wrapper, respond),
    writeFile(join(posts, "keep.md"), article("keep")),
    writeFile(join(posts, "delete.md"), article("delete")),
    writeFile(join(posts, "old-name.md"), article("rename")),
  ]);
  let result = fixture.build();
  assert.equal(result.status, 0, result.stderr);

  const published = await readFile(join(output, "search/manifest.json"), "utf8");
  for (const name of ["chrome", "firefox", "webkitgtk", "unknown"]) {
    const browserCache = join(searchCache, name);
    await mkdir(browserCache);
    for (const id of ["keep", "delete", "old-name"]) await writeFile(join(browserCache, cacheName(id)), id);
  }
  const chromium = join(searchCache, "chromium");
  const target = join(directory, "unrelated-target");
  const link = join(chromium, cacheName("linked"));
  const subdirectory = join(chromium, cacheName("directory"));
  await Promise.all([
    writeFile(target, "target"),
    symlink(target, link),
    mkdir(subdirectory),
    writeFile(join(chromium, "notes.json"), "notes"),
    writeFile(join(chromium, cacheName("temporary") + ".tmp"), "temporary"),
    rm(join(posts, "delete.md")),
    rename(join(posts, "old-name.md"), join(posts, "new-name.md")),
  ]);

  await writeBrowser(wrapper, "process.exit(42);");
  result = fixture.build();
  assert.equal(result.status, 1, result.error?.message ?? result.stdout + result.stderr);
  assert.match(result.stderr, /exit code 42/);
  assert.equal(await readFile(join(output, "search/manifest.json"), "utf8"), published);
  for (const name of ["chrome", "chromium", "firefox", "webkitgtk", "icu4x"]) {
    for (const id of ["delete", "old-name"]) assert.ok(await readFile(join(searchCache, name, cacheName(id)), "utf8"));
  }
  assert.doesNotMatch(result.stdout, /Search cache cleanup/);

  await writeBrowser(wrapper, respond);
  result = fixture.build();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Search segmentation chromium \(.*\): 1 cached, 1 to segment/);
  assert.match(result.stdout, /deleted 10 obsolete file/);
  assert.deepEqual((await readdir(chromium)).sort(),
    [cacheName("keep"), cacheName("new-name"), cacheName("linked"), cacheName("directory"),
      "notes.json", cacheName("temporary") + ".tmp"].sort());
  assert.ok((await lstat(link)).isSymbolicLink());
  assert.ok((await lstat(subdirectory)).isDirectory());
  assert.equal(await readFile(target, "utf8"), "target");
  for (const name of ["chrome", "firefox", "webkitgtk"]) {
    assert.deepEqual(await readdir(join(searchCache, name)), [cacheName("keep")]);
    assert.equal(await readFile(join(searchCache, name, cacheName("keep")), "utf8"), "keep");
  }
  assert.deepEqual((await readdir(join(searchCache, "icu4x"))).sort(), [cacheName("keep"), cacheName("new-name")].sort());
  assert.equal((await readdir(join(searchCache, "unknown"))).length, 3);
});

test("disabling the search cache bypasses reads, writes and cleanup even during a forced refresh", { timeout: 60_000 }, async (t) => {
  const fixture = await createBuildFixture(t);
  const { directory, posts, cache } = fixture;
  const wrapper = join(directory, "browser");
  const searchCache = join(cache, "search");
  const chromium = join(searchCache, "chromium");
  const browserConfig = { ...config, browsers: { ...disabled, chromium: wrapper } };
  await Promise.all([
    writeBrowser(wrapper, respond),
    writeFile(join(posts, "keep.md"), article("keep")),
    writeFile(join(posts, "delete.md"), article("delete")),
  ]);

  function build(cached: number, pending: number, args: string[] = [], clean = false) {
    const result = fixture.build(args);
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`Search segmentation chromium \\(.*\\): ${cached} cached, ${pending} to segment`));
    assert.equal(result.stdout.includes("Search cache cleanup"), clean);
  }

  await fixture.configure({ ...browserConfig, cache: false });
  build(0, 2);
  await assert.rejects(lstat(searchCache), { code: "ENOENT" });
  // A file at the directory path makes any attempted cache lookup fail with ENOTDIR.
  await writeFile(searchCache, "blocking cache access");
  build(0, 2, ["--refresh-search-cache"]);
  assert.equal(await readFile(searchCache, "utf8"), "blocking cache access");
  await rm(searchCache);

  await fixture.configure(browserConfig);
  build(0, 2, [], true);
  async function snapshot() {
    return Promise.all((await readdir(chromium)).sort().map(async (file) => {
      const path = join(chromium, file);
      const { ino, mtimeNs, ctimeNs } = await lstat(path, { bigint: true });
      return { file, ino, mtimeNs, ctimeNs, contents: await readFile(path, "utf8") };
    }));
  }
  const before = await snapshot();
  assert.equal(before.length, 2);

  await fixture.configure({ ...browserConfig, cache: false });
  build(0, 2);
  build(0, 2);
  await rm(join(posts, "delete.md"));
  build(0, 1);
  build(0, 1, ["--refresh-search-cache"]);
  assert.deepEqual(await snapshot(), before);

  await fixture.configure(browserConfig);
  build(1, 0, [], true);
  assert.deepEqual(await snapshot(), before.filter(({ file }) => file === cacheName("keep")));
});

test("batch transfers count UTF-8 JSON bytes and isolate oversized articles", { timeout: 30_000 }, async (t) => {
  const { directory, cache, work } = await createBuildFixture(t);
  const wrapper = join(directory, "browser");
  const log = join(directory, "batches.jsonl");
  const target = 1024 * 1024;
  const first = searchArticle("first", '日本語 "\\');
  const second = searchArticle("second", "small");
  const slack = target - Buffer.byteLength(JSON.stringify({ batch: 1, documents: [first, second] }));
  // Use three-byte whitespace to exercise transfer sizes independently of word-break complexity.
  const padding = "\u3000";
  first.body += padding.repeat(Math.floor(slack / 3)) + " ".repeat(slack % 3);
  const documents = [first, second, searchArticle("third", padding.repeat(175_000)),
    searchArticle("fourth", padding.repeat(175_000)), searchArticle("oversized", padding.repeat(350_000)),
    searchArticle("last", "finish")];
  const browserConfig = { ...config, browsers: { ...disabled, chromium: wrapper }, cache: false };
  const options = { cacheDirectory: join(cache, "search"), workDirectory: work };
  const observe = (haltAt: number) => browserRequests + `
    const haltAt = ${haltAt};
    const { appendFile } = await import("node:fs/promises");
    while (true) {
      const response = await next();
      if (response.status === 204) break;
      const json = await response.text();
      const { batch, documents } = JSON.parse(json);
      await appendFile(${JSON.stringify(log)}, JSON.stringify({
        pid: process.pid, batch, ids: documents.map(({ id }) => id), bytes: Buffer.byteLength(json)
      }) + "\\n");
      if (batch === haltAt) await new Promise(() => setInterval(() => {}, 500));
      if (!(await post({ batch, documents: documentsFor(documents) })).ok) break;
    }
  `;
  await writeBrowser(wrapper, observe(0));
  const [segmented] = await collectSegmentations(documents, browserConfig, options);
  assert.deepEqual(segmented.map(({ id }) => id), documents.map(({ id }) => id));
  const batches: { pid: number; batch: number; ids: string[]; bytes: number }[] =
    (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(new Set(batches.map(({ pid }) => pid)).size, 1);
  assert.deepEqual(batches.map(({ batch }) => batch), [1, 2, 3, 4, 5]);
  assert.deepEqual(batches.map(({ ids }) => ids), [["first", "second"], ["third"], ["fourth"], ["oversized"], ["last"]]);
  assert.equal(batches[0].bytes, target);
  assert.ok(batches[1].bytes + batches[2].bytes > target);
  assert.ok(batches[3].bytes > target);
  assert.ok(batches.filter(({ batch }) => batch !== 4).every(({ bytes }) => bytes <= target));

  await writeBrowser(wrapper, observe(2));
  await assert.rejects(
    collectSegmentations(documents, { ...browserConfig, cache: true, timeout: 1_000 }, options),
    /timed out after 1000 ms/i,
  );
  const cached = await readdir(join(options.cacheDirectory, "chromium"));
  assert.deepEqual(cached.sort(), ["first", "second"].map(cacheName).sort());
});

test("batched browser segmentation preserves index serialization and search results", { timeout: 60_000 }, async (t) => {
  const [browser] = await findBrowsers(search);
  const { cache, work } = await createBuildFixture(t);
  const browserConfig = { ...config, browsers: { ...disabled, [browser.name]: browser.executable }, cache: false };
  const options = { cacheDirectory: cache, workDirectory: work };
  const compact = [
    { ...searchArticle("alpha", "日本語 DNS"), code: "wsl --import alpha" },
    { ...searchArticle("beta", "C++ Linux"), code: "systemd-resolved" },
    searchArticle("gamma", "DNS Linux DNS"),
  ];
  const expanded = compact.map((document) => ({
    ...document, body: document.body + "\u3000".repeat(200_000),
  }));
  // The added whitespace crosses a batch boundary and cannot produce search tokens.
  const [single] = await collectSegmentations(compact, browserConfig, options);
  const [batched] = await collectSegmentations(expanded, browserConfig, options);
  assert.deepEqual(batched, single);

  const index = (entries: typeof single) => ({
    title: createUnsplitIndex(entries, "title"),
    text: createUnsplitIndex(entries, "text"),
    code: createUnsplitIndex(entries, "code"),
  });
  const singleIndex = index(single);
  const batchedIndex = index(batched);
  for (const kind of ["title", "text", "code"] as const) {
    assert.deepEqual(batchedIndex[kind].toJSON(), singleIndex[kind].toJSON());
    assert.deepEqual(splitIndex(batched, kind), splitIndex(single, kind));
  }
  for (const [terms, includeCode] of [[["dns"], false], [["linux"], false], [["import"], true]] as const) {
    const getHits = async ({ title, text, code }: typeof singleIndex) =>
      intersectPostings(await collectPostings(terms, async () => includeCode ? [title, text, code] : [title, text]));
    const expected = await getHits(singleIndex);
    assert.ok(expected.length > 0);
    assert.deepEqual(await getHits(batchedIndex), expected);
  }
});
