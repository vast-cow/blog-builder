import MiniSearch from "minisearch";
import type { Options } from "minisearch";
import type { SearchKind, SearchManifest, SearchShard } from "./types.ts";

export const textFields = ["title", "headings", "description", "body"] as const;
export const codeFields = ["code"] as const;
type SearchField = typeof textFields[number] | typeof codeFields[number];

const weights: Record<SearchField, number> = { title: 10, headings: 5, description: 3, body: 1, code: 0.5 };
export const fieldsFor = (kind: SearchKind) => kind === "text" ? textFields : codeFields;
export interface IndexedDocument extends Partial<Record<SearchField, string>> { id: string }

export function miniSearchOptions(kind: SearchKind): Options<IndexedDocument> {
  return {
    fields: [...fieldsFor(kind)],
    tokenize: (tokens) => tokens ? tokens.split(" ") : [],
    processTerm: (term) => term,
  };
}

export function createIndex(kind: SearchKind, documents: Iterable<IndexedDocument>) {
  const index = new MiniSearch(miniSearchOptions(kind));
  for (const document of documents) index.add(document);
  return index;
}

export function restoreIndex(kind: SearchKind, json: string) {
  return MiniSearch.loadJSON(json, miniSearchOptions(kind));
}

function prefixEnd(term: string): string | null {
  for (let index = term.length - 1; index >= 0; index--) {
    const unit = term.charCodeAt(index);
    if (unit < 0xffff) return term.slice(0, index) + String.fromCharCode(unit + 1);
  }
  return null;
}

export function matchingShards(shards: SearchShard[], term: string, prefix: boolean): SearchShard[] {
  const end = prefix ? prefixEnd(term) : null;
  return shards.filter((shard) => (shard.end === null || shard.end > term) &&
    (prefix ? end === null || shard.start < end : shard.start <= term));
}

export interface SearchHit { id: string; score: number }
type LoadIndex = (kind: SearchKind, shard: SearchShard) => Promise<MiniSearch<IndexedDocument>>;

export async function searchIndexes(
  terms: string[],
  includeCode: boolean,
  indexesFor: (term: string, prefix: boolean, includeCode: boolean) => Promise<MiniSearch<IndexedDocument>[]>,
): Promise<SearchHit[]> {
  if (!terms.length) return [];
  const postings = await Promise.all(terms.map(async (term, index) => {
    const prefix = index === terms.length - 1;
    const hits = new Map<string, number>();
    for (const shard of await indexesFor(term, prefix, includeCode)) {
      for (const result of shard.search(term, { prefix })) {
        let score = hits.get(result.id as string) ?? 0;
        for (const [matched, fields] of Object.entries(result.match)) {
          for (const field of fields) {
            const weight = weights[field as SearchField] * (matched === term ? 2 : 1);
            score = Math.max(score, weight);
          }
        }
        hits.set(result.id as string, score);
      }
    }
    return hits;
  }));
  postings.sort((a, b) => a.size - b.size);
  const matches: SearchHit[] = [];
  for (const [id, firstScore] of postings[0]) {
    let score = firstScore;
    for (const posting of postings.slice(1)) {
      const weight = posting.get(id);
      if (weight === undefined) {
        score = 0;
        break;
      }
      score += weight;
    }
    if (score) matches.push({ id, score });
  }
  return matches;
}

export function searchShards(manifest: SearchManifest, load: LoadIndex, terms: string[], includeCode: boolean) {
  return searchIndexes(terms, includeCode, (term, prefix, withCode) => {
    const text = matchingShards(manifest.text, term, prefix).map((shard) => load("text", shard));
    const code = withCode ? matchingShards(manifest.code, term, prefix).map((shard) => load("code", shard)) : [];
    return Promise.all([...text, ...code]);
  });
}
