export interface SearchDocument {
  id: string;
  title: string;
  description: string;
  headings: string;
  body: string;
  code: string;
}

export interface DisplayDocument {
  id: string;
  title: string;
  description: string;
  published: string;
  url: string;
}

export interface SearchManifest {
  version: number;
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
