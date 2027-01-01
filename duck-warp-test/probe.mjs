import { createServer } from "node:http";
import http from "node:http";
import tls from "node:tls";

const REGION = process.env.RENDER_REGION || process.env.RENDER_INSTANCE_ID || "unknown";
const PROXY = process.env.PROXY_URL || "http://127.0.0.1:25345";

async function direct(url, timeoutMs = 8000) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await r.text();
    return { ok: r.ok, status: r.status, ms: Date.now() - t0, body: body.slice(0, 120) };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: `${e.message}${e.cause ? ` (${e.cause.message || e.cause})` : ""}` };
  }
}

function viaProxy(targetUrl, timeoutMs = 12000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const target = new URL(targetUrl);
    const proxy = new URL(PROXY);
    let done = false;
    const finish = (o) => {
      if (done) return;
      done = true;
      resolve({ ms: Date.now() - t0, ...o });
    };
    const req = http.request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: `${target.hostname}:443`, timeout: timeoutMs });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish({ ok: false, error: `proxy connect ${res.statusCode}` });
        return;
      }
      const ts = tls.connect({ socket, servername: target.hostname }, () => {
        ts.write(`GET ${target.pathname}${target.search} HTTP/1.1\r\nHost: ${target.host}\r\nUser-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36\r\nConnection: close\r\n\r\n`);
      });
      let first = true;
      let status = 0;
      let body = "";
      ts.on("data", (d) => {
        if (first) {
          first = false;
          const m = d.toString().split("\r\n")[0].match(/HTTP\/\d\.\d (\d+)/);
          status = m ? Number(m[1]) : 0;
        }
        if (body.length < 600) body += d.toString();
      });
      const settle = () => finish({ ok: status > 0 && status < 500, status, body: body.slice(body.indexOf("\r\n\r\n") + 4, body.indexOf("\r\n\r\n") + 304) });
      ts.on("end", settle);
      ts.on("close", settle);
      ts.on("error", (e) => finish({ ok: status > 0 && status < 500, status, error: e.message }));
      setTimeout(() => {
        ts.destroy();
        finish({ ok: false, status, error: "timeout" });
      }, timeoutMs);
    });
    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, error: "timeout" });
    });
    req.on("error", (e) => finish({ ok: false, error: e.message }));
    req.end();
  });
}

async function concurrencyTest(n) {
  const t0 = Date.now();
  const results = await Promise.all(Array.from({ length: n }, () => viaProxy("https://duckduckgo.com/duckchat/v1/status")));
  return {
    n,
    totalMs: Date.now() - t0,
    ok: results.filter((r) => r.ok).length,
    statuses: results.map((r) => r.status ?? r.error),
    maxMs: Math.max(...results.map((r) => r.ms)),
  };
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", "http://localhost");
  const n = Math.min(Math.max(Number(u.searchParams.get("n") || 8), 1), 30);
  const [directIp, proxyIp, proxyDuck, proxyDdg, stress, directDdg] = await Promise.all([
    direct("https://api.ipify.org/?format=json"),
    viaProxy("https://api.ipify.org/?format=json"),
    viaProxy("https://duck.ai/"),
    viaProxy("https://duckduckgo.com/duckchat/v1/status"),
    concurrencyTest(n),
    direct("https://duckduckgo.com/duckchat/v1/status"),
  ]);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ region: REGION, directIp, proxyIp, proxyDuck, proxyDdg, directDdg, stress }, null, 2));
});
server.listen(process.env.PORT || 10000, "0.0.0.0", () => console.log("warp probe listening"));
