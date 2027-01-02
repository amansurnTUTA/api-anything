import { createServer } from "node:http";
import http from "node:http";
import tls from "node:tls";

const PROXY = process.env.PROXY_URL || "http://127.0.0.1:25345";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

async function direct(url, timeoutMs = 10000) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await r.text();
    return { ok: r.ok, status: r.status, ms: Date.now() - t0, body: body.slice(0, 200) };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: `${e.message}${e.cause ? ` (${e.cause.message || e.cause})` : ""}` };
  }
}

function viaProxy(hostname, path, extraHeaders = "", timeoutMs = 15000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const proxy = new URL(PROXY);
    let done = false;
    const finish = (o) => { if (done) return; done = true; resolve({ ms: Date.now() - t0, ...o }); };
    const req = http.request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: `${hostname}:443`, timeout: timeoutMs });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); finish({ ok: false, error: `proxy connect ${res.statusCode}` }); return; }
      const ts = tls.connect({ socket, servername: hostname }, () => {
        ts.write(`GET ${path} HTTP/1.1\r\nHost: ${hostname}\r\nUser-Agent: ${UA}\r\nAccept: */*\r\nReferer: https://duck.ai/\r\n${extraHeaders}Connection: close\r\n\r\n`);
      });
      let first = true, status = 0, body = "";
      ts.on("data", (d) => {
        if (first) { first = false; const m = d.toString().split("\r\n")[0].match(/HTTP\/\d\.\d (\d+)/); status = m ? Number(m[1]) : 0; }
        if (body.length < 1200) body += d.toString();
      });
      const settle = () => finish({ ok: status > 0, status, body: body.slice(body.indexOf("\r\n\r\n") + 4, body.indexOf("\r\n\r\n") + 400) });
      ts.on("end", settle);
      ts.on("close", settle);
      ts.on("error", (e) => finish({ ok: status > 0, status, error: e.message }));
      setTimeout(() => { ts.destroy(); finish({ ok: false, status, error: "timeout" }); }, timeoutMs);
    });
    req.on("timeout", () => { req.destroy(); finish({ ok: false, error: "timeout" }); });
    req.on("error", (e) => finish({ ok: false, error: e.message }));
    req.end();
  });
}

const server = createServer(async (req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  const [directIp, proxyIp, duckStatus, duckRoot, duckAi] = await Promise.all([
    direct("https://api.ipify.org/"),
    viaProxy("api.ipify.org", "/"),
    viaProxy("duckduckgo.com", "/duckchat/v1/status", "X-VQD-Accept: 1\r\n"),
    viaProxy("duckduckgo.com", "/"),
    viaProxy("duck.ai", "/"),
  ]);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ region: process.env.RENDER_REGION || null, directIp, proxyIp, duckStatus, duckRoot, duckAi }, null, 2));
});
server.listen(process.env.PORT || 10000, "0.0.0.0", () => console.log("ss probe listening"));
