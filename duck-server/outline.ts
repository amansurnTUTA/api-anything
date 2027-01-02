import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { connect } from "node:net";

const PAGE = "https://www.vpnbook.com/freevpn/outline-vpn";
const PREFERRED = (process.env.DUCK_OUTLINE_SERVERS || "pl140.vpnbook.com,ca225.vpnbook.com,pl134.vpnbook.com")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const PORT = Number(process.env.DUCK_PROXY_PORT || 25345);
const PROXY_URL = `http://127.0.0.1:${PORT}`;
const CONFIG_PATH = "/tmp/duck-outline.json";
const SING_BOX = process.env.DUCK_SING_BOX || "/usr/local/bin/sing-box";
const REFRESH_MS = Number(process.env.DUCK_OUTLINE_REFRESH_MS || 6 * 60 * 60 * 1000);
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

type Key = { host: string; port: number; method: string; password: string };
type Status = { enabled: boolean; active: boolean; server?: string; error?: string };

let child: ChildProcess | undefined;
let current: Key | undefined;
let keys: Key[] = [];
let keyIndex = 0;
const status: Status = { enabled: false, active: false };

async function fetchKeys(): Promise<Key[]> {
  const res = await fetch(PAGE, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`vpnbook outline page: ${res.status}`);
  const html = await res.text();
  const found: Key[] = [];
  for (const m of html.matchAll(/ss:\/\/([A-Za-z0-9+/=]+)@([A-Za-z0-9.-]+):(\d+)/g)) {
    try {
      const decoded = Buffer.from(m[1], "base64").toString("utf8");
      const i = decoded.indexOf(":");
      if (i <= 0) continue;
      found.push({ host: m[2], port: Number(m[3]), method: decoded.slice(0, i), password: decoded.slice(i + 1) });
    } catch {}
  }
  const ordered: Key[] = [];
  for (const host of PREFERRED) {
    const k = found.find((x) => x.host === host);
    if (k) ordered.push(k);
  }
  for (const k of found) if (!ordered.some((x) => x.host === k.host)) ordered.push(k);
  if (ordered.length === 0) throw new Error("no outline key on page");
  return ordered;
}

function waitPort(port: number, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + ms;
    const attempt = () => {
      const sock = connect(port, "127.0.0.1");
      sock.once("connect", () => {
        sock.destroy();
        resolve();
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() > deadline) reject(new Error(`proxy port ${port} not ready`));
        else setTimeout(attempt, 250);
      });
    };
    attempt();
  });
}

function customKey(): Key | undefined {
  const host = process.env.DUCK_CUSTOM_SS_HOST;
  const port = Number(process.env.DUCK_CUSTOM_SS_PORT);
  const method = process.env.DUCK_CUSTOM_SS_METHOD;
  const password = process.env.DUCK_CUSTOM_SS_PASSWORD;
  if (!host || !port || !method || !password) return undefined;
  return { host, port, method, password };
}

async function startSingBox(key: Key) {
  child?.kill();
  child = undefined;
  current = undefined;
  const cfg = {
    log: { level: "warn" },
    inbounds: [{ type: "mixed", listen: "127.0.0.1", listen_port: PORT }],
    outbounds: [
      {
        type: "shadowsocks",
        tag: "ss",
        server: key.host,
        server_port: key.port,
        method: key.method,
        password: key.password,
      },
    ],
  };
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg));
  const p = spawn(SING_BOX, ["run", "-c", CONFIG_PATH], { stdio: ["ignore", "ignore", "pipe"] });
  child = p;
  p.stderr?.on("data", (d: Buffer) => {
    const line = d.toString().trim();
    if (line) console.log(new Date().toISOString(), `[outline] ${line.slice(0, 240)}`);
  });
  p.on("exit", (code) => {
    if (child === p) {
      child = undefined;
      status.active = false;
      console.log(new Date().toISOString(), `[outline] sing-box exited ${code}`);
      if (status.enabled) setTimeout(() => void refresh("exit"), 1500).unref();
    }
  });
  await waitPort(PORT, 8000);
  current = key;
  status.active = true;
  status.server = key.host;
  status.error = undefined;
  process.env.API_ANYTHING_PROXY = PROXY_URL;
}

let refreshing: Promise<void> | undefined;
function refresh(reason: string, force = false): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      if (keys.length === 0) keys = await fetchKeys();
      const key = keys[keyIndex % keys.length];
      if (!force && child && current && key.host === current.host && key.password === current.password) return;
      console.log(new Date().toISOString(), `[outline] starting ${key.host} (${reason})`);
      await startSingBox(key);
    } catch (e) {
      status.active = false;
      status.error = e instanceof Error ? e.message : String(e);
      console.log(new Date().toISOString(), `[outline] refresh failed: ${status.error}`);
    } finally {
      refreshing = undefined;
    }
  })();
  return refreshing;
}

export async function rotateOutlineProxy(reason: string): Promise<void> {
  if (!status.enabled || !status.active) return;
  keyIndex = (keyIndex + 1) % Math.max(keys.length, 1);
  await refresh(reason, true);
}

export async function startOutlineProxy(): Promise<void> {
  if (process.env.DUCK_EGRESS !== "outline") {
    status.enabled = false;
    return;
  }
  status.enabled = true;
  const custom = customKey();
  if (custom) {
    keys = [custom];
    keyIndex = 0;
    await refresh("custom");
    if (status.active) console.log(new Date().toISOString(), `[outline] egress via custom ${custom.host} ${PROXY_URL}`);
    else console.log(new Date().toISOString(), `[outline] custom unavailable, using direct egress (${status.error})`);
    return;
  }
  await refresh("start");
  if (status.active) {
    console.log(new Date().toISOString(), `[outline] egress via ${current?.host} ${PROXY_URL}`);
    const timer = setInterval(() => {
      if (status.enabled) {
        void fetchKeys()
          .then((fresh) => {
            const next = fresh[keyIndex % fresh.length];
            const old = keys[keyIndex % keys.length];
            keys = fresh;
            if (!old || next.password !== old.password || next.host !== old.host) void refresh("periodic", true);
          })
          .catch((e) => console.log(new Date().toISOString(), `[outline] key refresh failed: ${e.message}`));
      }
    }, REFRESH_MS);
    timer.unref();
  } else {
    console.log(new Date().toISOString(), `[outline] unavailable, using direct egress (${status.error})`);
  }
}

export function outlineStatus(): Status {
  return { ...status };
}
