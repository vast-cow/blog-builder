import type { SearchHit } from "../search/engine.ts";
import type { SearchManifest } from "../search/types.ts";

export interface WorkerRequest {
  id: number;
  query: string;
  includeCode: boolean;
  base: string;
  manifest: SearchManifest;
}

export type WorkerResponse =
  | { ready: true; fullText: boolean }
  | { id: number; hits: SearchHit[]; terms: string[] }
  | { id: number; error: string };
