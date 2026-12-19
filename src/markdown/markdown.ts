import type { Element, Root as HtmlRoot } from "hast";
import type { Nodes, Root } from "mdast";
import type { Handler } from "mdast-util-to-hast";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import rehypeStringify from "rehype-stringify";
import type { Post } from "../build/posts.ts";
import { english } from "../client/labels.ts";
import type { SearchDocument } from "../search/types.ts";
import { escapeHtml } from "../templates/html.ts";
import type { Renderers } from "./renderers.ts";
import { blogSyntax, normalizeTree } from "./syntax.ts";

const parser = unified().use(remarkParse).use(remarkGfm).use(blogSyntax).freeze();
const titleParser = unified().use(remarkParse).freeze();

export interface Heading {
  depth: 2 | 3;
  id: string;
  label: string;
}

export interface ParsedArticle {
  post: Post;
  tree: Root;
  headings: Heading[];
  search: SearchDocument;
  title: string;
  titleHtml: string;
}

export interface RenderedArticle {
  html: string;
  hasMath: boolean;
}

export function* walk(node: Nodes): Generator<Nodes> {
  yield node;
  if ("children" in node) {
    for (const child of node.children) yield* walk(child);
  }
}

export function titleText(source: string) {
  const spans = Array.from(walk(titleParser.parse(source))).filter((node) => node.type === "inlineCode");
  let cursor = 0;
  let text = "";
  let html = "";
  for (const span of spans) {
    const before = source.slice(cursor, span.position!.start.offset);
    text += before + span.value;
    html += escapeHtml(before) + `<code>${escapeHtml(span.value)}</code>`;
    cursor = span.position!.end.offset!;
  }
  const after = source.slice(cursor);
  return { text: text + after, html: html + escapeHtml(after) };
}

function plainText(node: Nodes, includeMath = false): string {
  if (node.type === "text" || node.type === "inlineCode" || (includeMath && node.type === "blogMath")) return node.value;
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  if (node.type === "break" || node.type === "blogMath" || node.type === "html") return " ";
  if ("children" in node) return node.children.map((child) => plainText(child, includeMath))
    .join("depth" in node || ["paragraph", "tableCell", "emphasis", "strong", "delete", "link", "linkReference"].includes(node.type) ? "" : " ");
  return "";
}

function reportFence(post: Post, node: Extract<Nodes, { type: "code" }>, lines: string[], warn: (message: string) => void) {
  if (!node.position) return;
  const { start, end } = node.position;
  const opening = /^(`{3,}|~{3,})/.exec(lines[start.line - 1].slice(start.column - 1))?.[1];
  if (!opening) return;
  const closing = /^\s*(?:>\s*)*(`{3,}|~{3,})[ \t]*$/.exec(lines[end.line - 1])?.[1];
  const closed = start.line < end.line && closing?.[0] === opening[0] && closing.length >= opening.length;

  for (let line = start.line + 1; line <= end.line; line++) {
    const candidate = /^\s*(?:>\s*)*(`{3,}|~{3,})[^\S\r\n]*$/.exec(lines[line - 1])?.[1];
    if (candidate && (candidate[0] !== opening[0] || candidate.length < opening.length)) {
      warn(`${post.filename}:${line + post.bodyLineOffset}: mismatched closing code fence (opened at line ${start.line + post.bodyLineOffset})`);
    }
  }
  if (!closed) warn(`${post.filename}:${start.line + post.bodyLineOffset}: unclosed code fence`);
}

export function parseArticle(post: Post, warn = console.warn): ParsedArticle {
  const tree = parser.parse(post.body);
  normalizeTree(tree);
  const lines = post.body.split(/\r?\n/);
  const headings: Heading[] = [];
  const headingSearch: string[] = [];
  const code: string[] = [];
  const anchors = new Set<string>();

  for (const node of walk(tree)) {
    if (node.type === "heading") {
      const label = plainText(node, true).trim();
      const searchLabel = plainText(node).trim();
      if (searchLabel) headingSearch.push(searchLabel);
      const slug = label.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "")
        .trim().replace(/\s+/g, "-") || "section";
      let id = slug;
      for (let count = 2; anchors.has(id); count++) id = `${slug}-${count}`;
      anchors.add(id);
      node.data = { ...node.data, hProperties: { id } };
      if (node.depth === 2 || node.depth === 3) headings.push({ depth: node.depth, id, label });
    }
    if (node.type === "code") {
      reportFence(post, node, lines, warn);
      if (node.lang?.toLowerCase() !== "mermaid") code.push(node.value);
    }
  }

  const title = titleText(post.title);
  return {
    post, tree, headings,
    title: title.text,
    titleHtml: title.html,
    search: {
      id: post.id, title: title.text, description: post.description,
      headings: headingSearch.join("\n"), body: plainText(tree), code: code.join("\n"),
    },
  };
}

function prepareHtml(tree: HtmlRoot) {
  function process(parent: HtmlRoot | Element) {
    for (let index = 0; index < parent.children.length; index++) {
      const node = parent.children[index];
      if (node.type !== "element") continue;
      const attribute = node.tagName === "a" ? "href" : node.tagName === "img" ? "src" : undefined;
      if (attribute) {
        const value = node.properties[attribute];
        if (typeof value === "string" && !safeUrl(value)) delete node.properties[attribute];
      }
      if (Object.hasOwn(node.properties, "dataFootnoteBackref") && typeof node.properties.ariaLabel === "string") {
        const reference = node.properties.ariaLabel;
        node.properties.ariaLabel = english.footnoteBack.replace("{reference}", reference);
        node.properties["data-i18n-aria"] = "footnoteBack";
        node.properties["data-i18n-reference"] = reference;
      }
      process(node);
      if (node.tagName === "table") {
        parent.children[index] = {
          type: "element", tagName: "div",
          properties: { className: ["table-scroll"], tabIndex: 0 },
          children: [node],
        };
      }
    }
  }
  process(tree);
}

function safeUrl(value: string): boolean {
  const protocol = value.trim().replace(/[\u0000-\u0020]/g, "").match(/^([a-z][a-z\d+.-]*):/i)?.[1];
  return !protocol || ["http", "https", "mailto", "tel"].includes(protocol.toLowerCase());
}

const wrap = (className: string, html: string) => `<div class="${className}">${html}</div>`;

export async function renderArticle(article: ParsedArticle, renderers: Renderers, warn = console.warn): Promise<RenderedArticle> {
  const { post, tree } = article;
  const rendered = new Map<Nodes, { html: string; hasMath?: boolean }>();
  let diagram = 0;
  let hasMath = false;

  for (const node of walk(tree)) {
    if (node.type !== "blogMath" && node.type !== "code") continue;
    const line = (node.position?.start.line ?? 1) + post.bodyLineOffset;
    try {
      let html: string;
      if (node.type === "blogMath") {
        html = await renderers.math(node.value.trim(), node.display);
      } else if (node.lang?.toLowerCase() === "mermaid") {
        const svg = await renderers.diagram(node.value, `mermaid-diagram-${++diagram}`);
        html = `<figure class="diagram"><div class="diagram-scroll" tabindex="0">${svg}</div>
<button type="button" class="js-only diagram-zoom" data-i18n="zoomDiagram">Zoom diagram</button>
<details><summary data-i18n="diagramSource">Diagram source</summary><pre><code>${escapeHtml(node.value)}</code></pre></details></figure>`;
      } else {
        const code = await renderers.code(node.value, node.lang ?? "");
        html = wrap("code-block", `<button type="button" class="js-only copy-code" data-i18n="copyCode">Copy code</button>${code}`);
      }
      rendered.set(node, { html, hasMath: node.type === "blogMath" });
    } catch (error) {
      warn(`${post.filename}:${line}: ${error instanceof Error ? error.message : String(error)}`);
      const escaped = escapeHtml(node.value);
      rendered.set(node, { html: node.type === "blogMath" ? `<code>${escaped}</code>` : `<pre><code>${escaped}</code></pre>` });
    }
  }

  const generated: Handler = (_state, node) => {
    const result = rendered.get(node as Nodes);
    hasMath ||= result?.hasMath ?? false;
    return { type: "raw", value: result?.html ?? "" };
  };
  const processor = unified()
    .use(remarkRehype, {
      footnoteLabel: english.footnotes,
      footnoteLabelProperties: { className: ["sr-only"], "data-i18n": "footnotes" },
      // Pass the reference number to prepareHtml for the default label and client translation.
      footnoteBackLabel: (index, reference) => String(index + 1) + (reference > 1 ? `-${reference}` : ""),
      handlers: {
        code: generated,
        blogMath: generated,
        html: (_state, node) => ({ type: "text", value: node.value }),
        blogCallout: (state, node) => ({
          type: "element", tagName: "aside",
          properties: { className: ["callout", `callout-${node.kind}`] },
          children: [{
            type: "element", tagName: "p",
            properties: { className: ["callout-label"], "data-i18n": node.kind },
            children: [{ type: "text", value: node.kind[0].toUpperCase() + node.kind.slice(1) }],
          }, ...state.all(node)],
        }),
      },
    })
    .use(() => prepareHtml)
    .use(rehypeStringify, { allowDangerousHtml: true });
  return { html: processor.stringify(await processor.run(tree)), hasMath };
}
