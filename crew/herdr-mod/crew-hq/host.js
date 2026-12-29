// What differs between macOS, Linux and Windows for this mod. On Windows a mod cannot start `crew` by its name: it is a
// Python script, and a .cmd file cannot take an argument with a line break. The installer writes ~/.config/crew/host.json
// with the full paths, and crew is started through Python itself.
import { exec, home, readTextFile, window as herdrWindow } from "herdr";

export const isWindows = () => herdrWindow()?.platform === "windows";
/** The last part of a path; Windows paths may use either slash. */
export const baseName = (path) => String(path ?? "").split(/[\\/]/).filter(Boolean).pop() ?? "";
/** Compares folders. Windows ignores case, and programs there disagree about the slash. */
export const samePath = (a, b, windows = isWindows()) => {
  const norm = (p) => (windows ? String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() : p);
  return norm(a) === norm(b);
};

let found = null; // the value, never the promise: Herdr drops a pending read when the view that started it closes
export async function hostPaths() {
  if (found) return found;
  const text = await readTextFile(`${home()}/.config/crew/host.json`);
  if (!text) throw new Error("~/.config/crew/host.json is missing; run install.ps1 again");
  found = JSON.parse(text);
  return found;
}

/** Runs `crew <args>`. */
export async function crewExec(args, options) {
  if (!isWindows()) return exec(`${home()}/.local/bin/crew`, args, options);
  const { python, crew } = await hostPaths();
  return exec(python, ["-X", "utf8", crew, ...args], options);
}

/** Runs `hc <args>`. Herdr itself finds the core when the command is plain "hc". */
export const hcExec = (args, options) => exec(isWindows() ? "hc" : `${home()}/.local/bin/hc`, args, options);

/** Opens a web page in the browser. */
export function openLink(cx, url) {
  if (!url) return;
  if (herdrWindow()?.platform !== "macos") return cx.open_url(url);
  cx.spawn(async () => { await exec("/usr/bin/open", [url], { timeout: 10000 }).catch(() => {}); });
}

/** Opens a file in the text editor. */
export function openText(cx, path) {
  cx.spawn(async () => {
    if (isWindows()) await crewExec(["open-text", path], { timeout: 10000 }).catch(() => {});
    else await exec("/usr/bin/open", ["-t", path], { timeout: 10000 }).catch(() => {});
  });
}
