import { appendFileSync, readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";

const HOSTS_FILE = "/etc/hosts";
const SEEDS = ["20.204.244.192"];
const pinned: Record<string, string> = {};

function probeIp(host: string, ip: string, timeoutMs = 8000): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpsRequest(
      {
        host,
        servername: host,
        path: "/",
        timeout: timeoutMs,
        lookup: ((_h: string, o: { all?: boolean }, cb: (e: null, a: unknown, f?: number) => void) => {
          if (o && o.all) cb(null, [{ address: ip, family: 4 }]);
          else cb(null, ip, 4);
        }) as never,
      },
      (r) => {
        r.resume();
        resolve((r.statusCode ?? 0) > 0 && (r.statusCode ?? 0) < 500);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(false));
    req.end();
  });
}

async function doh(name: string): Promise<string[]> {
  const urls = [
    `https://cloudflare-dns.com/dns-query?name=${name}&type=A`,
    `https://dns.google/resolve?name=${name}&type=A`,
  ];
  const results = await Promise.all(
    urls.map(async (url) => {
      try {
        const r = await fetch(url, {
          headers: { accept: "application/dns-json" },
          signal: AbortSignal.timeout(6000),
        });
        const j = (await r.json()) as { Answer?: Array<{ type: number; data: string }> };
        return (j.Answer ?? []).filter((a) => a.type === 1).map((a) => a.data);
      } catch {
        return [];
      }
    }),
  );
  return results.flat();
}

function alreadyPinned(contents: string, host: string): string | undefined {
  for (const line of contents.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts.slice(1).includes(host) && /^\d+\.\d+\.\d+\.\d+$/.test(parts[0])) return parts[0];
  }
  return undefined;
}

export async function pinDuckHosts(): Promise<void> {
  if (process.env.DUCK_DNS_PIN === "0") return;
  if (process.env.DUCK_DNS_PIN !== "1" && process.env.RENDER !== "true") return;
  let contents = "";
  try {
    contents = readFileSync(HOSTS_FILE, "utf8");
  } catch {
    return;
  }
  const forced = process.env.DUCK_PIN_IP;
  for (const host of ["duck.ai", "duckduckgo.com"]) {
    const existing = alreadyPinned(contents, host);
    if (existing) {
      pinned[host] = existing;
      continue;
    }
    const candidates = [
      ...new Set([...(forced ? [forced] : []), ...(await doh(host)), ...SEEDS]),
    ];
    for (const ip of candidates) {
      if (await probeIp(host, ip)) {
        appendFileSync(HOSTS_FILE, `\n${ip} ${host}\n`);
        contents += `\n${ip} ${host}\n`;
        pinned[host] = ip;
        console.log(new Date().toISOString(), `[dns] pinned ${host} -> ${ip}`);
        break;
      }
    }
    if (!pinned[host]) console.error(new Date().toISOString(), `[dns] no working ip for ${host} (tried ${candidates.join(", ")})`);
  }
}

export const pinnedStatus = () => ({ ...pinned });
