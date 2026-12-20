import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { loadSiteConfiguration } from "../src/build/site-configuration.ts";
import { articlesPage } from "../src/templates/pages.ts";
import { createBuildFixture } from "./build-fixture.ts";

const beforeNewYear = new Date("2027-01-01T08:59:59.999+09:00");
const afterNewYear = new Date("2026-12-31T19:00:00.000-05:00");

test("site configuration accepts an absent file and omitted optional fields", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "blog-config-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "site.yaml");
  const load = () => loadSiteConfiguration(directory, beforeNewYear);
  assert.deepEqual(await load(), { title: "Technical Blog" });
  await writeFile(filename, "{}");
  assert.deepEqual(await load(), { title: "Technical Blog" });
  await writeFile(filename, "title: Custom blog");
  assert.deepEqual(await load(), { title: "Custom blog" });
  await writeFile(filename, "copyright: { holder: Example }");
  assert.deepEqual(await load(), {
    title: "Technical Blog", copyright: { holder: "Example", startYear: 2026, endYear: 2026 },
  });
});

test("copyright uses the UTC year at build start and displays a range after rollover", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "blog-config-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "site.yaml");
  const assets = { siteCss: "/site.css", siteJs: "/site.js", searchWorker: "/search.js", icuModule: "/icu.js" };
  const page = async (now: Date) => articlesPage(
    new URL("https://example.com/"), assets, await loadSiteConfiguration(directory, now), [], 1,
  );

  await writeFile(filename, "copyright: { holder: Example }");
  assert.match(await page(beforeNewYear), /© 2026 Example<\/span>/);
  assert.match(await page(afterNewYear), /© 2027 Example<\/span>/);
  await writeFile(filename, "copyright: { holder: Example, startYear: 2026 }");
  assert.match(await page(beforeNewYear), /© 2026 Example<\/span>/);
  assert.match(await page(afterNewYear), /© 2026–2027 Example<\/span>/);
  await writeFile(filename, "copyright: { holder: Example, startYear: 2027 }");
  await assert.rejects(page(beforeNewYear), /site\.yaml: copyright\.startYear.*build year \(2026\)/);
  assert.match(await page(afterNewYear), /© 2027 Example<\/span>/);
});

test("site configuration identifies invalid fields and YAML syntax", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "blog-config-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "site.yaml");
  const invalid = [
    ["", /site configuration must be a mapping/],
    ["[title]", /site configuration must be a mapping/],
    ["title: '  '", /title.*non-blank string/],
    ["title: 123", /title.*non-blank string/],
    ["title:", /title.*non-blank string/],
    ["copyright:", /copyright.*mapping/],
    ["copyright: [Example]", /copyright.*mapping/],
    ["copyright: {}", /copyright\.holder.*non-blank string/],
    ["copyright: { holder: '   ' }", /copyright\.holder.*non-blank string/],
    ["copyright: { holder: false }", /copyright\.holder.*non-blank string/],
    ["unknown: example", /Unsupported field unknown/],
    ["copyright: { holder: Example, endYear: 2027 }", /Unsupported field copyright\.endYear/],
    ["1: example", /field names must be strings/],
    ["title: One\ntitle: Two", /keys must be unique[\s\S]*title/i],
    ["copyright: { holder: One, holder: Two }", /keys must be unique[\s\S]*holder/i],
    ["title: [unclosed", /title/],
    ["title: One\n---\ntitle: Two", /multiple documents/i],
    ["title: !!js/function '() => 42'", /[\s\S]*title/],
    ["title: *missing", /title.*alias/],
    ["title: &name Example\ncopyright: { holder: *name }", /copyright\.holder.*alias/],
    ["title: &key title\n? *key\n: example", /alias as a field name/],
  ] as const;
  for (const [source, diagnostic] of invalid) {
    await writeFile(filename, source);
    await assert.rejects(loadSiteConfiguration(directory, beforeNewYear), (error: Error) => {
      assert.ok(error.message.startsWith(`${filename}: `), JSON.stringify(source));
      assert.match(error.message, diagnostic, JSON.stringify(source));
      return true;
    });
  }
  for (const startYear of ["0", "-1", "2026.0", "1.5", '"2026"', "false", "null", "2027", "2027000000000000000"]) {
    await writeFile(filename, `copyright: { holder: Example, startYear: ${startYear} }`);
    await assert.rejects(loadSiteConfiguration(directory, beforeNewYear), /site\.yaml: copyright\.startYear.*positive integer/);
  }
});

test("builds use the selected content directory and preserve dist on configuration errors", { timeout: 90_000 }, async (t) => {
  const { build, directory, posts, output } = await createBuildFixture(t);
  const content = await mkdtemp(join(tmpdir(), "blog-content-test-"));
  t.after(() => rm(content, { recursive: true, force: true }));
  const externalPosts = join(content, "posts");
  const filename = join(content, "site.yaml");
  const source = "---\ntitle: Example post\ndescription: Description\npubDatetime: 2026-01-01T00:00:00Z\n---\nExample content.\n";
  const siteTitle = `Blog <&> "quotes" 'apostrophe' 🐄`;
  const holder = `Holder <&> "quotes" 'apostrophe'`;
  await mkdir(externalPosts);
  await Promise.all([
    writeFile(join(posts, "local.md"), source),
    writeFile(filename, `title: ${JSON.stringify(siteTitle)}\ncopyright: { holder: ${JSON.stringify(holder)} }\n`),
    writeFile(join(content, "site.config.ts"), 'throw new Error("Content code ran");\n'),
    mkdir(join(externalPosts, "directory.md")),
    ...Array.from({ length: 21 }, (_, i) => writeFile(join(externalPosts, `external-${i}.md`), source)),
  ]);
  await symlink("external-0.md", join(externalPosts, "symlink.md"));

  const published = (file: string) => readFile(join(output, file), "utf8");
  const legacy = build();
  assert.equal(legacy.status, 0, legacy.stdout + legacy.stderr);
  assert.match(await published("index.html"), /<title>Technical Blog<\/title>/);
  assert.doesNotMatch(await published("local.html"), /site-copyright/);
  await assert.rejects(published("external-0.html"), { code: "ENOENT" });

  const escapedTitle = "Blog &lt;&amp;&gt; &quot;quotes&quot; &#39;apostrophe&#39; 🐄";
  const escapedHolder = "Holder &lt;&amp;&gt; &quot;quotes&quot; &#39;apostrophe&#39;";
  for (const contentDirectory of [relative(directory, content), content]) {
    const result = build([], { contentDirectory });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Built 21 articles and 2 list pages/);
    for (const [file, title] of [
      ["index.html", escapedTitle], ["page-2.html", `${escapedTitle} · 2`],
      ["external-0.html", `Example post · ${escapedTitle}`], ["404.html", `404 · ${escapedTitle}`],
    ]) {
      const html = await published(file);
      assert.ok(html.includes(`<title>${title}</title>`), file);
      assert.ok(html.includes(`>${escapedTitle}</a>`), file);
      assert.ok(html.includes(`type="application/rss+xml" title="${escapedTitle}"`), file);
      const footer = html.slice(html.indexOf("<footer"), html.indexOf("</footer>"));
      assert.match(footer, /href="\/feed\.xml"/);
      assert.match(footer, /class="site-copyright">© \d{4} /);
      assert.ok(footer.includes(`${escapedHolder}</span>`), file);
      assert.ok(!html.includes(siteTitle) && !html.includes(holder), file);
    }
    const feed = await published("feed.xml");
    assert.ok(feed.includes(`<title>${escapedTitle}</title>`));
    assert.ok(feed.includes(`<description>${escapedTitle}</description>`));
    assert.ok(!feed.includes(siteTitle));
    for (const file of ["local.html", "directory.html", "symlink.html"]) {
      await assert.rejects(published(file), { code: "ENOENT" });
    }
  }

  const names = (await readdir(output)).sort();
  const files = ["index.html", "external-0.html", "feed.xml", "sitemap.xml", "search/manifest.json"];
  const previous = await Promise.all(files.map(published));
  await writeFile(filename, "copyright: { holder: 10 }");
  const failed = build([], { contentDirectory: content });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.ok(failed.stderr.includes(`${filename}: copyright.holder`));
  assert.deepEqual((await readdir(output)).sort(), names);
  assert.deepEqual(await Promise.all(files.map(published)), previous);
});
