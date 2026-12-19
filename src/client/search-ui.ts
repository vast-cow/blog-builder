import type { DisplayDocument, SearchManifest } from "../search/types.ts";
import type { Label } from "./labels.ts";
import type { WorkerRequest, WorkerResponse } from "./worker-protocol.ts";

export function setupSearch(dialog: HTMLDialogElement, translate: (label: Label) => string) {
  const query = dialog.querySelector<HTMLInputElement>("#search-query")!;
  const code = dialog.querySelector<HTMLInputElement>("#search-code")!;
  const language = dialog.querySelector<HTMLSelectElement>("#search-language")!;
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
  let queuedRequest: WorkerRequest | undefined;
  let requestId = 0;
  let timer: ReturnType<typeof setTimeout>;
  let composing = false;
  let statusLabel: Label | undefined;
  let failed = false;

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

  function searchWorker() {
    if (worker) return worker;
    worker = new Worker(new URL("./search-worker.js", import.meta.url), { type: "module" });
    worker.addEventListener("message", (event: MessageEvent<WorkerResponse>) => {
      const response = event.data;
      if ("ready" in response) {
        workerReady = true;
        if (queuedRequest?.id === requestId && !composing && dialog.open) worker?.postMessage(queuedRequest);
        queuedRequest = undefined;
        return;
      }
      if (response.id !== requestId || composing || !dialog.open) return;
      if ("error" in response) {
        setStatus("searchError");
        return;
      }
      const scores = new Map(response.hits.map(({ id, score }) => [id, score]));
      const results = visibleDocuments().filter(({ id }) => scores.has(id))
        .sort((a, b) => scores.get(b.id)! - scores.get(a.id)!);
      display(results);
      setStatus(results.length ? undefined : "noResults");
    });
    worker.addEventListener("error", (event) => {
      event.preventDefault();
      worker?.terminate();
      worker = undefined;
      workerReady = false;
      queuedRequest = undefined;
      if (dialog.open && query.value.trim() && !composing) setStatus("searchError");
    });
    return worker;
  }

  function visibleDocuments() {
    return language.value === "all" ? documents : documents.filter((post) => post.language === language.value);
  }

  function handleInput() {
    clearTimeout(timer);
    const id = ++requestId;
    if (!dialog.open || composing || !manifest) return;
    const raw = query.value.trim();
    if (!raw) {
      display(visibleDocuments().slice(0, 20));
      setStatus();
      return;
    }
    const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
    const titleTerms = normalize(raw).split(/\s+/);
    const titles = visibleDocuments().filter((post) => {
      const title = normalize(post.title);
      return titleTerms.every((term) => title.includes(term));
    });
    display(titles);
    setStatus(titles.length ? "titleMatches" : "searching");
    timer = setTimeout(() => {
      try {
        const request: WorkerRequest = { id, query: raw, includeCode: code.checked, base, manifest: manifest! };
        const activeWorker = searchWorker();
        if (workerReady) activeWorker.postMessage(request);
        else queuedRequest = request;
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
  retry.addEventListener("click", refresh);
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
