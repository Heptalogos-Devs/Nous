import { mkdir, mkdtemp } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { nexusPackage, requireBun, root, run } from "./package-set.js";

requireBun();
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    "themelios-source": { type: "string" },
    "nexus-source": { type: "string" },
    "update-lock": { type: "boolean" },
  },
});
function gitCommonRoot() {
  const located = Bun.spawnSync(
    ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd: root },
  );
  if (located.exitCode !== 0)
    throw new Error("Pass both upstream source directories when building outside Git.");
  return dirname(located.stdout.toString().trim());
}
const siblings =
  values["themelios-source"] && values["nexus-source"] ? root : dirname(gitCommonRoot());
const themelios = resolve(values["themelios-source"] ?? resolve(siblings, "Themelios"));
const nexus = resolve(values["nexus-source"] ?? resolve(siblings, "Nexus"));
for (const [file, flag] of [
  [resolve(themelios, "scripts/pack-packages.ts"), "--themelios-source"],
  [resolve(nexus, "packages/node/pack.ts"), "--nexus-source"],
] as const) {
  if (!(await Bun.file(file).exists()))
    throw new Error(`Missing ${file}. Choose the upstream checkout with ${flag}.`);
}
const work = resolve(root, "temp/work/upstreams");
await mkdir(work, { recursive: true });
const artifacts = await mkdtemp(resolve(work, "themelios-"));
await run(["install", "--frozen-lockfile"], themelios);
await run(["run", "pack:packages", "--output", artifacts], themelios);
await run(["packages/node/pack.ts"], nexus, {
  CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR ?? resolve(root, "temp/cache/nexus"),
});
const product = await Bun.file(resolve(root, "package.json")).json();
const native = resolve(
  nexus,
  "temp/native",
  `heptalogos-nexus-${product.peerDependencies[nexusPackage]}.tgz`,
);
await run([
  "scripts/dependencies.ts",
  artifacts,
  "--nexus",
  native,
  ...(values["update-lock"] ? ["--update-lock"] : []),
]);
