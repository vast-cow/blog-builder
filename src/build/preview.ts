import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { site, siteBase } from "../../site.config.ts";
import { previewCacheControl } from "./cache-policy.ts";

const directory = fileURLToPath(new URL("../../dist/", import.meta.url));
const deploymentFiles = new Set(["_headers", "_routes.json"].map((file) => join(directory, file)));
const preview = new URL(site.previewUrl);
const basePath = siteBase().pathname;
const compress = promisify(gzip);
const mediaTypes: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".xml": "application/xml; charset=utf-8",
};

function fileFor(path: string) {
  if (!path.startsWith(basePath)) return;
  let segments: string[];
  try {
    segments = path.slice(basePath.length).split("/").map(decodeURIComponent);
  } catch {
    return;
  }
  if (segments.some((segment) => segment === "." || segment === ".." || /[\/\\\0]/.test(segment))) return;
  if (segments.length === 1 && !segments[0]) return "index.html";
  return segments.join("/");
}

async function respond(request: IncomingMessage, response: ServerResponse) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  const path = new URL(request.url ?? "/", preview).pathname;
  let file = fileFor(path);
  const source = file && join(directory, file);
  let contents = source && !deploymentFiles.has(source) ? await readFile(source).catch((error: NodeJS.ErrnoException) => {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code ?? "")) return;
    throw error;
  }) : undefined;
  if (!contents) {
    response.statusCode = 404;
    file = "404.html";
    contents = await readFile(join(directory, file));
  }
  const extension = extname(file!);
  const font = extension === ".woff2";
  response.setHeader("Content-Type", mediaTypes[extension] ?? "application/octet-stream");
  response.setHeader("Vary", "Accept-Encoding");
  response.setHeader("Cache-Control", previewCacheControl(file!, response.statusCode));
  if (!font && contents.byteLength > 512 && /(?:^|,\s*)gzip(?:\s*;\s*q=(?!0(?:\.0*)?(?:\s*,|$))[\d.]+)?(?:\s*,|$)/i.test(request.headers["accept-encoding"] ?? "")) {
    contents = await compress(contents);
    response.setHeader("Content-Encoding", "gzip");
  }
  response.setHeader("Content-Length", contents.byteLength);
  response.end(request.method === "HEAD" ? undefined : contents);
}

const server = createServer((request, response) => {
  void respond(request, response).catch((error: unknown) => {
    console.error(error);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
});
server.listen(Number(preview.port) || 4173, () => {
  console.log(`Preview at ${new URL(basePath, preview).href}`);
});
