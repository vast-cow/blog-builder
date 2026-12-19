import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createIndex, fieldsFor } from "./engine.ts";
import type { IndexedDocument } from "./engine.ts";
import { createIntlTokenizer } from "./tokenize.ts";
import { createIcuTokenizer } from "./tokenize-icu.ts";
import type { DisplayDocument, SearchDocument, SearchKind, SearchManifest, SearchShard } from "./types.ts";

const targetSize = 64 * 1024;
const tokenizeIntl = createIntlTokenizer();
const tokenizeIcu = createIcuTokenizer();
type Field = ReturnType<typeof fieldsFor>[number];
type Posting = { id: string; field: Field; count: number };

function countTokens(tokens: string[]) {
  const counts = new Map<string, number>();
  for (const term of tokens) counts.set(term, (counts.get(term) ?? 0) + 1);
  return counts;
}

function mergedTokenCounts(text: string) {
  const counts = countTokens(tokenizeIntl(text, true));
  for (const [term, count] of countTokens(tokenizeIcu(text, true))) {
    counts.set(term, Math.max(counts.get(term) ?? 0, count));
  }
  return counts;
}

const repeatToken = (term: string, count: number) => (term + " ").repeat(count).trimEnd();

function vocabularyFor(documents: readonly SearchDocument[], kind: SearchKind): Map<string, Posting[]> {
  const vocabulary = new Map<string, Posting[]>();
  for (const document of documents) {
    for (const field of fieldsFor(kind)) {
      for (const [term, count] of mergedTokenCounts(document[field])) {
        const posting = { id: document.id, field, count };
        const entries = vocabulary.get(term);
        if (entries) entries.push(posting);
        else vocabulary.set(term, [posting]);
      }
    }
  }
  return vocabulary;
}

function serializeSlice(kind: SearchKind, range: string[], vocabulary: Map<string, Posting[]>): string {
  const documents = new Map<string, IndexedDocument>();
  for (const term of range) {
    for (const { id, field, count } of vocabulary.get(term)!) {
      let document = documents.get(id);
      if (!document) {
        document = { id };
        documents.set(id, document);
      }
      const tokens = repeatToken(term, count);
      document[field] = document[field] ? `${document[field]} ${tokens}` : tokens;
    }
  }
  return JSON.stringify(createIndex(kind, documents.values()));
}

export function createUnsplitIndex(documents: readonly SearchDocument[], kind: SearchKind) {
  return createIndex(kind, documents.map((document) => {
    const indexed: IndexedDocument = { id: document.id };
    for (const field of fieldsFor(kind)) {
      indexed[field] = [...mergedTokenCounts(document[field])]
        .map(([term, count]) => repeatToken(term, count)).join(" ");
    }
    return indexed;
  }));
}

export function splitIndex(documents: readonly SearchDocument[], kind: SearchKind, target = targetSize) {
  if (!Number.isFinite(target) || target <= 0) throw new Error("Expected a positive shard size target");
  const vocabulary = vocabularyFor(documents, kind);
  const terms = [...vocabulary.keys()].sort();

  function measure(start: number, end: number) {
    const json = serializeSlice(kind, terms.slice(start, end), vocabulary);
    return { end, json, size: gzipSync(json).length };
  }

  const chunks: { shard: SearchShard; json: string }[] = [];
  let suggestedCount = 1024;
  for (let start = 0; start < terms.length;) {
    let best = measure(start, Math.min(start + suggestedCount, terms.length));
    let upper = terms.length;
    if (best.size <= target) {
      while (best.end < upper && best.size < target * 0.98) {
        const candidate = measure(start, Math.min(start + (best.end - start) * 2, upper));
        if (candidate.size > target) {
          upper = candidate.end - 1;
          break;
        }
        best = candidate;
      }
    } else if (best.end > start + 1) {
      upper = best.end - 1;
      best = measure(start, start + 1);
    }
    while (best.end < upper && best.size < target * 0.98) {
      const candidate = measure(start, Math.ceil((best.end + upper) / 2));
      if (candidate.size <= target) best = candidate;
      else upper = candidate.end - 1;
    }
    const { end, json, size } = best;
    chunks.push({
      shard: { start: terms[start], end: terms[end] ?? null, file: hashedName(kind, json), size },
      json,
    });
    suggestedCount = end - start;
    start = end;
  }
  return chunks;
}

function hashedName(stem: string, json: string): string {
  return `${stem}-${createHash("sha256").update(json).digest("hex").slice(0, 16)}.json`;
}

export async function writeSearchData(directory: string, documents: SearchDocument[], display: DisplayDocument[]) {
  await mkdir(directory, { recursive: true });
  const json = JSON.stringify(display);
  const manifest: SearchManifest = { version: 1, documents: hashedName("documents", json), text: [], code: [] };
  await writeFile(join(directory, manifest.documents), json);
  for (const kind of ["text", "code"] as const) {
    for (const { shard, json: data } of splitIndex(documents, kind)) {
      manifest[kind].push(shard);
      await writeFile(join(directory, shard.file), data);
    }
  }
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
  return manifest;
}
