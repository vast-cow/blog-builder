import type { SearchHit } from "../search/engine.ts";
import type { DisplayDocument, SearchManifest } from "../search/types.ts";
import type { Label } from "./labels.ts";
import { findTitleMatches, orderSearchResults, searchOrderLabels } from "./search-results.ts";
import type { SearchOrder } from "./search-results.ts";
import type { WorkerRequest, WorkerResponse } from "./worker-protocol.ts";

const orderKey = "blog-search-order";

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
  const language = dialog.querySelector<HTMLSelectElement>("#search-language")!;
  const order = dialog.querySelector<HTMLSelectElement>("#search-order")!;
  const list = dialog.querySelector<HTMLOListElement>("#search-results")!;
  const status = dialog.querySelector<HTMLElement>("#search-status")!;
  const retry = dialog.querySelector<HTMLButtonElement>("#search-retry")!;
  const manifestUrl = new URL(dialog.dataset.manifest!, location.href);
  const base = new URL(".", manifestUrl).href;

  let documents: DisplayDocument[] = [];
  let manifest: SearchManifest | undefined;
  let loading: Promise<void> | undefined;
  let worker: Worker | undefined;
  let workerReady = false;
  let pendingRequest: WorkerRequest | undefined;
  let requestId = 0;
  let timer: ReturnType<typeof setTimeout>;
  let composing = false;
  let statusLabel: Label | undefined;
  let failed = false;
  let selectedOrder = readOrder();
  let results: { visible: DisplayDocument[]; titles: DisplayDocument[]; hits: SearchHit[] } | undefined;
  order.value = selectedOrder;

  function setStatus(label?: Label) {
    statusLabel = label;
    status.textContent = label ? translate(label) : "";
    retry.hidden = label !== "searchError";
  }

  function display(results: DisplayDocument[]) {
    list.replaceChildren(...results.map((post) => {
      const item = document.createElement("li");
      item.lang = post.language;
      const link = document.createElement("a");
      link.href = post.url;
      link.textContent = post.title;
      const description = document.createElement("p");
      description.textContent = post.description;
      item.append(link, description);
      return item;
    }));
  }

  function displayOrderedResults() {
    if (!results) return;
    const ordered = orderSearchResults(results.visible, results.titles, results.hits, selectedOrder);
    display(ordered);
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

  function resetWorker() {
    worker?.terminate();
    worker = undefined;
    workerReady = false;
    pendingRequest = undefined;
  }

  function searchWorker() {
    if (worker) return worker;
    const activeWorker = new Worker(new URL("./search-worker.js", import.meta.url), { type: "module" });
    worker = activeWorker;
    activeWorker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
      if (activeWorker !== worker) return;
      const response = event.data;
      if ("ready" in response) {
        workerReady = true;
        if (pendingRequest?.id === requestId && !composing && dialog.open) activeWorker.postMessage(pendingRequest);
        return;
      }
      if (response.id !== requestId || composing || !dialog.open || !results) return;
      pendingRequest = undefined;
      if ("error" in response) {
        setStatus("searchError");
        return;
      }
      results.hits = response.hits;
      setStatus(displayOrderedResults() ? undefined : "noResults");
    });
    activeWorker.addEventListener("error", (event) => {
      event.preventDefault();
      if (activeWorker !== worker) return;
      const current = pendingRequest?.id === requestId;
      resetWorker();
      if (current && dialog.open && !composing) setStatus("searchError");
    });
    return activeWorker;
  }

  function visibleDocuments() {
    return language.value === "all" ? documents : documents.filter((post) => post.language === language.value);
  }

  function handleInput() {
    clearTimeout(timer);
    const id = ++requestId;
    if (!dialog.open || composing || !manifest) return;
    const raw = query.value.trim();
    const visible = visibleDocuments();
    if (!raw) {
      results = undefined;
      display(visible.slice(0, 20));
      setStatus();
      return;
    }
    const titles = findTitleMatches(visible, raw);
    results = { visible, titles, hits: [] };
    display(titles);
    setStatus(titles.length ? "titleMatches" : "searching");
    timer = setTimeout(() => {
      try {
        const activeWorker = searchWorker();
        pendingRequest = { id, query: raw, includeCode: code.checked, base, manifest: manifest! };
        if (workerReady) activeWorker.postMessage(pendingRequest);
      } catch {
        setStatus("searchError");
      }
    }, 200);
  }

  async function refresh() {
    failed = false;
    if (!manifest) setStatus("loading");
    try {
      await load();
      handleInput();
    } catch {
      failed = true;
      if (dialog.open) setStatus("searchError");
    }
  }

  query.addEventListener("compositionstart", () => {
    composing = true;
    clearTimeout(timer);
    requestId++;
  });
  query.addEventListener("compositionend", () => {
    composing = false;
    handleInput();
  });
  query.addEventListener("input", handleInput);
  code.addEventListener("change", handleInput);
  language.addEventListener("change", handleInput);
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
    resetWorker();
    void refresh();
  });
  dialog.addEventListener("close", () => {
    clearTimeout(timer);
    requestId++;
    composing = false;
  });
  document.addEventListener("interface-language", () => setStatus(statusLabel));

  return () => {
    if (!dialog.open) dialog.showModal();
    query.focus();
    if (failed) setStatus("searchError");
    else void refresh();
  };
}
