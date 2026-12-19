import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { search } from "../site.config.ts";
import { findBrowsers } from "../src/search/browsers.ts";
import type { SearchConfig } from "../src/search/browsers.ts";

const disabled = { chrome: false, chromium: false, firefox: false, webkitgtk: false };
const config: SearchConfig = { browsers: disabled, timeout: 30_000, concurrency: 2, cache: true };
const article = (body: string) =>
  `---\ntitle: Browser Search\ndescription: Test indexing\npubDatetime: 2026-01-01T00:00:00Z\n---\n${body}\n`;

async function withFixture(task: (directory: string, configure: (config: SearchConfig) => Promise<void>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "blog-build-test-"));
  try {
    await Promise.all([
      cp("src", join(directory, "src"), { recursive: true }),
      symlink(resolve("node_modules"), join(directory, "node_modules")),
      cp("package.json", join(directory, "package.json")),
      mkdir(join(directory, "posts")),
      mkdir(join(directory, "dist")),
    ]);
    await Promise.all([
      writeFile(join(directory, "posts", "first.md"), article("DNS 設定")),
      writeFile(join(directory, "posts", "second.md"), article("Chrome C++ example.com")),
      writeFile(join(directory, "dist", "existing.txt"), "previous output"),
    ]);
    await task(directory, async (config) => {
      await writeFile(join(directory, "site.config.ts"),
        (await readFile("site.config.ts", "utf8")) + `\nObject.assign(search, ${JSON.stringify(config)});\n`);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function invoke(directory: string, args: string[] = [], path = process.env.PATH) {
  return spawnSync(process.execPath, ["src/build/main.ts", ...args], {
    cwd: directory, env: { ...process.env, PATH: path }, encoding: "utf8", timeout: 45_000,
  });
}

test("browser configuration failures and invalid responses preserve published output", { timeout: 60_000 }, async () => {
  await withFixture(async (directory, configure) => {
    const wrapper = join(directory, "browser");
    const attempts = [
      { browsers: disabled, error: /all search browsers are disabled/i },
      { browsers: { ...disabled, chrome: true }, path: directory, error: /no enabled search browser was found/i },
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
      if (script) {
        await writeFile(wrapper, `#!${process.execPath}\n(async () => {
          if (process.argv.includes("--version")) { console.log("Test Browser 1.0"); return; }
          ${script}
        })().catch((error) => { console.error(error); process.exitCode = 1; });`, { mode: 0o755 });
      }
      const timesOut = script?.startsWith("setInterval");
      await configure({ ...config, browsers, timeout: timesOut ? 1000 : 5000 });
      const result = invoke(directory, [], path);
      assert.equal(result.status, 1, result.error?.message ?? result.stdout + result.stderr);
      assert.match(result.stderr, error);
      assert.match(result.stderr, /In site.config.ts/);
      if (timesOut) assert.match(result.stdout, /0 cached, 2 to segment/);
      assert.deepEqual(await readdir(join(directory, "dist")), ["existing.txt"]);
      assert.equal(await readFile(join(directory, "dist", "existing.txt"), "utf8"), "previous output");
      assert.deepEqual(await readdir(join(directory, ".cache")), []);
    }
  });
});

test("search cache tracks articles and browser versions and refreshes on demand", { timeout: 120_000 }, async () => {
  const [first, second] = await findBrowsers(search);
  await withFixture(async (directory, configure) => {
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
      const result = invoke(directory, args);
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
    await writeFile(join(directory, "posts", "first.md"), article("Updated 日本語"));
    build(1, 1);
    await writeVersion("2.0");
    build(0, 2, 2, 0);
    const firstCache = join(directory, ".cache", "search", first.name);
    const [entry] = await readdir(firstCache);
    await writeFile(join(firstCache, entry), "{");
    build(1, 1, 2, 0);
    build(0, 2, 0, 2, ["--refresh-search-cache"]);
    build(2, 0);
    assert.ok((await readdir(firstCache)).every((file) => file.endsWith(".json")));
  });
});
