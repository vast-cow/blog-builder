import { searchKinds } from "../search/types.ts";

const immutable = "public, max-age=31536000, immutable";
const revalidate = "no-cache";
const rules = [
  { pattern: "/assets/static/*", value: immutable },
  ...["recent", "details", ...searchKinds].map((kind) => ({ pattern: `/search/${kind}-*.json`, value: immutable })),
  { pattern: "/search/manifest.json", value: revalidate },
];

export function cloudflareHeaders(base: URL) {
  return rules.map(({ pattern, value }) => `${base.pathname}${pattern.slice(1)}\n  Cache-Control: ${value}\n`).join("\n");
}

export function previewCacheControl(file: string, status: number) {
  if (status !== 200) return revalidate;
  const path = "/" + file;
  const rule = rules.find(({ pattern }) => {
    const [prefix, suffix] = pattern.split("*");
    return suffix === undefined ? path === prefix : path.startsWith(prefix) && path.endsWith(suffix);
  });
  return rule?.value ?? revalidate;
}
