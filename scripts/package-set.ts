import { resolve } from "node:path";

export const root = resolve(import.meta.dir, "..");
export const packageStateFile = resolve(root, "temp/work/dependencies/current.json");

export function requireBun() {
  if (!Bun.semver.satisfies(Bun.version, ">=1.4.4 <1.5"))
    throw new Error(`Nous builds with Bun 1.4.x (starting at 1.4.4); found ${Bun.version}`);
}

export async function run(
  args: string[],
  cwd = root,
  environment: Record<string, string> = {},
): Promise<void> {
  requireBun();
  const child = Bun.spawn([process.execPath, ...args], {
    cwd,
    env: {
      ...process.env,
      ...environment,
      BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? resolve(root, "temp/cache/bun"),
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await child.exited;
  if (code !== 0) throw new Error(`bun ${args.join(" ")} exited with status ${code}`);
}

export async function themeliosPackages(directory: string) {
  const manifest = (await Bun.file(resolve(root, "package.json")).json()) as {
    dependencies: Record<string, string>;
    peerDependencies: Record<string, string>;
    name: string;
    version: string;
    files: readonly string[];
  };
  const versions = new Map(
    Object.entries(manifest.dependencies).filter(([name]) => name.startsWith("@themelios/")),
  );
  const packages = new Map<string, string>();
  for (const [name, version] of versions) {
    const file = `themelios-${name.slice("@themelios/".length)}-${version}.tgz`;
    if (!(await Bun.file(resolve(directory, file)).exists())) {
      throw new Error(`Missing Themelios package ${file} in ${directory}`);
    }
    packages.set(name, file);
  }
  return { manifest, packages };
}

export const nexusPackage = "@heptalogos/nexus";

export async function nexusTarball(path: string | undefined, version: string) {
  if (path === undefined) return undefined;
  const absolute = resolve(path);
  const name = "heptalogos-nexus-" + version + ".tgz";
  if (!(await Bun.file(absolute).exists())) {
    throw new Error("Missing Nexus package " + absolute);
  }
  return { absolute, name };
}
