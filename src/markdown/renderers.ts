import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { init } from "mathjax";
import mermaid from "mermaid";
import { createHighlighter, bundledLanguages, bundledLanguagesAlias } from "shiki";
import type { BundledLanguage } from "shiki";
import { escapeHtml } from "../templates/html.ts";

const diagramId = "blog-rendered-diagram";
const diagramSettings = { securityLevel: "strict", fontFamily: "system-ui, sans-serif" } as const;
const mathSettings = {
  loader: { load: ["input/tex", "output/svg", "ui/safe"] },
  svg: { fontCache: "none" },
};

const aliases: Record<string, string> = { cmd: "bat", conf: "ini", "c++": "cpp", ssh: "ssh-config" };

export async function createRenderers(cache: string, versions: Record<string, string>) {
  await mkdir(cache, { recursive: true });
  mermaid.initialize(diagramSettings);
  const themes = { light: "github-light", dark: "github-dark" } as const;
  const highlighter = await createHighlighter({ themes: Object.values(themes), langs: [] });
  let mathjax: ReturnType<typeof init> | undefined;

  async function cached(kind: string, source: string, settings: unknown, render: () => Promise<string>) {
    const hash = createHash("sha256").update(JSON.stringify({ kind, source, settings, version: versions[kind] })).digest("hex");
    const file = join(cache, hash + ".html");
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const html = await render();
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, html);
    await rename(temp, file);
    return html;
  }

  return {
    async math(source: string, display: boolean) {
      const html = await cached("mathjax", source, { ...mathSettings, display }, async () => {
        const mj = await (mathjax ??= init(mathSettings));
        const svg = mj.startup.adaptor.outerHTML(await mj.tex2svgPromise(source, { display }));
        if (svg.includes('data-mml-node="merror"')) {
          throw new Error(svg.match(/data-mjx-error="([^"]+)"/)?.[1] ?? "MathJax could not render this expression");
        }
        return svg;
      });
      return `<span class="math ${display ? "math-display" : "math-inline"}">${html}</span>`;
    },
    async diagram(source: string, id: string) {
      const svg = await cached("mermaid", source, diagramSettings, async () =>
        (await mermaid.render(diagramId, source)).svg);
      const ids = new Set(Array.from(svg.matchAll(/\sid="([^"]+)"/g), (match) => match[1]));
      const namespace = (local: string) => local === diagramId ? id : `${id}-${encodeURIComponent(local)}`;
      return svg.replace(/(\sid=")([^"]+)"/g, (_, prefix: string, local: string) => `${prefix}${namespace(local)}"`)
        .replace(/(url\(#|\bhref="#)([^)"\s]+)/g, (match, prefix: string, local: string) =>
          ids.has(local) ? prefix + namespace(local) : match)
        .replace(/(aria-(?:labelledby|describedby)=")([^"]+)"/g, (_, prefix: string, refs: string) =>
          prefix + refs.split(" ").map((local) => ids.has(local) ? namespace(local) : local).join(" ") + '"');
    },
    async code(source: string, info: string) {
      const lang = aliases[info.toLowerCase()] ?? info.toLowerCase();
      if (!Object.hasOwn(bundledLanguages, lang) && !Object.hasOwn(bundledLanguagesAlias, lang)) {
        return `<pre><code>${escapeHtml(source)}</code></pre>`;
      }
      const language = lang as BundledLanguage;
      await highlighter.loadLanguage(language);
      return highlighter.codeToHtml(source, { lang: language, themes, defaultColor: false });
    },
    dispose() { highlighter.dispose(); },
  };
}

export type Renderers = Awaited<ReturnType<typeof createRenderers>>;
