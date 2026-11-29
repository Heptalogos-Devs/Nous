import { readdir, unlink } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { root, run } from "./package-set.js";

await run(["x", "--no-install", "tsc", "-p", "tsconfig.build.json"]);
const dist = resolve(root, "dist");
const result = await Bun.build({
  entrypoints: [resolve(root, "src/index.ts"), resolve(root, "src/cli/main.ts")],
  root: resolve(root, "src"),
  outdir: dist,
  packages: "external",
  splitting: true,
  target: "bun",
  format: "esm",
  naming: { entry: "[dir]/[name].[ext]", chunk: "chunk-[hash].[ext]" },
});
const current = new Set(result.outputs.map(({ path }) => basename(path)));
for (const file of await readdir(dist)) {
  if (/^chunk-[\w-]+\.js$/.test(file) && !current.has(file)) await unlink(resolve(dist, file));
}
