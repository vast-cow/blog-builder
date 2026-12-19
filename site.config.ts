export const site = {
  title: "Technical Blog",
  publicUrl: process.env.BLOG_PUBLIC_URL ?? "",
  previewUrl: "http://localhost:4173/",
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
