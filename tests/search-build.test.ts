import assert from "node:assert/strict";
import { lstat, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { search } from "../site.config.ts";
import { findBrowsers } from "../src/search/browsers.ts";
import type { SearchConfig } from "../src/search/browsers.ts";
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

const respond = `
  const url = process.argv.at(-1);
  const input = await fetch(new URL("input", url)).then((response) => response.json());
  const documents = input.map(({ id }) => ({ id, title: [["browser", 1]], description: [], headings: [], body: [], code: [] }));
  await fetch(new URL("result", url), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ documents })
  });
`;
const cacheName = (id: string) => createHash("sha256").update(id).digest("hex") + ".json";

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
  const attempts = [
    { browsers: disabled, error: /all search browsers are disabled/i },
    { browsers: { ...disabled, firefox: true }, path: directory, error: /Missing search browser requirements: firefox/ },
    { browsers: { ...disabled, chrome: true, chromium: true, firefox: join(directory, "missing-firefox") },
      path: directory, error: /requirements: chromium .*firefox .*missing-firefox/ },
    { browsers: { ...disabled, webkitgtk: detected }, path: directory, error: /Xvfb \(required by webkitgtk\)/ },
    { browsers: { ...disabled, chrome: join(directory, "missing") }, error: /missing or cannot be executed/ },
    { browsers: { ...disabled, chrome: wrapper }, script: "process.exit(42);", error: /exit code 42/ },
    { browsers: { ...disabled, chrome: wrapper }, script: "setInterval(() => {}, 1000);", error: /timed out after 1000 ms/i },
    { browsers: { ...disabled, chrome: wrapper }, script: `
      await fetch(new URL("result", process.argv.at(-1)), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: '{"documents":[]}'
      });
    `, error: /expected segmentation for 2 article/i },
    { browsers: { ...disabled, chrome: wrapper }, script: `
      const url = process.argv.at(-1);
      const input = await fetch(new URL("input", url)).then((response) => response.json());
      const documents = input.map(({ id }) => ({ id, title: [["browser", 500]], description: [], headings: [], body: [], code: [] }));
      await fetch(new URL("result", url), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ documents })
      });
    `, error: /token counts exceed the input length/i },
  ];
  for (const { browsers, path, script, error } of attempts) {
    if (script) await writeBrowser(wrapper, script);
    const timesOut = script?.startsWith("setInterval");
    await configure({ ...config, browsers, timeout: timesOut ? 1000 : 5000 });
    const result = build([], path);
    assert.equal(result.status, 1, result.error?.message ?? result.stdout + result.stderr);
    assert.match(result.stderr, error);
    if (browsers !== disabled) assert.match(result.stderr, /In site.config.ts/);
    if (timesOut) assert.match(result.stdout, /0 cached, 2 to segment/);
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
  assert.ok((await readdir(firstCache)).every((file) => file.endsWith(".json")));
});

test("cache cleanup removes obsolete hashes from known browser directories only after publication", { timeout: 60_000 }, async (t) => {
  const fixture = await createBuildFixture(t);
  const { directory, posts, cache, output } = fixture;
  const wrapper = join(directory, "browser");
  const browserConfig = { ...config, browsers: { ...disabled, chrome: wrapper } };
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
  for (const name of ["chromium", "firefox", "webkitgtk", "unknown"]) {
    const browserCache = join(searchCache, name);
    await mkdir(browserCache);
    for (const id of ["keep", "delete", "old-name"]) await writeFile(join(browserCache, cacheName(id)), id);
  }
  const chrome = join(searchCache, "chrome");
  const target = join(directory, "unrelated-target");
  const link = join(chrome, cacheName("linked"));
  const subdirectory = join(chrome, cacheName("directory"));
  await Promise.all([
    writeFile(target, "target"),
    symlink(target, link),
    mkdir(subdirectory),
    writeFile(join(chrome, "notes.json"), "notes"),
    writeFile(join(chrome, cacheName("temporary") + ".tmp"), "temporary"),
    rm(join(posts, "delete.md")),
    rename(join(posts, "old-name.md"), join(posts, "new-name.md")),
  ]);

  await writeBrowser(wrapper, "process.exit(42);");
  result = fixture.build();
  assert.equal(result.status, 1, result.error?.message ?? result.stdout + result.stderr);
  assert.match(result.stderr, /exit code 42/);
  assert.equal(await readFile(join(output, "search/manifest.json"), "utf8"), published);
  for (const name of ["chrome", "chromium", "firefox", "webkitgtk"]) {
    for (const id of ["delete", "old-name"]) assert.ok(await readFile(join(searchCache, name, cacheName(id)), "utf8"));
  }
  assert.doesNotMatch(result.stdout, /Search cache cleanup/);

  await writeBrowser(wrapper, respond);
  result = fixture.build();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 cached, 1 to segment/);
  assert.match(result.stdout, /deleted 8 obsolete file/);
  assert.deepEqual((await readdir(chrome)).sort(),
    [cacheName("keep"), cacheName("new-name"), cacheName("linked"), cacheName("directory"),
      "notes.json", cacheName("temporary") + ".tmp"].sort());
  assert.ok((await lstat(link)).isSymbolicLink());
  assert.ok((await lstat(subdirectory)).isDirectory());
  assert.equal(await readFile(target, "utf8"), "target");
  for (const name of ["chromium", "firefox", "webkitgtk"]) {
    assert.deepEqual(await readdir(join(searchCache, name)), [cacheName("keep")]);
    assert.equal(await readFile(join(searchCache, name, cacheName("keep")), "utf8"), "keep");
  }
  assert.equal((await readdir(join(searchCache, "unknown"))).length, 3);
});

test("disabling the search cache bypasses reads, writes and cleanup even during a forced refresh", { timeout: 60_000 }, async (t) => {
  const fixture = await createBuildFixture(t);
  const { directory, posts, cache } = fixture;
  const wrapper = join(directory, "browser");
  const searchCache = join(cache, "search");
  const chrome = join(searchCache, "chrome");
  const browserConfig = { ...config, browsers: { ...disabled, chrome: wrapper } };
  await Promise.all([
    writeBrowser(wrapper, respond),
    writeFile(join(posts, "keep.md"), article("keep")),
    writeFile(join(posts, "delete.md"), article("delete")),
  ]);

  function build(cached: number, pending: number, args: string[] = [], clean = false) {
    const result = fixture.build(args);
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`${cached} cached, ${pending} to segment`));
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
    return Promise.all((await readdir(chrome)).sort().map(async (file) => {
      const path = join(chrome, file);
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
