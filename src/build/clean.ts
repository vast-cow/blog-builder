import { rm } from "node:fs/promises";

await Promise.all(["dist", ".cache"].map((folder) => rm(new URL(`../../${folder}`, import.meta.url), {
  recursive: true,
  force: true,
})));
