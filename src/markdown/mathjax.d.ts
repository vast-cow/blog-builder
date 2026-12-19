declare module "mathjax" {
  interface MathJax {
    version: string;
    tex2svgPromise(source: string, options: { display: boolean }): Promise<unknown>;
    startup: { adaptor: { outerHTML(node: unknown): string } };
  }

  export function init(config: Record<string, unknown>): Promise<MathJax>;
}
