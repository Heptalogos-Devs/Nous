import { copyFile, cp, mkdir, mkdtemp, rename } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  nexusPackage,
  nexusTarball,
  packageStateFile,
  requireBun,
  root,
  run,
  themeliosPackages,
} from "./package-set.js";

requireBun();
const {
  positionals: [source, output = "./temp/work/releases", ...extra],
  values,
} = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: { nexus: { type: "string" }, lexical: { type: "boolean" } },
});
if (extra.length || (values.lexical && values.nexus)) {
  throw new Error(
    "Usage: bun run pack:release [themelios-package-directory] [release-directory] [--lexical|--nexus <tarball>]",
  );
}
const prepared =
  source === undefined
    ? ((await Bun.file(packageStateFile)
        .json()
        .catch((cause: unknown) => {
          throw new Error("Prepare the source workspace first with bun run prepare:workspace.", {
            cause,
          });
        })) as { themelios: string; nexus: string })
    : undefined;
const directory = resolve(source ?? prepared!.themelios);
const { manifest, packages } = await themeliosPackages(directory);
const native = await nexusTarball(
  values.lexical ? undefined : (values.nexus ?? prepared?.nexus),
  manifest.peerDependencies[nexusPackage]!,
);
await run(["run", "build"]);
const destination = resolve(output);
await mkdir(destination, { recursive: true });
const release = await mkdtemp(resolve(destination, `nous-${manifest.version}-`));
const artifacts = resolve(release, "packages");
await mkdir(artifacts);
function addressedName(path: string, bytes: ArrayBuffer) {
  const hash = new Bun.CryptoHasher("sha256").update(bytes);
  return basename(path, ".tgz") + "-" + hash.digest("hex").slice(0, 16) + ".tgz";
}

async function copyPackage(path: string) {
  const bytes = await Bun.file(path).arrayBuffer();
  const file = addressedName(path, bytes);
  await Bun.write(resolve(artifacts, file), bytes);
  return file;
}

const releasePackages = await Promise.all(
  [...packages].map(
    async ([name, file]) => [name, await copyPackage(resolve(directory, file))] as const,
  ),
);
const releaseNexus = native ? await copyPackage(native.absolute) : undefined;
await run(["pm", "pack", "--destination", artifacts, "--quiet"]);
const product = resolve(artifacts, `${manifest.name}-${manifest.version}.tgz`);
const releaseProduct = addressedName(product, await Bun.file(product).arrayBuffer());
await rename(product, resolve(artifacts, releaseProduct));
for (const document of manifest.files.filter(
  (path) => path.startsWith("docs/") || path.endsWith(".md"),
)) {
  const output = resolve(release, document);
  await mkdir(dirname(output), { recursive: true });
  await cp(resolve(root, document), output, { recursive: true });
}
const overrides = Object.fromEntries(
  releasePackages.map(([name, file]) => [name, `file:./packages/${file}`]),
);
await Bun.write(
  resolve(release, "package.json"),
  JSON.stringify(
    {
      name: `${manifest.name}-installation`,
      private: true,
      dependencies: {
        ...(releaseNexus === undefined
          ? {}
          : { [nexusPackage]: "file:./packages/" + releaseNexus }),
        [manifest.name]: `file:./packages/${releaseProduct}`,
      },
      overrides,
    },
    null,
    2,
  ) + "\n",
);
// Resolve the release without embedding a platform's node_modules in the artifact.
await run(["install", "--lockfile-only", "--linker", "hoisted"], release);
if (!(await Bun.file(resolve(release, "bun.lock")).exists())) {
  throw new Error(`Release dependency lock was not written in ${release}`);
}
console.log(`Release ${basename(release)}: ${release}`);
