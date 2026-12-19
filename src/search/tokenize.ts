import { WordSegmenter } from "icu";

const segmenter = WordSegmenter.createAuto();
const atom = "[a-z0-9_]";
const word = `${atom}+`;
const basename = `${word}(?:[.+-]${word})*`;
const technical = new RegExp([
  `(?:[a-z]:)?(?:~?[\\\\/]|\\.\\.?[\\\\/])\\.?${basename}(?:[\\\\/]\\.?${basename})*[\\\\/]?`,
  `\\.?${basename}(?:[\\\\/]\\.?${basename})+[\\\\/]?`,
  `--?${word}(?:-${word})*`,
  `\\.${basename}`,
  "[a-z][a-z0-9_]*(?:\\+\\+|#)",
  `${word}(?:[-.]${word})+`,
].map((pattern) => `(?<![a-z0-9_])(?:${pattern})`).join("|"), "gi");

export function normalizeSearchText(text: string): string {
  return text.normalize("NFKC").replace(/\p{Script=Latin}+/gu, (word) => word.toLowerCase());
}

export function tokenize(text: string, subwords = false): string[] {
  const normalized = normalizeSearchText(text);
  const tokens: string[] = [];

  function natural(value: string) {
    if (!value) return;
    const iterator = segmenter.segment(value);
    let start = iterator.next();
    for (let end = iterator.next(); end !== -1; end = iterator.next()) {
      const term = value.slice(start, end);
      if (/[\p{L}\p{N}]/u.test(term)) tokens.push(term);
      start = end;
    }
  }

  let start = 0;
  for (const match of normalized.matchAll(technical)) {
    natural(normalized.slice(start, match.index));
    const term = match[0];
    tokens.push(term);
    if (subwords) {
      for (const part of new Set(term.split(/[\\/.:+#-]+/))) {
        if (part !== term && /[a-z0-9]/.test(part)) tokens.push(part);
      }
    }
    start = match.index + term.length;
  }
  natural(normalized.slice(start));
  return tokens;
}
