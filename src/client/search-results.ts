import type { SearchHit } from "../search/engine.ts";
import type { DisplayDocument } from "../search/types.ts";
import type { Label } from "./labels.ts";

export const searchOrderLabels = {
  "full-text-first": "fullTextFirst",
  "title-first": "titleFirst",
  relevance: "relevance",
} as const satisfies Record<string, Label>;

export type SearchOrder = keyof typeof searchOrderLabels;

const titleMatchBonus = 10;
const normalizeTitle = (value: string) => value.normalize("NFKC").toLowerCase();

export function findTitleMatches(documents: readonly DisplayDocument[], query: string) {
  const normalized = normalizeTitle(query).trim();
  if (!normalized) return [];
  const terms = normalized.split(/\s+/);
  return documents.filter(({ title }) => {
    const normalizedTitle = normalizeTitle(title);
    return terms.every((term) => normalizedTitle.includes(term));
  });
}

export function orderSearchResults(
  documents: readonly DisplayDocument[],
  titles: readonly DisplayDocument[],
  hits: readonly SearchHit[],
  order: SearchOrder,
) {
  const titleIds = new Set(titles.map(({ id }) => id));
  const scores = new Map(hits.map(({ id, score }) => [id, score]));
  const titleBonus = order === "relevance" ? titleMatchBonus : 0;
  const results = [];
  for (const post of documents) {
    const titleMatch = titleIds.has(post.id);
    const score = scores.get(post.id);
    if (titleMatch || score !== undefined) {
      results.push({ post, titleMatch, score: (score ?? 0) + (titleMatch ? titleBonus : 0) });
    }
  }
  results.sort((a, b) => {
    if (order === "title-first" && (a.titleMatch || b.titleMatch)) {
      return Number(b.titleMatch) - Number(a.titleMatch);
    }
    return b.score - a.score;
  });
  return results.map(({ post }) => post);
}
