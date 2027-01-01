import { createServer } from "node:http";
import { lookup } from "node:dns/promises";

const REGION = process.env.RENDER_REGION || process.env.RENDER_INSTANCE_ID || "unknown";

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

const server = createServer(async (req, res) => {
  const [ip, duck, ddg] = await Promise.all([
    probe("https://api.ipify.org/?format=json"),
    probe("https://duck.ai/"),
    probe("https://duckduckgo.com/duckchat/v1/status"),
  ]);
  const ddgBody = ddg.body;
  delete ddg.body;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ region: REGION, ip, duck: { ...duck, body: (duck.body || "").slice(0, 60) }, ddg: { ...ddg, body: ddgBody || "" } }));
});
server.listen(process.env.PORT || 10000, "0.0.0.0", () => console.log("probe listening on", process.env.PORT || 10000));
