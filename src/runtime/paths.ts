import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function defaultInstallationRoot(cwd: string) {
  if (process.env.NOUS_HOME) return resolve(cwd, process.env.NOUS_HOME);
  const home = homedir();
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;
    return join(local && isAbsolute(local) ? local : join(home, "AppData", "Local"), "Nous");
  }
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "Nous");
  const xdg = process.env.XDG_DATA_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(home, ".local", "share"), "nous");
}
