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

export type Tokenizer = (text: string, subwords?: boolean) => string[];

export function createTokenizer(segment: (text: string) => Iterable<string>): Tokenizer {
  return (text, subwords = false) => {
    const normalized = normalizeSearchText(text);
    const tokens: string[] = [];

    function natural(value: string) {
      if (!value) return;
      for (const term of segment(value)) {
        if (/[\p{L}\p{N}]/u.test(term)) tokens.push(term);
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
  };
}

export function createIntlTokenizer(): Tokenizer {
  const segmenter = new Intl.Segmenter("ja", { granularity: "word" });
  return createTokenizer(function* (text) {
    for (const { segment } of segmenter.segment(text)) yield segment;
  });
}
