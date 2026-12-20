import { articleUrl, listFilename, pageSize } from "../build/posts.ts";
import type { SiteConfiguration } from "../build/site-configuration.ts";
import type { ParsedArticle } from "../markdown/markdown.ts";
import { escapeHtml } from "./html.ts";

const xmlDeclaration = '<?xml version="1.0" encoding="UTF-8"?>';
const xml = (value: string) => escapeHtml(value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/gu, ""));
const absolute = (base: URL, path: string) => xml(new URL("." + path, base).href);

export function rss(base: URL, site: SiteConfiguration, articles: ParsedArticle[]) {
  const items = articles.slice(0, pageSize).map(({ post, title }) => {
    const url = absolute(base, articleUrl(post.id));
    return `<item><title>${xml(title)}</title><link>${url}</link><guid>${url}</guid>
<description>${xml(post.description)}</description><pubDate>${post.published.toUTCString()}</pubDate></item>`;
  });
  return `${xmlDeclaration}
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>
<title>${xml(site.title)}</title><link>${xml(base.href)}</link><description>${xml(site.title)}</description>
<atom:link href="${absolute(base, "/feed.xml")}" rel="self" type="application/rss+xml"/>
${items.join("\n")}
</channel></rss>
`;
}

export function sitemap(base: URL, articles: ParsedArticle[], pages: number) {
  const urls = Array.from({ length: pages }, (_, index) =>
    `<url><loc>${absolute(base, index === 0 ? "/" : "/" + listFilename(index + 1))}</loc></url>`);
  for (const { post } of articles) {
    urls.push(`<url><loc>${absolute(base, articleUrl(post.id))}</loc><lastmod>${(post.updated ?? post.published).toISOString()}</lastmod></url>`);
  }
  return `${xmlDeclaration}
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join("\n")}
</urlset>
`;
}
