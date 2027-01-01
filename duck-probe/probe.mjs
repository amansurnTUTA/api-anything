import { createServer } from "node:http";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";

const REGION = process.env.RENDER_REGION || process.env.RENDER_INSTANCE_ID || "unknown";
const CANDIDATE_IPS = ["20.204.244.192", "20.43.161.105", "52.250.42.157"];

async function probe(url, timeoutMs = 8000) {
  const t0 = Date.now();
  try {
    const host = new URL(url).hostname;
    const dns = await lookup(host, { all: true }).catch((e) => e.message);
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await r.text();
    return { ok: r.ok, status: r.status, ms: Date.now() - t0, dns, body: body.slice(0, 120) };
  } catch (e) {
    const cause = e && e.cause ? ` (${e.cause.message || e.cause})` : "";
    return { ok: false, ms: Date.now() - t0, error: `${e.message}${cause}` };
  }
}

function pinned(host, ip, path = "/", timeoutMs = 8000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const req = httpsRequest(
      {
        host,
        servername: host,
        path,
        timeout: timeoutMs,
        lookup: (_h, o, cb) => {
          if (o && o.all) cb(null, [{ address: ip, family: 4 }]);
          else cb(null, ip, 4);
        },
      },
      (r) => {
        r.resume();
        resolve({ ip, status: r.statusCode, ms: Date.now() - t0 });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ ip, ms: Date.now() - t0, error: e.message }));
    req.end();
  });
}

const server = createServer(async (req, res) => {
  const [ip, duck, ddg, pins] = await Promise.all([
    probe("https://api.ipify.org/?format=json"),
    probe("https://duck.ai/"),
    probe("https://duckduckgo.com/duckchat/v1/status"),
    Promise.all(CANDIDATE_IPS.map((candidate) => pinned("duck.ai", candidate))),
  ]);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ region: REGION, ip, duck, ddg, pins }));
});
server.listen(process.env.PORT || 10000, "0.0.0.0", () => console.log("probe listening"));
