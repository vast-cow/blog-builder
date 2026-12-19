import { site } from "../../site.config.ts";
import { articleUrl, listFilename, pageSize } from "../build/posts.ts";
import type { Language, Post } from "../build/posts.ts";
import { english } from "../client/labels.ts";
import type { Label } from "../client/labels.ts";
import { searchOrderLabels } from "../client/search-results.ts";
import type { ParsedArticle } from "../markdown/markdown.ts";
import { escapeHtml as h } from "./html.ts";

export const publicPath = (base: URL, path = "/") => base.pathname + path.replace(/^\//, "");
const label = (key: Label) => `<span data-i18n="${key}">${english[key]}</span>`;
const languageName: Record<Language, string> = { en: "English", ja: "日本語" };
type Filter = "all" | Language;

function languages() {
  return `<option value="all" data-i18n="allLanguages">${english.allLanguages}</option>
<option value="ja" lang="ja">日本語</option><option value="en" lang="en">English</option>`;
}

function searchDialog(base: URL) {
  const orders = Object.entries(searchOrderLabels).map(([value, key]) =>
    `<option value="${value}" data-i18n="${key}">${english[key]}</option>`).join("");
  return `<dialog id="search-dialog" class="search-dialog" data-manifest="${h(publicPath(base, "/search/manifest.json"))}" aria-labelledby="search-heading">
  <div class="dialog-header"><h2 id="search-heading" data-i18n="search">Search</h2>
    <form method="dialog"><button type="submit" data-i18n="close">Close</button></form></div>
  <label class="search-label" for="search-query" data-i18n="searchQuery">Search articles</label>
  <input id="search-query" type="search" autocomplete="off" autofocus>
  <div class="search-options">
    <label><input id="search-code" type="checkbox"> ${label("includeCode")}</label>
    <label>${label("articleLanguage")} <select id="search-language">${languages()}</select></label>
    <label>${label("sortOrder")} <select id="search-order">${orders}</select></label>
  </div>
  <div id="search-status" role="status" aria-live="polite"></div>
  <button type="button" id="search-retry" data-i18n="retry" hidden>Retry</button>
  <ol id="search-results" class="search-results"></ol>
</dialog>`;
}

function layout(base: URL, title: string, description: string, content: string, canonical?: string) {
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
<link rel="stylesheet" href="${path("/assets/site.css")}">
<script type="module" src="${path("/assets/site.js")}"></script>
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
<footer class="site-footer"><div class="shell"><a href="${path("/feed.xml")}" data-i18n="rss">RSS feed</a></div></footer>
${searchDialog(base)}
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
<span class="language-tag" lang="${post.language}">${languageName[post.language]}</span></div>`;
}

function articleHref(base: URL, post: Post) {
  return h(publicPath(base, articleUrl(post.id)));
}

function listHref(base: URL, page: number, filter: Filter) {
  const path = page === 1 ? "/" : "/" + listFilename(page);
  return h(publicPath(base, path) + (filter === "all" ? "" : "?lang=" + filter));
}

function listSection(base: URL, articles: ParsedArticle[], page: number, filter: Filter) {
  const pages = Math.max(1, Math.ceil(articles.length / pageSize));
  if (page > pages) return "";
  const entries = articles.slice((page - 1) * pageSize, page * pageSize).map(({ post, titleHtml }) =>
    `<li class="post-entry">${metadata(post, false)}
<h2 lang="${post.language}"><a href="${articleHref(base, post)}">${titleHtml}</a></h2>
<p lang="${post.language}">${h(post.description)}</p></li>`).join("\n");
  const pagination = pages > 1 ? `<nav class="pagination" aria-label="Article pages" data-i18n-aria="pagination">
  ${page > 1 ? `<a rel="prev" href="${listHref(base, page - 1, filter)}">${label("previousPage")}</a>` : "<span></span>"}
  <span class="page-count">${page} / ${pages}</span>
  ${page < pages ? `<a rel="next" href="${listHref(base, page + 1, filter)}">${label("nextPage")}</a>` : "<span></span>"}
</nav>` : "";
  const section = `<section data-article-filter="${filter}">
${entries ? `<ol class="post-list">${entries}</ol>` : `<p data-i18n="emptyList">${english.emptyList}</p>`}
${pagination}</section>`;
  return filter === "all" ? section : `<template data-list-template="${filter}">${section}</template>`;
}

export function articlesPage(base: URL, articles: ParsedArticle[], page: number) {
  const content = `<div class="list-shell">
  <div class="list-header"><h1 data-i18n="recent">Recent articles</h1>
  <label class="filter js-only">${label("articleLanguage")} <select id="article-filter" data-first-page="${h(publicPath(base))}">${languages()}</select></label>
  </div>
  ${listSection(base, articles, page, "all")}
  ${listSection(base, articles.filter((entry) => entry.post.language === "ja"), page, "ja")}
  ${listSection(base, articles.filter((entry) => entry.post.language === "en"), page, "en")}
</div>`;
  return layout(base, page === 1 ? site.title : `${site.title} · ${page}`,
    "Recent articles", content, page === 1 ? "/" : "/" + listFilename(page));
}

export function articlePage(
  base: URL, article: ParsedArticle, body: string,
  previous?: ParsedArticle, next?: ParsedArticle, translation?: ParsedArticle,
) {
  const { post } = article;
  const toc = article.headings.length ? `<nav class="toc" aria-label="On this page" data-i18n-aria="contents">
    <h2 data-i18n="contents">On this page</h2>
    <ul>${article.headings.map(({ id, label: text, depth }) =>
      `<li class="toc-depth-${depth}"><a href="#${encodeURIComponent(id)}" lang="${post.language}">${h(text)}</a></li>`).join("")}</ul></nav>` : "";
  const adjacent = (entry: ParsedArticle | undefined, direction: "previousArticle" | "nextArticle") => {
    if (!entry) return "";
    return `<a href="${articleHref(base, entry.post)}" rel="${direction === "previousArticle" ? "prev" : "next"}">
      ${label(direction)}<strong lang="${entry.post.language}">${entry.titleHtml}</strong></a>`;
  };
  const content = `<article class="article">
<header class="article-header">
  ${metadata(post, true)}
  <h1 lang="${post.language}">${article.titleHtml}</h1>
  <p class="article-description" lang="${post.language}">${h(post.description)}</p>
  ${translation ? `<a class="translation" href="${articleHref(base, translation.post)}" hreflang="${translation.post.language}" lang="${translation.post.language}">${languageName[translation.post.language]}</a>` : ""}
</header>
<div class="article-layout">${toc}<div class="prose" lang="${post.language}">${body}</div></div>
</article>
${previous || next ? `<nav class="adjacent-posts">${adjacent(previous, "previousArticle")}${adjacent(next, "nextArticle")}</nav>` : ""}`;
  return layout(base, `${article.title} · ${site.title}`, post.description, content, articleUrl(post.id));
}

export function notFoundPage(base: URL) {
  return layout(base, `404 · ${site.title}`, english.notFound, `<section class="not-found">
    <h1 data-i18n="notFound">Page not found</h1>
    <p data-i18n="notFoundDetail">${english.notFoundDetail}</p>
    <a href="${h(publicPath(base))}" data-i18n="returnHome">Browse articles</a>
  </section>`);
}
