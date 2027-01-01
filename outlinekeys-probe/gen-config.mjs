import { writeFileSync } from "node:fs";
const servers = [
  {host:"178.83.209.108",port:19999,method:"aes-256-gcm",pw:"ZRpgbBeGxtENIXgvhpZBKz9GnWRs2Dycx9O+a2iwN4=",label:"CH-1"},
  {host:"178.83.209.18",port:19999,method:"aes-256-gcm",pw:"ZRpgbBeGxtENIXgvhpZBKz9GnWRs2Dycx9O+a2iwN4=",label:"CH-2"},
  {host:"84.75.165.9",port:19999,method:"aes-256-gcm",pw:"ZRpgbBeGxtENIXgvhpZBKz9GnWRs2Dycx9O+a2iwN4=",label:"DE"},
  {host:"202.50.253.11",port:19999,method:"aes-256-gcm",pw:"ZRpgbBeGxtENIXgvhpZBKz9GnWRs2Dycx9O+a2iwN4=",label:"HK"},
  {host:"169.197.141.84",port:443,method:"chacha20-ietf-poly1305",pw:"TyWiy6paiFUX",label:"US"},
];
const cfg = {
  log:{level:"warn"},
  inbounds:[{type:"mixed",listen:"127.0.0.1",listen_port:25345}],
  outbounds:servers.map(s=>({type:"shadowsocks",tag:s.label,server:s.host,server_port:s.port,method:s.method,password:s.pw})),
  route:{rules:[{outbound:"CH-1"}]}
};
writeFileSync("/tmp/ok/sing-box.json",JSON.stringify(cfg));
