import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { findBrowsers, searchBrowserNames, withBrowser } from "./browsers.ts";
import type { Browser, SearchConfig } from "./browsers.ts";
import { isSearchToken } from "./tokenize.ts";
import { searchFields } from "./types.ts";
import type { SearchDocument, SegmentedDocument } from "./types.ts";

const cacheVersion = 1;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const cacheFilename = (id: string) => `${digest(id)}.json`;
const cacheFilePattern = /^[a-f0-9]{64}\.json$/;
const bundleEntry = new URL("./segment-page.ts", import.meta.url);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateDocument(value: unknown, source: SearchDocument): SegmentedDocument {
  if (!record(value) || value.id !== source.id || Object.keys(value).length !== searchFields.length + 1) {
    throw new Error(`Invalid segmentation document for ${source.id}.`);
  }
  for (const field of searchFields) {
    const entries = value[field];
    if (!Array.isArray(entries)) throw new Error(`Invalid segmentation field ${source.id}/${field}.`);
    const seen = new Set<string>();
    let length = 0;
    // Bound the total even when browser Unicode tables differ from Node's.
    const input = source[field];
    const limit = /^[\x00-\x7f]*$/.test(input) ? input.length : input.length * 32;
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new Error(`Invalid token entry in ${source.id}/${field}.`);
      }
      const [token, count] = entry;
      if (typeof token !== "string" || !(isSearchToken(token) || /\p{Cn}/u.test(token)) ||
          seen.has(token) || !Number.isSafeInteger(count) || count < 1) {
        throw new Error(`Invalid token or count in ${source.id}/${field}.`);
      }
      seen.add(token);
      length += token.length * count;
      if (length > limit) throw new Error(`Token counts exceed the input length in ${source.id}/${field}.`);
    }
  }
  return value as SegmentedDocument;
}

function validateBatch(value: unknown, input: SearchDocument[]) {
  if (record(value) && typeof value.error === "string") throw new Error(`Browser segmentation failed: ${value.error}`);
  const documents = record(value) ? value.documents : undefined;
  if (!Array.isArray(documents) || documents.length !== input.length) {
    throw new Error(`Expected segmentation for ${input.length} article(s).`);
  }
  return documents.map((document, index) => validateDocument(document, input[index]));
}

interface Job {
  input: SearchDocument[];
  resolve: (documents: SegmentedDocument[]) => void;
  reject: (error: unknown) => void;
}

async function readResult(request: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new Error("The browser segmentation response exceeded its size limit.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function serveSegmentation(script: string) {
  const prefix = `/${randomUUID()}/`;
  const jobs = new Map<string, Job>();
  const send = (response: ServerResponse, type: string, content: string) =>
    response.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }).end(content);
  const server = createServer((request, response) => {
    const path = request.url ?? "";
    if (!path.startsWith(prefix)) {
      response.writeHead(404).end();
      return;
    }
    const [name, resource, extra] = path.slice(prefix.length).split("/");
    const job = jobs.get(name);
    if (!job || extra !== undefined) {
      response.writeHead(404).end();
      return;
    }
    if (request.method === "GET") {
      switch (resource) {
        case "":
          send(response, "text/html; charset=utf-8",
            '<!doctype html><meta charset="utf-8"><title>Search indexing</title><script type="module" src="./segment.js"></script>');
          return;
        case "segment.js":
          send(response, "text/javascript; charset=utf-8", script);
          return;
        case "input":
          send(response, "application/json", JSON.stringify(job.input));
          return;
      }
    }
    if (request.method !== "POST" || resource !== "result" ||
        request.headers["content-type"] !== "application/json") {
      response.writeHead(404).end();
      return;
    }
    const inputBytes = Buffer.byteLength(JSON.stringify(job.input));
    void readResult(request, 4096 + inputBytes * 64).then((data) => {
      const documents = validateBatch(data, job.input);
      response.writeHead(204).end();
      job.resolve(documents);
    }).catch((error: unknown) => {
      response.writeHead(400).end();
      job.reject(error);
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Could not open the search segmentation server.");
  return {
    async run(name: string, input: SearchDocument[], visit: (url: string, result: Promise<SegmentedDocument[]>) => Promise<SegmentedDocument[]>) {
      const result = new Promise<SegmentedDocument[]>((resolve, reject) => {
        jobs.set(name, { input, resolve, reject });
      });
      try {
        return await visit(`http://127.0.0.1:${address.port}${prefix}${name}/`, result);
      } finally {
        jobs.delete(name);
      }
    },
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

async function readCache(path: string, key: string, source: SearchDocument) {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (record(value) && value.key === key && record(value.document) &&
        value.checksum === digest(JSON.stringify(value.document))) {
      return validateDocument(value.document, source);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && code !== "ENOENT") throw error;
    // Invalid or stale cache entries are replaced by the next successful batch.
  }
}

async function writeCache(path: string, key: string, document: SegmentedDocument) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const checksum = digest(JSON.stringify(document));
    await writeFile(temporary, JSON.stringify({ key, checksum, document }), { flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function isCacheDirectory(path: string) {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function cleanSearchCache(directory: string, articleIds: readonly string[]) {
  const valid = new Set(articleIds.map(cacheFilename));
  let deleted = 0;
  const warn = (error: unknown) => console.warn("Could not clean up the search cache.", error);
  try {
    if (await isCacheDirectory(directory)) {
      for (const name of searchBrowserNames) {
        const path = join(directory, name);
        try {
          if (!await isCacheDirectory(path)) continue;
          for (const entry of await readdir(path, { withFileTypes: true })) {
            if (!entry.isFile() || !cacheFilePattern.test(entry.name) || valid.has(entry.name)) continue;
            try {
              await unlink(join(path, entry.name));
              deleted++;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn(error);
            }
          }
        } catch (error) {
          warn(error);
        }
      }
    }
  } catch (error) {
    warn(error);
  }
  console.log(`Search cache cleanup: deleted ${deleted} obsolete file(s).`);
}

export async function collectSegmentations(
  documents: readonly SearchDocument[], config: SearchConfig,
  options: { cacheDirectory: string; workDirectory: string; refresh?: boolean; browsers?: Browser[] },
): Promise<SegmentedDocument[][]> {
  try {
    if (!Number.isInteger(config.concurrency) || config.concurrency < 1) throw new Error("Search concurrency must be a positive integer.");
    if (!Number.isInteger(config.timeout) || config.timeout < 1 || config.timeout > 2_147_483_647) {
      throw new Error("Search timeout must be a positive number of milliseconds up to 2147483647.");
    }
    const browsers = options.browsers ?? await findBrowsers(config);
    const script = (await build({
      entryPoints: [fileURLToPath(bundleEntry)], bundle: true, write: false,
      platform: "browser", format: "esm", target: ["chrome120", "firefox121", "safari17"], minify: true,
    })).outputFiles[0].text;
    const tokenizer = digest(script);
    const inputs = documents.map((source) => ({
      source, filename: cacheFilename(source.id), hash: digest(JSON.stringify(source)),
    }));
    const abort = new AbortController();
    let server: ReturnType<typeof serveSegmentation> | undefined;
    const results: SegmentedDocument[][] = [];
    let next = 0;
    const work = await mkdtemp(join(options.workDirectory, "browsers-"));
    async function processBrowsers() {
      while (!abort.signal.aborted && next < browsers.length) {
        const index = next++;
        const browser = browsers[index];
        results[index] = await withBrowser(browser, join(work, browser.name), config.timeout, abort.signal, async ({ version, visit }) => {
          const fingerprint = [cacheVersion, tokenizer, browser.name, browser.executable, version];
          const directory = join(options.cacheDirectory, browser.name);
          const entries: { source: SearchDocument; path: string; key: string; cached?: SegmentedDocument }[] = [];
          for (const { source, filename, hash } of inputs) {
            abort.signal.throwIfAborted();
            const path = join(directory, filename);
            const key = digest(JSON.stringify([...fingerprint, hash]));
            const cached = config.cache && !options.refresh ? await readCache(path, key, source) : undefined;
            entries.push({ source, path, key, cached });
          }
          const missing = entries.filter(({ cached }) => !cached);
          console.log(`Search segmentation ${browser.name} (${version}): ${entries.length - missing.length} cached, ${missing.length} to segment.`);
          if (missing.length) {
            abort.signal.throwIfAborted();
            const endpoint = await (server ??= serveSegmentation(script));
            const segmented = await endpoint.run(browser.name, missing.map(({ source }) => source), visit);
            if (config.cache) await mkdir(directory, { recursive: true });
            for (const [index, entry] of missing.entries()) {
              abort.signal.throwIfAborted();
              const document = segmented[index];
              if (config.cache) await writeCache(entry.path, entry.key, document);
              entry.cached = document;
            }
          }
          return entries.map(({ cached }) => cached!);
        });
      }
    }
    const interrupt = () => abort.abort(new Error("Search indexing was interrupted."));
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    try {
      await Promise.all(Array.from({ length: Math.min(config.concurrency, browsers.length) }, () =>
        processBrowsers().catch((error: unknown) => abort.abort(error))));
      abort.signal.throwIfAborted();
      return results;
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      try {
        if (server) await server.then(({ close }) => close(), () => {});
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }
  } catch (error) {
    throw new Error(`Search indexing failed. ${error instanceof Error ? error.message : String(error)}\n` +
      "In site.config.ts, set search.browsers entries to true for auto-detection, false to disable them, " +
      "or an executable path. WebKitGTK also requires Xvfb. Increase search.timeout for slow browser startup or segmentation.",
    { cause: error });
  }
}
