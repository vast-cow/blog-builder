const word = /[\p{L}\p{N}]/u;

export function normalizeSearchText(text: string): string {
  return text.normalize("NFKC").replace(/\p{Script=Latin}+/gu, (word) => word.toLowerCase());
}

export function isSearchToken(text: string): boolean {
  return word.test(text);
}

export function createIntlTokenizer() {
  const segmenter = new Intl.Segmenter("ja", { granularity: "word" });
  return (text: string): string[] => {
    const tokens: string[] = [];
    for (const { segment } of segmenter.segment(normalizeSearchText(text))) {
      if (isSearchToken(segment)) tokens.push(segment);
    }
    return tokens;
  };
}
