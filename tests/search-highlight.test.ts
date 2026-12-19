import assert from "node:assert/strict";
import { test } from "node:test";
import { findHighlightRanges, highlightTerms } from "../src/client/search-highlight.ts";

function marked(text: string, ...terms: string[]) {
  return findHighlightRanges(text, highlightTerms(terms)).map(({ start, end }) => text.slice(start, end));
}

test("highlights Japanese, English, symbols, and compatibility forms in the original text", () => {
  assert.deepEqual(marked("Ｌｉｎｕｘ の DNS 構築", "linux", "DNS", "構築"), ["Ｌｉｎｕｘ", "DNS", "構築"]);
  assert.deepEqual(marked("設定：ﾈｯﾄﾜｰｸとﾊﾟｯｹｰｼﾞ", "パッケージ", "ネットワーク"), ["ﾈｯﾄﾜｰｸ", "ﾊﾟｯｹｰｼﾞ"]);
  assert.deepEqual(marked("Ｃ＋＋ & <code> $@", "++", "$@"), ["＋＋", "$@"]);
  assert.deepEqual(marked("🧪 ﬃ ㍻", "i", "平成"), ["ﬃ", "㍻"]);
  assert.deepEqual(marked("x \uFFA1\uFFC2 y", "가"), ["\uFFA1\uFFC2"]);
});

test("maps combining characters and lowercase expansions without shifting later matches", () => {
  assert.deepEqual(marked("Cafe\u0301 と カ\u3099", "CAFÉ", "ガ"), ["Cafe\u0301", "カ\u3099"]);
  assert.deepEqual(marked("x\u0301 İstanbul ΟΣ ΟΣΑ", "x", "stan", "ΟΣ", "σα"), ["x\u0301", "stan", "ΟΣ", "ΣΑ"]);
  assert.deepEqual(marked("plain description", "code-only"), []);
});

test("deduplicates normalized terms and merges overlapping ranges", () => {
  assert.deepEqual(highlightTerms(["Ｎｏｄｅ．ｊｓ", "Node.js", "Node", "node", "JS", ""]), ["node.js", "node", "js"]);
  assert.deepEqual(marked("Node.js example.com systemd-resolved C++", "node.js", "node", "js",
    "example.com", "example", "com", "systemd-resolved", "systemd", "resolved", "c++", "c"),
  ["Node.js", "example.com", "systemd-resolved", "C++"]);
  assert.deepEqual(marked("banana ++", "ana", "++", "+"), ["anana", "++"]);
});
