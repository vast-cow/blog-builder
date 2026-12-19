import { restoreIndex, searchShards } from "../search/engine.ts";
import { createIntlTokenizer } from "../search/tokenize.ts";
import type { Tokenizer } from "../search/tokenize.ts";
import type { SearchKind, SearchShard } from "../search/types.ts";
import type { WorkerRequest, WorkerResponse } from "./worker-protocol.ts";

const indexes = new Map<string, Promise<ReturnType<typeof restoreIndex>>>();
let tokenizer: Promise<Tokenizer> | undefined;

async function initializeTokenizer() {
  try {
    if (typeof globalThis.Intl?.Segmenter === "function") return createIntlTokenizer();
  } catch {
    // An available constructor can still fail to initialize.
  }
  const { createIcuTokenizer } = await import("../search/tokenize-icu.ts");
  return createIcuTokenizer();
}

function load(base: string, kind: SearchKind, shard: SearchShard) {
  const url = new URL(shard.file, base).href;
  let pending = indexes.get(url);
  if (!pending) {
    pending = (async () => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Search index request failed (${response.status})`);
      return restoreIndex(kind, await response.text());
    })().catch((error: unknown) => {
      indexes.delete(url);
      throw error;
    });
    indexes.set(url, pending);
  }
  return pending;
}

self.addEventListener("message", async (event: MessageEvent<WorkerRequest>) => {
  const { id, query, includeCode, base, manifest } = event.data;
  let response: WorkerResponse;
  try {
    const tokenize = await (tokenizer ??= initializeTokenizer());
    const terms = tokenize(query);
    const hits = await searchShards(manifest, (kind, shard) => load(base, kind, shard), terms, includeCode);
    response = { id, hits };
  } catch (error) {
    response = { id, error: error instanceof Error ? error.message : String(error) };
  }
  self.postMessage(response);
});

self.postMessage({ ready: true } satisfies WorkerResponse);
