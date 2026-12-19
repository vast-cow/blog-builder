import { createIntlTokenizer } from "./tokenize.ts";
import { searchFields } from "./types.ts";
import type { SearchDocument, SegmentedDocument } from "./types.ts";

async function segmentDocuments() {
  const tokenize = createIntlTokenizer();
  const response = await fetch("./input");
  if (!response.ok) throw new Error(`Could not load search input (HTTP ${response.status}).`);
  const documents: SearchDocument[] = await response.json();
  return documents.map((document) => {
    const segmented = { id: document.id } as SegmentedDocument;
    for (const field of searchFields) {
      const counts = new Map<string, number>();
      for (const token of tokenize(document[field])) counts.set(token, (counts.get(token) ?? 0) + 1);
      segmented[field] = [...counts];
    }
    return segmented;
  });
}

const results = await segmentDocuments().then(
  (documents) => ({ documents }),
  (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
);
await fetch("./result", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(results),
});
