import { createServer } from "node:http";
import http from "node:http";
import tls from "node:tls";

const PROXY = process.env.PROXY_URL || "http://127.0.0.1:25345";
const TARGETS = [
  {label:"CH-1",host:"178.83.209.108",port:19999},
  {label:"CH-2",host:"178.83.209.18",port:19999},
  {label:"DE",host:"84.75.165.9",port:19999},
  {label:"HK",host:"202.50.253.11",port:19999},
  {label:"US",host:"169.197.141.84",port:443},
];

function viaProxy(targetUrl, outboundTag, timeoutMs=15000) {
  return new Promise((resolve)=>{
    const t0=Date.now();
    const target=new URL(targetUrl);
    const proxy=new URL(PROXY);
    let done=false;
    const finish=(o)=>{if(done)return;done=true;resolve({ms:Date.now()-t0,outbound:outboundTag,...o});};
    const req=http.request({host:proxy.hostname,port:proxy.port,method:"CONNECT",path:`${target.hostname}:443`,timeout:timeoutMs});
    req.on("connect",(res,socket)=>{
      if(res.statusCode!==200){socket.destroy();finish({ok:false,error:`proxy connect ${res.statusCode}`});return;}
      const ts=tls.connect({socket,servername:target.hostname},()=>{
        ts.write(`GET ${target.pathname}${target.search} HTTP/1.1\r\nHost: ${target.host}\r\nUser-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36\r\nAccept: */*\r\nX-VQD-Accept: 1\r\nReferer: https://duck.ai/\r\nConnection: close\r\n\r\n`);
      });
      let first=true,status=0,body="";
      ts.on("data",d=>{if(first){first=false;const m=d.toString().split("\r\n")[0].match(/HTTP\/\d\.\d (\d+)/);status=m?Number(m[1]):0;}if(body.length<600)body+=d.toString();});
      const settle=()=>finish({ok:status>0&&status<500,status,body:body.slice(body.indexOf("\r\n\r\n")+4,body.indexOf("\r\n\r\n")+200)});
      ts.on("end",settle);ts.on("close",settle);
      ts.on("error",e=>finish({ok:status>0&&status<500,status,error:e.message}));
      setTimeout(()=>{ts.destroy();finish({ok:false,status,error:"timeout"});},timeoutMs);
    });
    req.on("timeout",()=>{req.destroy();finish({ok:false,error:"timeout"});});
    req.on("error",e=>finish({ok:false,error:e.message}));
    req.end();
  });
}

async function testAll() {
  const results=[];
  for(const t of TARGETS){
    const r=await viaProxy("https://duckduckgo.com/duckchat/v1/status",t.label);
    results.push({label:t.label,...r});
  }
  return results;
}

const server=createServer(async(req,res)=>{
  if(req.method==="GET"&&req.url==="/"){
    const results=await testAll();
    res.writeHead(200,{"content-type":"application/json"});
    res.end(JSON.stringify({results},null,2));
  }else if(req.method==="GET"&&req.url==="/health"){
    res.writeHead(200,{"content-type":"application/json"});
    res.end(JSON.stringify({ok:true}));
  }else{res.writeHead(404);res.end();}
});
server.listen(process.env.PORT||10000,"0.0.0.0",()=>console.log("outlinekeys probe listening"));
