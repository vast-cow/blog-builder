import assert from "node:assert/strict";
import { test } from "node:test";
import { findTitleMatches, orderSearchResults } from "../src/client/search-results.ts";
import type { DisplayDocument } from "../src/search/types.ts";

function article(id: string, title = id): DisplayDocument {
  return { id, title, description: "", language: "en", published: "", url: "" };
}

test("title matching requires every normalized substring and retains punctuation", () => {
  const documents = [
    article("1", "FFmpeg and ＧＰＴ"),
    article("2", "C++"),
    article("3", "Handling \"$@\""),
    article("4", "ＧＰＴ with FFMPEG"),
  ];
  const ids = (query: string) => findTitleMatches(documents, query).map(({ id }) => id);
  assert.deepEqual(ids("ＭＰＥＧ　 gpt"), ["1", "4"]);
  assert.deepEqual(ids("++"), ["2"]);
  assert.deepEqual(ids("$@"), ["3"]);
  assert.deepEqual(ids("gpt ++"), []);
});

test("the three search orders merge results without duplicates and preserve article order on ties", () => {
  const documents = ["title-only", "top", "both", "tie", "strong-title", "another-title", "hidden"].map((id) => article(id));
  const titles = [documents[0], documents[2], documents[4], documents[5]];
  const hits = [
    { id: "tie", score: 15 },
    { id: "both", score: 15 },
    { id: "strong-title", score: 20 },
    { id: "top", score: 25 },
    { id: "excluded-by-filter", score: 50 },
  ];
  assert.deepEqual(orderSearchResults(documents, titles, hits, "full-text-first").map(({ id }) => id),
    ["top", "strong-title", "both", "tie", "title-only", "another-title"]);
  assert.deepEqual(orderSearchResults(documents, titles, hits, "title-first").map(({ id }) => id),
    ["title-only", "both", "strong-title", "another-title", "top", "tie"]);
  assert.deepEqual(orderSearchResults(documents, titles, hits, "relevance").map(({ id }) => id),
    ["strong-title", "top", "both", "tie", "title-only", "another-title"]);
  assert.deepEqual(orderSearchResults(documents, titles, [], "full-text-first"), titles);
});
