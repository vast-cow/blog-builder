import type { AssetPaths } from "../build/assets.ts";
import { articleUrl, listFilename, pageSize } from "../build/posts.ts";
import type { Post } from "../build/posts.ts";
import type { SiteConfiguration } from "../build/site-configuration.ts";
import { english } from "../client/labels.ts";
import type { Label } from "../client/labels.ts";
import { searchOrderLabels } from "../client/search-results.ts";
import type { ParsedArticle, RenderedArticle } from "../markdown/markdown.ts";
import { escapeHtml as h } from "./html.ts";

export const publicPath = (base: URL, path = "/") => base.pathname + path.replace(/^\//, "");
const label = (key: Label) => `<span data-i18n="${key}">${english[key]}</span>`;

function searchDialog(base: URL, assets: AssetPaths) {
  const orders = Object.entries(searchOrderLabels).map(([value, key]) =>
    `<option value="${value}" data-i18n="${key}">${english[key]}</option>`).join("");
  return `<dialog id="search-dialog" class="search-dialog" data-manifest="${h(publicPath(base, "/search/manifest.json"))}"
  data-worker="${h(publicPath(base, assets.searchWorker))}" data-icu="${h(publicPath(base, assets.icuModule))}" aria-labelledby="search-heading">
  <div class="dialog-header"><h2 id="search-heading" data-i18n="search">Search</h2>
    <form method="dialog"><button type="submit" data-i18n="close">Close</button></form></div>
  <label class="search-label" for="search-query" data-i18n="searchQuery">Search articles</label>
  <input id="search-query" type="search" autocomplete="off" autofocus>
  <div class="search-options">
    <label><input id="search-code" type="checkbox"> ${label("includeCode")}</label>
    <label>${label("sortOrder")} <select id="search-order">${orders}</select></label>
  </div>
  <div id="search-unavailable" role="status" data-i18n="searchUnavailable" hidden>${english.searchUnavailable}</div>
  <div id="search-status" role="status" aria-live="polite"></div>
  <button type="button" id="search-retry" data-i18n="retry" hidden>Retry</button>
  <div id="search-page-count" class="page-count" role="status" hidden></div>
  <nav id="search-pagination" data-i18n-aria="searchPagination" aria-label="Search results pages" hidden>
    <button type="button" id="search-previous" data-i18n="searchPrevious" aria-controls="search-results">Previous</button>
    <button type="button" id="search-next" data-i18n="searchNext" aria-controls="search-results">Next</button>
  </nav>
  <ol id="search-results" class="search-results"></ol>
</dialog>`;
}

function copyrightNotice({ copyright }: SiteConfiguration) {
  if (!copyright) return "";
  const { holder, startYear, endYear } = copyright;
  const years = startYear === endYear ? String(endYear) : `${startYear}–${endYear}`;
  return `<span class="site-copyright">© ${years} ${h(holder)}</span>`;
}

function layout(
  base: URL, assets: AssetPaths, site: SiteConfiguration, title: string, description: string,
  content: string, canonical?: string, mathCss?: string,
) {
  const path = (value: string) => h(publicPath(base, value));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${h(description)}">
<title>${h(title)}</title>
${canonical ? `<link rel="canonical" href="${h(new URL("." + canonical, base).href)}">` : ""}
<link rel="alternate" type="application/rss+xml" title="${h(site.title)}" href="${path("/feed.xml")}">
<link rel="stylesheet" href="${path(assets.siteCss)}">${mathCss ? `
<link rel="stylesheet" href="${path(mathCss)}">` : ""}
<script type="module" src="${path(assets.siteJs)}"></script>
</head>
<body>
<a class="skip-link" href="#main-content" data-i18n="skip">Skip to content</a>
<header class="site-header"><div class="shell header-inner">
  <a class="site-name" href="${path("/")}">${h(site.title)}</a>
  <div class="header-actions js-only">
    <button type="button" id="search-open" data-i18n="search" aria-haspopup="dialog">Search</button>
    <select id="ui-language" aria-label="Interface language" data-i18n-aria="uiLanguage">
      <option value="en" lang="en">English</option><option value="ja" lang="ja">日本語</option>
    </select>
  </div>
</div></header>
<main class="shell" id="main-content">${content}</main>
<footer class="site-footer"><div class="shell footer-inner">
  <a href="${path("/feed.xml")}" data-i18n="rss">RSS feed</a>
  ${copyrightNotice(site)}
</div></footer>
${searchDialog(base, assets)}
<dialog id="diagram-dialog" class="diagram-dialog" aria-label="Zoom diagram" data-i18n-aria="zoomDiagram">
  <form method="dialog"><label>${label("zoomLevel")} <input type="range" min="100" max="350" step="25" value="100"></label><button type="submit" data-i18n="close">Close</button></form>
  <div class="diagram-full" tabindex="0"></div>
</dialog>
</body></html>`;
}

function date(date: Date) {
  const iso = date.toISOString();
  return `<time datetime="${iso}">${iso.slice(0, 10)}</time>`;
}

function metadata(post: Post, detailed: boolean) {
  return `<div class="post-meta">${detailed ? `<span>${label("published")} ${date(post.published)}</span>` : date(post.published)}
${post.updated ? `<span>${label("updated")} ${date(post.updated)}</span>` : ""}
</div>`;
}

function articleHref(base: URL, post: Post) {
  return h(publicPath(base, articleUrl(post.id)));
}

const listPath = (page: number) => page === 1 ? "/" : "/" + listFilename(page);

export function articlesPage(base: URL, assets: AssetPaths, site: SiteConfiguration, articles: ParsedArticle[], page: number) {
  const pages = Math.max(1, Math.ceil(articles.length / pageSize));
  const listHref = (number: number) => h(publicPath(base, listPath(number)));
  const entries = articles.slice((page - 1) * pageSize, page * pageSize).map(({ post, titleHtml }) =>
    `<li class="post-entry">${metadata(post, false)}
<h2><a href="${articleHref(base, post)}">${titleHtml}</a></h2>
<p>${h(post.description)}</p></li>`).join("\n");
  const pagination = pages > 1 ? `<nav class="pagination" aria-label="Article pages" data-i18n-aria="pagination">
  ${page > 1 ? `<a rel="prev" href="${listHref(page - 1)}">${label("previousPage")}</a>` : "<span></span>"}
  <span class="page-count">${page} / ${pages}</span>
  ${page < pages ? `<a rel="next" href="${listHref(page + 1)}">${label("nextPage")}</a>` : "<span></span>"}
</nav>` : "";
  const content = `<div class="list-shell">
  <h1 class="list-heading" data-i18n="recent">Recent articles</h1>
  ${entries ? `<ol class="post-list">${entries}</ol>` : `<p data-i18n="emptyList">${english.emptyList}</p>`}
  ${pagination}
</div>`;
  return layout(base, assets, site, page === 1 ? site.title : `${site.title} · ${page}`,
    "Recent articles", content, listPath(page));
}

export function articlePage(
  base: URL, assets: AssetPaths, site: SiteConfiguration, article: ParsedArticle, body: RenderedArticle,
  previous?: ParsedArticle, next?: ParsedArticle,
) {
  const { post } = article;
  const toc = article.headings.length ? `<nav class="toc" aria-label="On this page" data-i18n-aria="contents">
    <h2 data-i18n="contents">On this page</h2>
    <ul>${article.headings.map(({ id, label: text, depth }) =>
      `<li class="toc-depth-${depth}"><a href="#${encodeURIComponent(id)}">${h(text)}</a></li>`).join("")}</ul></nav>` : "";
  const adjacent = (entry: ParsedArticle | undefined, direction: "previousArticle" | "nextArticle") => {
    if (!entry) return "";
    return `<a href="${articleHref(base, entry.post)}" rel="${direction === "previousArticle" ? "prev" : "next"}">
      ${label(direction)}<strong>${entry.titleHtml}</strong></a>`;
  };
  const content = `<article class="article">
<header class="article-header">
  ${metadata(post, true)}
  <h1>${article.titleHtml}</h1>
  <p class="article-description">${h(post.description)}</p>
</header>
<div class="article-layout">${toc}<div class="prose">${body.html}</div></div>
</article>
${previous || next ? `<nav class="adjacent-posts">${adjacent(previous, "previousArticle")}${adjacent(next, "nextArticle")}</nav>` : ""}`;
  return layout(base, assets, site, `${article.title} · ${site.title}`, post.description, content,
    articleUrl(post.id), body.hasMath ? assets.mathCss : undefined);
}

export function notFoundPage(base: URL, assets: AssetPaths, site: SiteConfiguration) {
  return layout(base, assets, site, `404 · ${site.title}`, english.notFound, `<section class="not-found">
    <h1 data-i18n="notFound">Page not found</h1>
    <p data-i18n="notFoundDetail">${english.notFoundDetail}</p>
    <a href="${h(publicPath(base))}" data-i18n="returnHome">Browse articles</a>
  </section>`);
}
