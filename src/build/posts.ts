import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseDocument } from "yaml";

export type Language = "ja" | "en";

export interface PostFrontMatter {
  title: string;
  description: string;
  pubDatetime: string;
  updatedDate?: string;
}

export interface Post extends PostFrontMatter {
  id: string;
  filename: string;
  language: Language;
  published: Date;
  updated?: Date;
  body: string;
  bodyLineOffset: number;
}

export const pageSize = 20;

export function articleFilename(id: string): string {
  return id + ".html";
}

export function articleUrl(id: string): string {
  return "/" + encodeURIComponent(articleFilename(id)).replace(/[!'()*]/g, (character) =>
    "%" + character.charCodeAt(0).toString(16).toUpperCase());
}

export function listFilename(page: number): string {
  return page === 1 ? "index.html" : `page-${page}.html`;
}

function dateField(value: string, name: string): Date {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/i.exec(value);
  if (!parts) throw new Error(`Invalid ${name}`);
  const [, year, month, day, hours, minutes, seconds, zone] = parts;
  const calendar = new Date(`${year}-${month}-${day}T00:00:00Z`);
  const date = new Date(zone ? value : value + "+09:00");
  if (Number.isNaN(date.valueOf()) || calendar.getUTCDate() !== Number(day) ||
      Number(hours) > 23 || Number(minutes) > 59 || Number(seconds) > 59) {
    throw new Error(`Invalid ${name}`);
  }
  return date;
}

export function parsePost(filename: string, source: string): Post {
  try {
    const language = /-(ja|en)\.md$/.exec(filename)?.[1] as Language | undefined;
    if (!language) throw new Error("Expected a -ja.md or -en.md filename");
    const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(source);
    if (!match || match.index !== 0) throw new Error("Missing YAML front matter");
    const document = parseDocument(match[1]);
    if (document.errors.length) throw document.errors[0];
    const fields: unknown = document.toJS({ maxAliasCount: 0 });
    if (!fields || typeof fields !== "object") throw new Error("Expected front matter fields");
    const data = fields as Record<string, unknown>;
    function required(key: string): string {
      const value = data[key];
      if (typeof value !== "string" || !value.trim()) throw new Error(`Invalid ${key}`);
      return value;
    }
    const title = required("title");
    const description = required("description");
    const pubDatetime = required("pubDatetime");
    const updatedDate = data.updatedDate === undefined ? undefined : required("updatedDate");
    return {
      id: filename.slice(0, -3), filename, language, title, description, pubDatetime, updatedDate,
      published: dateField(pubDatetime, "pubDatetime"),
      updated: updatedDate ? dateField(updatedDate, "updatedDate") : undefined,
      body: source.slice(match[0].length),
      bodyLineOffset: (match[0].match(/\n/g) ?? []).length,
    };
  } catch (error) {
    throw new Error(`${filename}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export async function loadPosts(directory: string): Promise<Post[]> {
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name);
  const posts = await Promise.all(names.map(async (name) =>
    parsePost(name, await readFile(join(directory, name), "utf8"))));
  posts.sort((a, b) => b.published.valueOf() - a.published.valueOf() ||
    (a.filename < b.filename ? -1 : a.filename === b.filename ? 0 : 1));
  assertUniqueOutputs(posts);
  return posts;
}

export function assertUniqueOutputs(posts: readonly Post[]): void {
  const pages = Math.max(1, Math.ceil(posts.length / pageSize));
  const generated = Array.from({ length: pages }, (_, index) => listFilename(index + 1));
  const outputs = new Set([...generated, "404.html", "feed.xml", "sitemap.xml", "assets", "search"]);
  for (const post of posts) {
    const filename = articleFilename(post.id);
    if (outputs.has(filename)) throw new Error(`Output collision: ${filename}`);
    outputs.add(filename);
  }
}
