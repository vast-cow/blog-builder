import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { findBrowsers, withBrowser } from "../src/search/browsers.ts";
import type { SearchConfig } from "../src/search/browsers.ts";
import type { SearchOrder } from "../src/client/search-results.ts";
import type { TokenCount } from "../src/search/types.ts";

interface SearchObservation {
  query: string;
  terms: string[];
  includeCode: boolean;
  order: SearchOrder;
  urls: string[];
}

interface BrowserObservation {
  sample: TokenCount[];
  searches: SearchObservation[];
  fallback: { query: string; urls: string[] };
}

async function observeSearch(mixed: string): Promise<BrowserObservation> {
  async function waitFor(condition: () => boolean, label: string) {
    const deadline = Date.now() + 8000;
    while (!condition()) {
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async function open(frame: HTMLIFrameElement) {
    const doc = frame.contentDocument!;
    const get = <T extends HTMLElement>(selector: string) => doc.querySelector<T>(selector)!;
    const query = get<HTMLInputElement>("#search-query");
    const code = get<HTMLInputElement>("#search-code");
    const order = get<HTMLSelectElement>("#search-order");
    const status = get("#search-status");
    const links = () => [...doc.querySelectorAll("#search-results a")].map((link) => link.getAttribute("href")!);
    get("#search-open").click();
    await waitFor(() => links().length > 0, "recent articles");
    function input(value: string, includeCode: boolean, selected: SearchOrder) {
      code.checked = includeCode;
      order.value = selected;
      order.dispatchEvent(new Event("change"));
      query.value = value;
      query.dispatchEvent(new Event("input"));
    }
    return { input, links, status, code, notice: get("#search-limited") };
  }

  const segmenter = new Intl.Segmenter("ja", { granularity: "word" });
  const termsFor = (text: string) => [...segmenter.segment(
    text.normalize("NFKC").replace(/\p{Script=Latin}+/gu, (latin) => latin.toLowerCase()),
  )].map(({ segment }) => segment).filter((token) => /[\p{L}\p{N}]/u.test(token));
  const counts = new Map<string, number>();
  for (const token of termsFor(mixed)) counts.set(token, (counts.get(token) ?? 0) + 1);
  const live = await open(document.querySelector<HTMLIFrameElement>("#live")!);
  const searches: SearchObservation[] = [];
  for (const [index, query] of ["Linux", "DNS 構築", "systemd 構", "C++", "WSL --import", ".gitignore",
    "/etc/hosts", "systemd-resolved", "bash apt", "Python スクリプト", "構", "Ｌｉｎｕｘ"].entries()) {
    for (const includeCode of [false, true]) {
      const order = (["full-text-first", "title-first", "relevance"] as const)[index % 3];
      live.input(query, includeCode, order);
      await waitFor(() => ["", "No results."].includes(live.status.textContent ?? ""), query);
      searches.push({ query, terms: termsFor(query), includeCode, order, urls: live.links() });
    }
  }

  const limited = await open(document.querySelector<HTMLIFrameElement>("#limited")!);
  const query = "Linux";
  limited.input(query, false, "title-first");
  if (!limited.code.disabled || limited.notice.hidden ||
      !limited.notice.querySelector("[lang=ja]")?.textContent ||
      !limited.notice.querySelector("[lang=en]")?.textContent) {
    throw new Error("Title-only search did not disable code or show the bilingual notice.");
  }
  await new Promise((resolve) => setTimeout(resolve, 350));
  return { sample: [...counts], searches, fallback: { query, urls: limited.links() } };
}

const mediaTypes: Record<string, string> = {
  ".css": "text/css", ".html": "text/html", ".js": "text/javascript", ".json": "application/json",
};

export async function checkBrowserSearch(config: SearchConfig, base: URL, output: string, work: string, mixed: string) {
  const html = (await readFile(join(output, "index.html"), "utf8"))
    .replaceAll(`"${base.pathname}assets/`, '"./assets/')
    .replace(`"${base.pathname}search/manifest.json"`, '"./search/manifest.json"');
  const browsers = await findBrowsers(config);
  return Promise.all(browsers.map(async (browser) => {
    let loadedFullText = false;
    let processResult: (observation: BrowserObservation) => void;
    let processError: (error: Error) => void;
    const result = new Promise<BrowserObservation>((resolve, reject) => {
      processResult = resolve;
      processError = reject;
    });
    const server = createServer(async (request, response) => {
      function reply(contents: string, type: string) {
        response.writeHead(200, { "Content-Type": `${type}; charset=utf-8` }).end(contents);
      }
      try {
        if (request.url === "/") {
          return reply('<!doctype html><iframe id="live" src="./live/"></iframe>' +
            '<iframe id="limited" src="./limited/"></iframe><script type="module" src="./test.js"></script>', "text/html");
        }
        if (request.url === "/test.js") {
          return reply(`addEventListener("load", async () => {
            try {
              const observation = await (${observeSearch})(${JSON.stringify(mixed)});
              await fetch("/result", { method: "POST", body: JSON.stringify({ observation }) });
            } catch (error) {
              await fetch("/result", { method: "POST", body: JSON.stringify({ error: String(error) }) });
            }
          });`, "text/javascript");
        }
        if (request.url === "/result" && request.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk);
          const { observation, error } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          response.writeHead(204).end();
          if (error) processError(new Error(error));
          else processResult(observation);
          return;
        }
        if (request.url === "/live/" || request.url === "/limited/") {
          const setup = 'localStorage.clear(); localStorage.setItem("blog-interface-language", "en");' +
            (request.url === "/limited/" ? "Intl.Segmenter = undefined;" : "");
          return reply(html.replace("</head>", `<script>${setup}</script></head>`), "text/html");
        }
        const asset = /^\/(live|limited)\/((?:assets|search)\/[\w.-]+)$/.exec(request.url ?? "");
        if (asset) {
          const [, mode, path] = asset;
          if (mode === "limited" && /^assets\/search-worker|^search\/(text|code)-/.test(path)) loadedFullText = true;
          return reply(await readFile(join(output, path), "utf8"), mediaTypes[extname(path)]);
        }
        response.writeHead(404).end();
      } catch {
        response.writeHead(500).end();
      }
    });
    try {
      await once(server.listen(0, "127.0.0.1"), "listening");
      const { port } = server.address() as { port: number };
      const observation = await withBrowser(browser, join(work, `ui-${browser.name}`), config.timeout,
        new AbortController().signal, ({ visit }) => visit(`http://127.0.0.1:${port}/`, result));
      return { ...observation, name: browser.name, fallback: { ...observation.fallback, loadedFullText } };
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  }));
}
