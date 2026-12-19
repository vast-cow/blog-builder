declare module "mathjax" {
  interface MathJax {
    tex2chtmlPromise(source: string, options: { display: boolean }): Promise<unknown>;
    chtmlStylesheet(): unknown;
    startup: {
      adaptor: {
        outerHTML(node: unknown): string;
        cssText(node: unknown): string;
        tags(node: unknown, name: string): object[];
        getAttribute(node: object, name: string): string | undefined;
      };
      output: { clearCache(): void };
    };
  }

  export function init(config: Record<string, unknown>): Promise<MathJax>;
}
