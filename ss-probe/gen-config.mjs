import { mkdirSync, writeFileSync } from "node:fs";
const host = process.env.SS_HOST;
const port = Number(process.env.SS_PORT || "0");
const method = process.env.SS_METHOD;
const password = process.env.SS_PASSWORD;
if (!host || !port || !method || !password) throw new Error("missing SS_HOST/SS_PORT/SS_METHOD/SS_PASSWORD");
const cfg = {
  log: { level: "warn" },
  inbounds: [{ type: "mixed", listen: "127.0.0.1", listen_port: 25345 }],
  outbounds: [{ type: "shadowsocks", tag: "ss", server: host, server_port: port, method, password }],
};
mkdirSync("/tmp/ss", { recursive: true });
writeFileSync("/tmp/ss/sing-box.json", JSON.stringify(cfg));
