import type { SearchManifest } from "./types.ts";

export function sameSearchGeneration(current: SearchManifest, next: SearchManifest): boolean {
  if (current.generation !== undefined && next.generation !== undefined) {
    return current.generation === next.generation;
  }
  if (current.documents !== next.documents) return false;
  return (["text", "code"] as const).every((kind) =>
    current[kind].length === next[kind].length && current[kind].every(({ file, start, end }, index) => {
      const shard = next[kind][index];
      return file === shard.file && start === shard.start && end === shard.end;
    }));
}
