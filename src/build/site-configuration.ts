import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isAlias, isMap, isScalar, parseDocument } from "yaml";

export interface SiteConfiguration {
  title: string;
  copyright?: { holder: string; startYear: number; endYear: number };
}

const defaultTitle = "Technical Blog";

function readFields<Key extends string>(node: unknown, parent: string, supportedKeys: readonly Key[]) {
  const location = parent || "site configuration";
  if (isAlias(node)) throw new Error(`${location} cannot use a YAML alias`);
  if (!isMap(node)) throw new Error(`${location} must be a mapping`);

  const fields = new Map<Key, unknown>();
  for (const { key, value } of node.items) {
    if (isAlias(key)) throw new Error(`${location} cannot use a YAML alias as a field name`);
    if (!isScalar(key) || typeof key.value !== "string") {
      throw new Error(`${location} field names must be strings`);
    }
    const item = parent ? `${parent}.${key.value}` : key.value;
    const field = supportedKeys.find((supported) => supported === key.value);
    if (field === undefined) throw new Error(`Unsupported field ${item}`);
    if (isAlias(value)) throw new Error(`${item} cannot use a YAML alias`);
    fields.set(field, value ?? null);
  }
  return fields;
}

function readText(node: unknown, item: string): string {
  if (!isScalar(node) || typeof node.value !== "string" || !node.value.trim()) {
    throw new Error(`${item} must be a non-blank string`);
  }
  return node.value;
}

export async function loadSiteConfiguration(directory: string, now: Date): Promise<SiteConfiguration> {
  const endYear = now.getUTCFullYear();
  const filename = join(directory, "site.yaml");
  try {
    const source = await readFile(filename, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (source === undefined) return { title: defaultTitle };

    const document = parseDocument(source, { schema: "core", intAsBigInt: true });
    const diagnostic = document.errors[0] ?? document.warnings[0];
    if (diagnostic) throw diagnostic;

    const fields = readFields(document.contents, "", ["title", "copyright"]);
    const title = fields.has("title") ? readText(fields.get("title"), "title") : defaultTitle;
    if (!fields.has("copyright")) return { title };

    const copyright = readFields(fields.get("copyright"), "copyright", ["holder", "startYear"]);
    const holder = readText(copyright.get("holder"), "copyright.holder");
    const start = copyright.get("startYear");
    let startYear = endYear;
    if (start !== undefined) {
      if (!isScalar(start) || typeof start.value !== "bigint" || start.value < 1n || start.value > endYear) {
        throw new Error(`copyright.startYear must be a positive integer no greater than the build year (${endYear})`);
      }
      startYear = Number(start.value);
    }
    return { title, copyright: { holder, startYear, endYear } };
  } catch (error) {
    throw new Error(`${filename}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
