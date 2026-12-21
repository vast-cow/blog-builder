import assert from "node:assert/strict";
import { test } from "node:test";

const { onRequest }: {
  onRequest(context: {
    request: Request;
    env: { ASSETS: { fetch(request: Request): Promise<Response> } };
    next(): Promise<Response>;
  }): Promise<Response>;
} = await import(new URL("../functions/_middleware.js", import.meta.url).href);

const origin = "https://example.com";

test("Pages middleware fetches the pretty URL and returns the static response", async (t) => {
  const cases = [
    ["GET", "/hoge.html", "/hoge", 200],
    ["GET", "/page-2.html", "/page-2", 200],
    ["GET", "/index.html", "/", 200],
    ["GET", "/blog/index.html", "/blog/", 200],
    ["GET", "/blog/archive.index.html", "/blog/archive.index", 200],
    ["GET", "/hoge.html?q=test&tag=a%2Bb&tag=%23", "/hoge?q=test&tag=a%2Bb&tag=%23", 200],
    ["GET", "/blog/Linux%20DNS%20%23%2B%20%E6%97%A5%E6%9C%AC%E8%AA%9E%25%3F.html",
      "/blog/Linux%20DNS%20%23%2B%20%E6%97%A5%E6%9C%AC%E8%AA%9E%25%3F", 200],
    ["HEAD", "/hoge.html?q=test", "/hoge?q=test", 200],
    ["GET", "/missing.html", "/missing", 404],
    ["GET", "/hoge.html", "/hoge", 304],
  ] as const;

  for (const [method, path, target, status] of cases) {
    await t.test(`${method} ${path} → ${status}`, async () => {
      const request = new Request(origin + path, {
        method,
        headers: { Accept: "text/html", "If-None-Match": status === 304 ? '"cached"' : '"older"' },
      });
      const asset = new Response(method === "HEAD" || status === 304 ? null : "HTML", {
        status, headers: { ETag: '"cached"' },
      });
      let calls = 0;
      const response = await onRequest({
        request,
        env: { ASSETS: { async fetch(internal) {
          calls++;
          assert.equal(internal.url, origin + target);
          assert.equal(internal.method, method);
          assert.deepEqual([...internal.headers], [...request.headers]);
          return asset;
        } } },
        next: async () => assert.fail("Expected an internal asset fetch"),
      });
      assert.equal(calls, 1);
      assert.equal(response, asset);
      assert.equal(request.url, origin + path);
    });
  }
});

test("Pages middleware passes other requests to the next handler", async () => {
  const nextResponse = new Response("Next");
  for (const [method, path] of [
    ["GET", "/hoge"],
    ["GET", "/hoge.html/"],
    ["GET", "/assets/site.css?example=hoge.html"],
    ["HEAD", "/search/manifest.json"],
    ["POST", "/hoge.html"],
    ["OPTIONS", "/hoge.html"],
  ]) {
    const response = await onRequest({
      request: new Request(origin + path, { method }),
      env: { ASSETS: { fetch: async () => assert.fail("Unexpected asset fetch") } },
      next: async () => nextResponse,
    });
    assert.equal(response, nextResponse, `${method} ${path}`);
  }
});
