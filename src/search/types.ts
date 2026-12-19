export interface SearchDocument {
  id: string;
  title: string;
  description: string;
  headings: string;
  body: string;
  code: string;
}

export const textFields = ["title", "headings", "description", "body"] as const;
export const codeFields = ["code"] as const;
export const searchFields = [...textFields, ...codeFields] as const;
export type SearchField = typeof searchFields[number];

export type TokenCount = [token: string, count: number];
export type SegmentedDocument = { id: string } & Record<SearchField, TokenCount[]>;

export interface DisplayDocument {
  id: string;
  title: string;
  description: string;
  published: string;
  url: string;
}

export const searchManifestVersion = 1;

export interface SearchManifest {
  version: number;
  generation?: string;
  documents: string;
  text: SearchShard[];
  code: SearchShard[];
}

export interface SearchShard {
  start: string;
  end: string | null;
  file: string;
  size: number;
}

export type SearchKind = "text" | "code";
