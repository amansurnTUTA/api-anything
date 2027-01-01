import { writeFileSync } from "node:fs";
const html = await (await fetch("https://www.vpnbook.com/freevpn/outline-vpn", { headers: { "user-agent": "Mozilla/5.0" } })).text();
const want = process.env.SS_SERVER || "pl134.vpnbook.com";
const re = new RegExp(`ss://([A-Za-z0-9+/=]+)@(${want.replace(/\./g, "\\.")}):(\\d+)`);
const m = html.match(re);
if (!m) {
  console.error("no outline key found for", want);
  process.exit(1);
}
const decoded = Buffer.from(m[1], "base64").toString("utf8");
const i = decoded.indexOf(":");
const cfg = {
  log: { level: "warn" },
  inbounds: [{ type: "mixed", listen: "127.0.0.1", listen_port: 25345 }],
  outbounds: [{ type: "shadowsocks", tag: "ss", server: m[2], server_port: Number(m[3]), method: decoded.slice(0, i), password: decoded.slice(i + 1) }],
};
writeFileSync("/tmp/ss/sing-box.json", JSON.stringify(cfg));
console.log("outline config for", m[2]);
