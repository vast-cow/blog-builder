import { WordSegmenter } from "icu";
import { createTokenizer } from "./tokenize.ts";
import type { Tokenizer } from "./tokenize.ts";

export function createIcuTokenizer(): Tokenizer {
  const segmenter = WordSegmenter.createAuto();
  return createTokenizer(function* (text) {
    const iterator = segmenter.segment(text);
    let start = iterator.next();
    for (let end = iterator.next(); end !== -1; end = iterator.next()) {
      yield text.slice(start, end);
      start = end;
    }
  });
}
