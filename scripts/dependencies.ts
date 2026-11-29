import { copyFile, lstat, mkdir, realpath, symlink, unlink } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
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
  positionals: [source, ...extra],
  values,
} = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: { nexus: { type: "string" }, "update-lock": { type: "boolean" } },
});
if (!source || !values.nexus || extra.length)
  throw new Error(
    "Usage: bun run deps <themelios-package-directory> --nexus <tarball> [--update-lock]",
  );
const directory = resolve(source);
const { packages, manifest } = await themeliosPackages(directory);
const native = (await nexusTarball(values.nexus, manifest.peerDependencies[nexusPackage]!))!;
const firstParty = [
  ...[...packages].map(([name, file]) => ({
    name,
    file,
    path: resolve(directory, file),
    version: manifest.dependencies[name]!,
  })),
  {
    name: nexusPackage,
    file: native.name,
    path: native.absolute,
    version: manifest.peerDependencies[nexusPackage]!,
  },
];
const captured = await Promise.all(
  firstParty.map(async (input) => ({
    ...input,
    bytes: await Bun.file(input.path).bytes(),
    workspace: "packages/" + input.name.slice(1).replace("/", "-"),
  })),
);

const product = await Bun.file(resolve(root, "package.json")).json();
const development =
  JSON.stringify(
    {
      name: "nous-development",
      private: true,
      workspaces: ["packages/*/package"],
      dependencies: {
        ...product.dependencies,
        ...Object.fromEntries([...packages.keys()].map((name) => [name, "workspace:*"])),
      },
      devDependencies: { ...product.devDependencies, [nexusPackage]: "workspace:*" },
    },
    null,
    2,
  ) + "\n";

const lock = Bun.file(resolve(root, "scripts/development.bun.lock"));
const lockExists = await lock.exists();
if (!lockExists && !values["update-lock"])
  throw new Error("The development lock is missing. Use --update-lock to initialize it.");

const managedRoot = resolve(root, "temp/work/dependencies");
const localModules = resolve(root, "node_modules");
const current = await lstat(localModules).catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return undefined;
  throw error;
});
if (current) {
  const target = await realpath(localModules);
  const path = relative(managedRoot, target);
  if (
    !current.isSymbolicLink() ||
    isAbsolute(path) ||
    path.startsWith(".." + sep) ||
    (path !== "node_modules" && !path.endsWith(sep + "node_modules"))
  ) {
    throw new Error(`An unmanaged dependency directory occupies ${localModules}`);
  }
}

const signature = new Bun.CryptoHasher("sha256")
  .update(development)
  .update(Bun.version)
  .update(process.platform)
  .update(process.arch);
if (lockExists && !values["update-lock"]) signature.update(await lock.arrayBuffer());
for (const { file, bytes } of captured) signature.update(file).update(bytes);
const key = signature.digest("hex").slice(0, 20);
const work = resolve(managedRoot, "workspace-" + key);
const artifacts = resolve(work, "archives");
await mkdir(artifacts, { recursive: true });
await Promise.all(
  captured.map(async (item) => {
    const destination = resolve(work, item.workspace);
    await new Bun.Archive(item.bytes).extract(destination);
    const unpacked = await Bun.file(resolve(destination, "package/package.json")).json();
    if (unpacked.name !== item.name || unpacked.version !== item.version)
      throw new Error(`Unexpected package identity in ${item.path}`);
    await Bun.write(resolve(artifacts, item.file), item.bytes);
  }),
);
await Bun.write(resolve(work, "package.json"), development);
if (!values["update-lock"]) await copyFile(lock.name!, resolve(work, "bun.lock"));
await run(
  ["install", "--linker", "hoisted", ...(values["update-lock"] ? [] : ["--frozen-lockfile"])],
  work,
);
if (values["update-lock"]) await copyFile(resolve(work, "bun.lock"), lock.name!);

const target = resolve(work, "node_modules");
if (!current || (await realpath(localModules)) !== (await realpath(target))) {
  if (current) await unlink(localModules);
  await symlink(target, localModules, process.platform === "win32" ? "junction" : "dir");
}
await Bun.write(
  packageStateFile,
  JSON.stringify({ themelios: artifacts, nexus: resolve(artifacts, native.name) }, null, 2) + "\n",
);
