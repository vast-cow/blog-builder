import { createDocumentSegmenter } from "./segment-documents.ts";
import type { SearchDocument } from "./types.ts";

function sendResult(result: object) {
  return fetch("./result", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(result),
  });
}

try {
  const segment = createDocumentSegmenter();
  while (true) {
    const response = await fetch("./input");
    if (response.status === 204) break;
    if (!response.ok) throw new Error(`Could not load search input (HTTP ${response.status}).`);
    const { batch, documents }: { batch: number; documents: SearchDocument[] } = await response.json();
    const result = await sendResult({ batch, documents: segment(documents) });
    if (!result.ok) break;
  }
} catch (error) {
  await sendResult({ error: error instanceof Error ? error.message : String(error) });
}
