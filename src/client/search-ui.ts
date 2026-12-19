import type { SearchHit } from "../search/engine.ts";
import type { DisplayDocument, SearchManifest } from "../search/types.ts";
import type { Label } from "./labels.ts";
import { appendHighlightedText, highlightTerms } from "./search-highlight.ts";
import { findTitleMatches, orderSearchResults, searchOrderLabels } from "./search-results.ts";
import type { SearchOrder } from "./search-results.ts";
import type { WorkerRequest, WorkerResponse } from "./worker-protocol.ts";

const orderKey = "blog-search-order";
const workerTimeout = 15_000;
type FullTextState = "normal" | "unsupported" | "failed";
type SearchState = "loading" | "error" | "recent" | "searching" | "complete" | "title-only";

function readOrder(): SearchOrder {
  try {
    const stored = localStorage.getItem(orderKey);
    if (stored !== null && Object.hasOwn(searchOrderLabels, stored)) return stored as SearchOrder;
  } catch {
    // Browser storage can be disabled.
  }
  return "full-text-first";
}

export function setupSearch(dialog: HTMLDialogElement, translate: (label: Label) => string) {
  const query = dialog.querySelector<HTMLInputElement>("#search-query")!;
  const code = dialog.querySelector<HTMLInputElement>("#search-code")!;
  const order = dialog.querySelector<HTMLSelectElement>("#search-order")!;
  const list = dialog.querySelector<HTMLOListElement>("#search-results")!;
  const status = dialog.querySelector<HTMLElement>("#search-status")!;
  const limited = dialog.querySelector<HTMLElement>("#search-limited")!;
  const unavailable = dialog.querySelector<HTMLElement>("#search-unavailable")!;
  const retry = dialog.querySelector<HTMLButtonElement>("#search-retry")!;
  const manifestUrl = new URL(dialog.dataset.manifest!, location.href);
  const base = new URL(".", manifestUrl).href;

  let documents: DisplayDocument[] = [];
  let manifest: SearchManifest | undefined;
  let loading: Promise<void> | undefined;
  let worker: Worker | undefined;
  let workerReady = false;
  let fullTextState: FullTextState =
    typeof globalThis.Intl?.Segmenter === "function" && typeof Worker === "function" ? "normal" : "unsupported";
  let pendingRequest: WorkerRequest | undefined;
  let runningRequest: WorkerRequest | undefined;
  let requestId = 0;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let composing = false;
  let searchStatus: { state: SearchState; count: number } = { state: "loading", count: 0 };
  let loadFailed = false;
  let selectedOrder = readOrder();
  let results: { titles: DisplayDocument[]; hits: SearchHit[]; inputTerms: string[]; terms?: string[] } | undefined;
  order.value = selectedOrder;
  setFullTextState(fullTextState);

  function updateRetry() {
    retry.hidden = !loadFailed && fullTextState !== "failed";
  }

  function setFullTextState(state: FullTextState) {
    fullTextState = state;
    code.disabled = state !== "normal";
    if (code.disabled) code.checked = false;
    limited.hidden = state !== "unsupported";
    unavailable.hidden = state !== "failed";
    updateRetry();
  }

  function renderStatus() {
    const { state, count } = searchStatus;
    const titles = () => translate(count === 1 ? "titleMatchOne" : "titleMatches").replace("{count}", String(count));
    let message: string;
    switch (state) {
      case "loading": message = translate("loading"); break;
      case "error": message = translate("searchError"); break;
      case "recent": message = translate("latestArticles"); break;
      case "searching": message = count ? translate("titleSearching").replace("{titles}", titles()) : translate("searching"); break;
      case "complete": message = count
        ? translate(count === 1 ? "resultCountOne" : "resultCount").replace("{count}", String(count))
        : translate("noResults"); break;
      case "title-only": message = count ? titles() : translate("noResults"); break;
    }
    status.dataset.state = state;
    if (status.textContent !== message) status.textContent = message;
  }

  function setStatus(state: SearchState, count = 0) {
    searchStatus = { state, count };
    renderStatus();
    updateRetry();
  }

  function display(results: DisplayDocument[], terms: readonly string[] = []) {
    list.replaceChildren(...results.map((post) => {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = post.url;
      appendHighlightedText(link, post.title, terms);
      const description = document.createElement("p");
      appendHighlightedText(description, post.description, terms);
      item.append(link, description);
      return item;
    }));
  }

  function displayOrderedResults() {
    if (!results) return;
    const ordered = orderSearchResults(documents, results.titles, results.hits, selectedOrder);
    display(ordered, results.terms ?? results.inputTerms);
    return ordered.length;
  }

  function load() {
    if (manifest) return Promise.resolve();
    return loading ??= (async () => {
      const response = await fetch(manifestUrl);
      if (!response.ok) throw new Error("Could not load search manifest");
      const data: SearchManifest = await response.json();
      if (data.version !== 1) throw new Error("Unsupported search manifest");
      const metadata = await fetch(new URL(data.documents, base));
      if (!metadata.ok) throw new Error("Could not load search documents");
      documents = await metadata.json();
      manifest = data;
    })().finally(() => { loading = undefined; });
  }

  function cancelInput() {
    clearTimeout(debounce);
    pendingRequest = undefined;
    return ++requestId;
  }

  function degradeFullText(state: "unsupported" | "failed") {
    worker?.terminate();
    worker = undefined;
    workerReady = false;
    runningRequest = undefined;
    clearTimeout(watchdog);
    setFullTextState(state);
    if (results) {
      results.hits = [];
      results.terms = undefined;
      if (composing) setStatus("title-only", displayOrderedResults());
    }
    handleInput();
  }

  function armWatchdog() {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => degradeFullText("failed"), workerTimeout);
  }

  function sendPending() {
    if (!worker || !workerReady || runningRequest || !pendingRequest) return;
    runningRequest = pendingRequest;
    pendingRequest = undefined;
    try {
      worker.postMessage(runningRequest);
      armWatchdog();
    } catch {
      degradeFullText("failed");
    }
  }

  function startWorker() {
    if (worker) return;
    try {
      const activeWorker = new Worker(new URL("./search-worker.js", import.meta.url), { type: "module" });
      worker = activeWorker;
      activeWorker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
        if (activeWorker !== worker) return;
        const response = event.data;
        if ("ready" in response) {
          if (!response.fullText) {
            degradeFullText("unsupported");
          } else if (!workerReady) {
            clearTimeout(watchdog);
            workerReady = true;
            sendPending();
          }
          return;
        }
        if (response.id !== runningRequest?.id) return;
        clearTimeout(watchdog);
        runningRequest = undefined;
        if (response.id === requestId && !composing && dialog.open && results) {
          if ("error" in response) {
            degradeFullText("failed");
            return;
          }
          results.hits = response.hits;
          results.terms = highlightTerms([...results.inputTerms, ...response.terms]);
          setStatus("complete", displayOrderedResults());
        }
        sendPending();
      });
      activeWorker.addEventListener("error", (event) => {
        event.preventDefault();
        if (activeWorker === worker) degradeFullText("failed");
      });
      activeWorker.addEventListener("messageerror", () => {
        if (activeWorker === worker) degradeFullText("failed");
      });
      armWatchdog();
    } catch {
      degradeFullText("failed");
    }
  }

  function handleInput() {
    const id = cancelInput();
    if (!dialog.open || composing || !manifest) return;
    const raw = query.value.trim();
    if (!raw) {
      results = undefined;
      display(documents.slice(0, 20));
      setStatus("recent");
      return;
    }
    const titles = findTitleMatches(documents, raw);
    const inputTerms = highlightTerms(raw.split(/\s+/));
    results = { titles, hits: [], inputTerms };
    display(titles, inputTerms);
    if (fullTextState !== "normal") {
      setStatus("title-only", titles.length);
      return;
    }
    setStatus("searching", titles.length);
    const data = manifest;
    debounce = setTimeout(() => {
      pendingRequest = { id, query: raw, includeCode: code.checked, base, manifest: data };
      startWorker();
      sendPending();
    }, 200);
  }

  async function refresh() {
    loadFailed = false;
    if (!manifest) setStatus("loading");
    try {
      await load();
      handleInput();
    } catch {
      loadFailed = true;
      if (dialog.open) setStatus("error");
    }
  }

  query.addEventListener("compositionstart", () => {
    composing = true;
    cancelInput();
  });
  query.addEventListener("compositionend", () => {
    composing = false;
    handleInput();
  });
  query.addEventListener("input", handleInput);
  code.addEventListener("change", handleInput);
  order.addEventListener("change", () => {
    selectedOrder = order.value as SearchOrder;
    try {
      localStorage.setItem(orderKey, selectedOrder);
    } catch {
      // The current page can still use the chosen order.
    }
    displayOrderedResults();
  });
  retry.addEventListener("click", () => {
    if (loadFailed) {
      void refresh();
    } else if (fullTextState === "failed") {
      setFullTextState("normal");
      startWorker();
      if (worker) handleInput();
    }
  });
  dialog.addEventListener("close", () => {
    cancelInput();
    composing = false;
  });
  document.addEventListener("interface-language", renderStatus);

  return () => {
    if (!dialog.open) dialog.showModal();
    query.focus();
    if (loadFailed) setStatus("error");
    else void refresh();
  };
}
