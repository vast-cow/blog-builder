export const site = {
  publicUrl: process.env.BLOG_PUBLIC_URL ?? "",
  previewUrl: "http://localhost:4173/",
};

export const search: {
  browsers: Record<"chrome" | "chromium" | "firefox" | "webkitgtk", boolean | string>;
  concurrency: number;
  timeout: number;
  cache: boolean;
} = {
  browsers: {
    chrome: false,
    chromium: true,
    firefox: false,
    webkitgtk: true,
  },
  concurrency: 4,
  timeout: 30_000,
  cache: true,
};

export function siteBase(config = site): URL {
  const url = new URL(config.publicUrl || config.previewUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash ||
      url.username || url.password) {
    throw new Error("The blog base URL must be an HTTP(S) URL without credentials, query, or fragment.");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}
