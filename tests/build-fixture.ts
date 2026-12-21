import { spawn, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import type { SearchConfig } from "../src/search/browsers.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function createBuildFixture(t: TestContext, includeArticles = false) {
  const directory = await mkdtemp(join(tmpdir(), "blog-build-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const posts = join(directory, "posts");
  const output = join(directory, "dist");
  const cache = join(directory, ".cache");
  const work = join(directory, "work");
  const config = await readFile(join(root, "site.config.ts"), "utf8");
  await Promise.all([
    cp(join(root, "src"), join(directory, "src"), { recursive: true }),
    symlink(join(root, "node_modules"), join(directory, "node_modules")),
    cp(join(root, "package.json"), join(directory, "package.json")),
    includeArticles ? cp(join(root, "tests/fixtures/articles"), posts, { recursive: true }) : mkdir(posts),
    mkdir(work),
    writeFile(join(directory, "site.config.ts"), config),
  ]);

  return {
    directory, posts, output, cache, work,
    configure(search: SearchConfig) {
      return writeFile(join(directory, "site.config.ts"), config + `\nObject.assign(search, ${JSON.stringify(search)});\n`);
    },
    build(args: string[] = [], options: { path?: string; contentDirectory?: string; publicUrl?: string } = {}) {
      return spawnSync(process.execPath, ["src/build/main.ts", ...args], {
        cwd: directory,
        env: {
          ...process.env, PATH: options.path ?? process.env.PATH, BLOG_CONTENT_DIR: options.contentDirectory,
          BLOG_PUBLIC_URL: options.publicUrl ?? process.env.BLOG_PUBLIC_URL,
        },
        encoding: "utf8", timeout: 110_000,
      });
    },
    startBuild(args: string[] = []) {
      return spawn(process.execPath, ["src/build/main.ts", ...args], {
        cwd: directory, env: { ...process.env, BLOG_CONTENT_DIR: undefined }, stdio: ["ignore", "pipe", "pipe"],
      });
    },
  };
}
