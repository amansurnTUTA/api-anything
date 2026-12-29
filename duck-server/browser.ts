import { existsSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { DATA_DIR } from "./config.js";

const BROWSERS: { name: string; aliases: string[]; candidates: string[] }[] = [
  {
    name: "Google Chrome",
    aliases: ["google chrome", "chrome"],
    candidates: [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/opt/google/chrome/chrome",
      "/usr/bin/google-chrome",
    ],
  },
  {
    name: "Brave",
    aliases: ["brave", "brave browser", "bravebrowser"],
    candidates: [
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/opt/brave.com/brave/brave",
      "/usr/bin/brave-browser",
    ],
  },
  {
    name: "Microsoft Edge",
    aliases: ["microsoft edge", "edge", "msedge"],
    candidates: [
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/opt/microsoft/msedge/msedge",
      "/usr/bin/microsoft-edge",
    ],
  },
  {
    name: "Chromium",
    aliases: ["chromium"],
    candidates: [
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ],
  },
  {
    name: "Vivaldi",
    aliases: ["vivaldi"],
    candidates: ["/Applications/Vivaldi.app/Contents/MacOS/Vivaldi", "/usr/bin/vivaldi"],
  },
  {
    name: "Arc",
    aliases: ["arc"],
    candidates: ["/Applications/Arc.app/Contents/MacOS/Arc"],
  },
];

const WIN_PATHS: Record<string, { dir: string; bin: string }[]> = {
  "Google Chrome": [{ dir: "Google/Chrome/Application", bin: "chrome.exe" }],
  Brave: [{ dir: "BraveSoftware/Brave-Browser/Application", bin: "brave.exe" }],
  "Microsoft Edge": [{ dir: "Microsoft/Edge/Application", bin: "msedge.exe" }],
  Chromium: [{ dir: "Chromium/Application", bin: "chrome.exe" }],
  Vivaldi: [{ dir: "Vivaldi/Application", bin: "vivaldi.exe" }],
  Arc: [],
};

function browserBin(e: (typeof BROWSERS)[number]): string | undefined {
  const candidates =
    process.platform === "win32"
      ? (WIN_PATHS[e.name] ?? []).flatMap(({ dir, bin }) =>
          [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"]]
            .filter((d): d is string => !!d)
            .map((root) => join(root, dir, bin)),
        )
      : e.candidates;
  return candidates.find((p) => existsSync(p));
}

export function browserChoice(): { name: string; bin: string } | undefined {
  const env = process.env.API_ANYTHING_BROWSER?.trim();
  if (env) {
    if (env.includes("/") || env.includes("\\")) {
      return existsSync(env) ? { name: basename(env).replace(/\.(exe|app)$/i, ""), bin: env } : undefined;
    }
    const wanted = env
      .toLowerCase()
      .replace(/\.(exe|app)$/i, "")
      .replace(/[-_]/g, " ")
      .replace(/\s+/g, " ");
    const hit = BROWSERS.find((b) => b.aliases.includes(wanted));
    if (!hit) return undefined;
    const bin = browserBin(hit);
    return bin ? { name: hit.name, bin } : undefined;
  }
  for (const b of BROWSERS) {
    const bin = browserBin(b);
    if (bin) return { name: b.name, bin };
  }
  return undefined;
}

export const freshProfileDir = () => join(DATA_DIR, "fresh-profile");

export async function resetFreshProfile(): Promise<string> {
  const dir = freshProfileDir();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
  return dir;
}
