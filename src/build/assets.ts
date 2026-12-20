import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { root } from "./operation.ts";

const staticPath = "assets/static";
const target = ["chrome120", "firefox121", "safari17"];

export interface AssetPaths {
  siteCss: string;
  siteJs: string;
  searchWorker: string;
  icuModule: string;
  mathCss?: string;
}

async function writeStylesheet(directory: string, name: string, css: string | Buffer) {
  const hash = createHash("sha256").update(css).digest("hex").slice(0, 16);
  const path = `${staticPath}/${name}-${hash}.css`;
  await writeFile(join(directory, path), css);
  return path;
}

async function writeFileGroup(directory: string, name: string, files: Record<string, Uint8Array>, signal: AbortSignal) {
  const filenames = Object.keys(files).sort();
  const hash = createHash("sha256");
  for (const file of filenames) {
    // Length metadata keeps the filename and content boundaries unambiguous.
    hash.update(JSON.stringify([file, files[file].byteLength])).update(files[file]);
  }
  const path = `${staticPath}/${name}-${hash.digest("hex").slice(0, 16)}`;
  await mkdir(join(directory, path));
  for (const file of filenames) {
    signal.throwIfAborted();
    await writeFile(join(directory, path, file), files[file]);
  }
  return path;
}

export async function writeAssets(directory: string, signal: AbortSignal): Promise<AssetPaths> {
  const outdir = join(directory, staticPath);
  await mkdir(outdir, { recursive: true });
  const options = {
    absWorkingDir: root, bundle: true, format: "esm", platform: "browser", target, minify: true, logLevel: "warning",
  } as const;
  const icuSource = fileURLToPath(new URL("../", import.meta.resolve("icu")));
  // Keep ICU4X in its own entry so failed module loads can be retried independently.
  const [css, icu, wasm, license] = await Promise.all([
    readFile(join(root, "src/styles/site.css")),
    build({
      ...options, entryPoints: ["src/search/icu-tokenizer.ts"], external: ["fs"],
      outfile: join(outdir, "tokenize.js"), write: false,
    }),
    readFile(join(icuSource, "icu_capi.wasm")),
    readFile(join(icuSource, "LICENSE")),
  ]);
  signal.throwIfAborted();
  const { metafile } = await build({
    ...options, entryPoints: { site: "src/client/site.ts", "search-worker": "src/client/search-worker.ts" },
    outdir, splitting: true, entryNames: "[name]-[hash]", chunkNames: "[name]-[hash]", metafile: true,
  });
  function entryPath(source: string) {
    const entry = Object.entries(metafile.outputs).find(([, info]) => info.entryPoint === source);
    if (!entry) throw new Error(`Missing JavaScript bundle for ${source}.`);
    return relative(directory, join(root, entry[0])).replaceAll("\\", "/");
  }

  signal.throwIfAborted();
  const icuPath = await writeFileGroup(directory, "icu", {
    "tokenize.js": icu.outputFiles[0].contents, "icu_capi.wasm": wasm, "LICENSE.txt": license,
  }, signal);
  return {
    siteCss: await writeStylesheet(directory, "site", css),
    siteJs: entryPath("src/client/site.ts"),
    searchWorker: entryPath("src/client/search-worker.ts"),
    icuModule: `${icuPath}/tokenize.js`,
  };
}

export async function writeMathAssets(directory: string, css: string, signal: AbortSignal) {
  const requireFromMathJax = createRequire(import.meta.resolve("mathjax"));
  const fontPackage = requireFromMathJax.resolve("@mathjax/mathjax-newcm-font/package.json");
  const source = join(dirname(fontPackage), "chtml", "woff2");
  const fontUrl = /url\("\.\/fonts\/([\w-]+\.woff2)"\)/g;
  const filenames = new Set(Array.from(css.matchAll(fontUrl), (match) => match[1]));
  if (filenames.size === 0) throw new Error("MathJax produced a stylesheet without font URLs.");
  const files = Object.fromEntries(await Promise.all([...filenames].map(async (file) => {
    signal.throwIfAborted();
    return [file, await readFile(join(source, file))];
  })));
  const fontPath = await writeFileGroup(directory, "fonts", files, signal);
  const relativeFontPath = fontPath.slice(staticPath.length + 1);
  signal.throwIfAborted();
  return writeStylesheet(directory, "mathjax", css.replace(fontUrl, (_, file: string) =>
    `url("./${relativeFontPath}/${file}")`));
}
