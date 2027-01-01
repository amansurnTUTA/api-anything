import { existsSync, readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { resolveFetch } from "./transport.js";
import { CHAT_STATE_PATH, COOKIE_PATH } from "./config.js";

const base = (process.env.DUCK_BASE || "https://duck.ai").replace(/\/+$/, "");
process.env.API_ANYTHING_TLS = process.env.API_ANYTHING_TLS || "TLS_CHROME_122";
const UA =
  process.env.DUCK_UA ??
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
const ultra = resolveFetch(true);
const cookieHeader = () => {
  try {
    if (!existsSync(COOKIE_PATH)) return "";
    const cs = JSON.parse(readFileSync(COOKIE_PATH, "utf8")) as { name: string; value: string }[];
    return cs.map((c) => `${c.name}=${c.value}`).join("; ");
  } catch {
    return "";
  }
};

export type Cookie = { name: string; value: string };
export type ChatState = { conversationId?: string; journeyId?: string };
export type ChatOptions = {
  cookies?: Cookie[];
  cookieHeader?: string;
  chatState?: ChatState;
  onChatState?: (state: ChatState) => void;
};
const CHAT_STATE = CHAT_STATE_PATH;
const loadChatState = (): ChatState => {
  try {
    if (!existsSync(CHAT_STATE)) return {};
    return JSON.parse(readFileSync(CHAT_STATE, "utf8")) as ChatState;
  } catch {
    return {};
  }
};
const saveChatState = (s: ChatState) => writeFileSync(CHAT_STATE, JSON.stringify(s, null, 2));

export function evalChallenge(js: string) {
  class NodeList {
    length: number;
    constructor(length = 0) {
      this.length = length;
    }
  }
  class Element {
    tagName = "div";
    childNodes: unknown[] = [];
    children: Element[] = [];
    getAttribute(_name: string): string | null {
      return null;
    }
  }
  const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
  const CLOSES_P = new Set(["address", "article", "aside", "blockquote", "div", "dl", "fieldset", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "main", "nav", "ol", "p", "pre", "section", "table", "ul"]);
  const serializeNode = (n: unknown): string => {
    if (typeof n === "string") return n.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    if (!(n instanceof Element)) return "";
    const tag = n.tagName;
    if (VOID.has(tag)) return `<${tag}>`;
    return `<${tag}>${n.childNodes.map(serializeNode).join("")}</${tag}>`;
  };
  const parseHtml = (root: Element, html: string) => {
    root.childNodes = [];
    root.children = [];
    const stack: Element[] = [root];
    const top = () => stack[stack.length - 1];
    const closeTo = (tag: string) => {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === tag) {
          stack.length = i;
          return true;
        }
      }
      return false;
    };
    const hasPInScope = () => stack.some((e, i) => i > 0 && e.tagName === "p");
    const re = /<!--[\s\S]*?-->|<\/?[a-zA-Z][^>]*>?|[^<]+/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) {
      const tok = m[0];
      if (tok.startsWith("<!--")) continue;
      if (tok.startsWith("</")) {
        const tag = tok.slice(2).match(/^[a-zA-Z0-9-]+/)?.[0]?.toLowerCase();
        if (!tag) continue;
        if (tag === "p") {
          if (!closeTo("p")) {
            if (hasPInScope()) continue;
            const p = new HTMLElement("p");
            top().childNodes.push(p);
            top().children.push(p);
          }
        } else {
          closeTo(tag);
        }
      } else if (tok.startsWith("<")) {
        const tag = tok.slice(1).match(/^[a-zA-Z0-9-]+/)?.[0]?.toLowerCase();
        if (!tag) continue;
        if (CLOSES_P.has(tag) && hasPInScope()) closeTo("p");
        const el = new HTMLElement(tag);
        if (tag === "iframe") Object.assign(el, makeIframe());
        top().childNodes.push(el);
        top().children.push(el);
        if (!VOID.has(tag) && !tok.endsWith("/>")) stack.push(el);
      } else {
        top().childNodes.push(tok);
      }
    }
  };
  let jsaFrame: HTMLIFrameElement | undefined;
  const makeIframeContent = () => {
    const meta = {
      getAttribute: (name: string) => (name === "content" ? "default-src 'none'; script-src 'unsafe-inline';" : null),
    };
    const q = (sel: string) => (sel.includes("Content-Security-Policy") ? meta : null);
    const win: Record<string, unknown> = { querySelector: q };
    return { win, doc: { querySelector: q, defaultView: win } };
  };
  const makeJsaFrame = () => {
    const frame = new HTMLIFrameElement("iframe");
    const { win, doc } = makeIframeContent();
    Object.assign(frame, { contentWindow: win, contentDocument: doc, srcdoc: "" });
    frame.getAttribute = (name: string) => {
      if (name === "id") return "jsa";
      if (name === "sandbox") return "allow-scripts allow-same-origin";
      if (name === "style") return "position: absolute; left: -9999px; top: -9999px;";
      if (name === "srcdoc") return '<!DOCTYPE html>\n<html>\n<head>\n<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\';">\n</head>\n<body></body>\n</html>';
      return null;
    };
    return frame;
  };
  const makeIframe = () => {
    const { win, doc } = makeIframeContent();
    return { contentWindow: win, contentDocument: doc };
  };
  class HTMLElement extends Element {
    sequential = 0;
    srcdoc = "";
    style = { cssText: "" };
    offsetWidth = 8;
    offsetHeight = 18;
    scrollWidth = 8;
    scrollHeight = 18;
    constructor(tag = "div") {
      super();
      this.tagName = tag;
    }
    get innerHTML() {
      return this.childNodes.map(serializeNode).join("");
    }
    set innerHTML(v: string) {
      parseHtml(this, v);
    }
    get textContent() {
      return this.childNodes.map((n) => (typeof n === "string" ? n : n instanceof HTMLElement ? n.textContent : "")).join("");
    }
    set textContent(v: string) {
      this.childNodes = v ? [v] : [];
      this.children = [];
    }
    appendChild(el: Element) {
      this.childNodes.push(el);
      if (el instanceof Element) this.children.push(el);
      return el;
    }
    removeChild(el: Element) {
      const i = this.childNodes.indexOf(el);
      if (i >= 0) this.childNodes.splice(i, 1);
      const j = this.children.indexOf(el);
      if (j >= 0) this.children.splice(j, 1);
      return el;
    }
    querySelectorAll(_sel: string) {
      const count = this.children.reduce((n, c) => n + 1 + c.querySelectorAll("*").length, 0);
      return new NodeList(count);
    }
    querySelector(sel: string) {
      if (sel === "#jsa") return (jsaFrame ??= makeJsaFrame());
      return null;
    }
    getBoundingClientRect() {
      return { width: 8, height: 18, top: 0, left: 0, right: 8, bottom: 18 };
    }
  }
  class HTMLDivElement extends HTMLElement {}
  class HTMLIFrameElement extends HTMLElement {}
  const makeEl = (tag: string) => {
    if (tag === "div") return new HTMLDivElement("div");
    if (tag === "iframe") return new HTMLIFrameElement("iframe");
    return new HTMLElement(tag);
  };
  const body = new HTMLElement("body");
  const getComputedStyle = () => ({ getPropertyValue: () => "inline-block" });
  const documentObj = {
    body,
    createElement: makeEl,
    querySelector: (sel: string) => (sel === "#jsa" ? (jsaFrame ??= makeJsaFrame()) : null),
    querySelectorAll: () => new NodeList(0),
  };

  const sandbox: Record<string, unknown> = {
    navigator: { userAgent: UA, webdriver: false, languages: ["en-US", "en"] },
    document: documentObj,
    location: { origin: base, href: `${base}/` },
    console,
    setTimeout,
    parseInt,
    getComputedStyle,
    NodeList,
    Element,
    HTMLElement,
    HTMLDivElement,
    HTMLIFrameElement,
    __DDG_BE_VERSION__: "serp_20261228_112135_ET",
    __DDG_FE_VERSION__: "serp_20261228_112135_ET",
    __DDG_FE_CHAT_HASH__: "e6715a1545fd4ffb36d4d9d6f29d3e9a849867f6",
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;
  sandbox.parent = sandbox;
  Object.defineProperty(sandbox, Symbol.toStringTag, { value: "Window" });
  const ctx = vm.createContext(sandbox);
  return vm.runInContext(js, ctx, { timeout: 5000 });
}
const HTML_TIMEOUT_MS = Number(process.env.DUCK_HTML_TIMEOUT_MS || 20000);
const STATUS_TIMEOUT_MS = Number(process.env.DUCK_STATUS_TIMEOUT_MS || 20000);
const CHAT_TIMEOUT_MS = Number(process.env.DUCK_CHAT_TIMEOUT_MS || 180000);

async function challenge(cookie: string) {
  const htmlRes = await fetch(`${base}/`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(HTML_TIMEOUT_MS) });
  if (!htmlRes.ok) throw new Error(`duck.ai html: ${htmlRes.status}`);
  const html = await htmlRes.text();
  const verTag = html.match(/data-version-tag="([^"]+)"/)?.[1] ?? "dev";
  const verSha = html.match(/data-version-sha="([^"]+)"/)?.[1] ?? "hash";
  const fe = `${verTag}-${verSha}`;
  if (process.env.DUCK_DEBUG) console.log("DEBUG fe", fe);

  const st = await ultra(`${base}/duckchat/v1/status`, {
    headers: {
      "user-agent": UA,
      accept: "*/*",
      "accept-language": "en-US,en;q=0.9",
      referer: `${base}/`,
      "x-vqd-accept": "1",
      "cache-control": "no-store",
      ...(cookie ? { cookie } : {}),
    },
    signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
  });
  const tok = st.headers.get("x-vqd-hash-1") ?? "";
  if (!tok) {
    const body = await st.text().catch(() => "");
    throw new Error(`no challenge: ${st.status} ${body.replace(/\s+/g, " ").slice(0, 240)}`);
  }
  const js = Buffer.from(tok.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  if (process.env.DUCK_DEBUG) writeFileSync(".tmp/duck/challenge-last.js", js);
  const t0 = Date.now();
  const obj = (await evalChallenge(js)) as {
    server_hashes: string[];
    client_hashes: string[];
    signals: Record<string, unknown>;
    meta: Record<string, unknown>;
  };
  const duration = String(Date.now() - t0);
  if (process.env.DUCK_DEBUG) console.log("DEBUG raw", JSON.stringify(obj.client_hashes), "meta", JSON.stringify(obj.meta));
  const hash = async (s: string) =>
    webcrypto.subtle
      .digest("SHA-256", new TextEncoder().encode(s))
      .then((d) => Buffer.from(d).toString("base64"));
  obj.client_hashes = await Promise.all(obj.client_hashes.map(hash));
  obj.meta = {
    ...obj.meta,
    origin: base,
    stack: "Error\n    at c (https://duck.ai/dist/duckai-dist/entry.js:2:1)",
    duration,
  };
  const solved = Buffer.from(JSON.stringify(obj)).toString("base64url");
  if (process.env.DUCK_DEBUG) console.log("DEBUG solved", solved.length, JSON.stringify(obj));

  const kp = (await webcrypto.subtle.generateKey(
    { name: "RSA-OAEP", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["encrypt", "decrypt"],
  )) as CryptoKeyPair;
  const jwk = await webcrypto.subtle.exportKey("jwk", kp.publicKey);
  return { fe, solved, jwk };
}

export type ImageInput = { mime: string; dataUrl: string };

export type ChatRequest = {
  text: string;
  image?: ImageInput;
  generate?: boolean;
};

export type ChatResult = {
  status: number;
  raw: string;
  answer: string;
  image?: { mime: string; base64: string };
};

export async function duckChat(req: ChatRequest, opts: ChatOptions = {}): Promise<ChatResult> {
  const cookie = opts.cookieHeader ?? (opts.cookies ? opts.cookies.map((c) => `${c.name}=${c.value}`).join("; ") : cookieHeader());
  const { fe, solved, jwk } = await challenge(cookie);
  const chatState = opts.chatState ?? loadChatState();
  const conversationId = chatState.conversationId ?? webcrypto.randomUUID();
  const journeyId = chatState.journeyId ?? webcrypto.randomUUID().replace(/-/g, "");
  const nextState = { conversationId, journeyId };
  if (opts.chatState) {
    opts.chatState.conversationId = conversationId;
    opts.chatState.journeyId = journeyId;
  }
  if (opts.onChatState) opts.onChatState(nextState);
  else if (!opts.chatState) saveChatState(nextState);
  const content: unknown[] = [{ type: "text", text: req.text }];
  if (req.image) content.push({ type: "image", mimeType: req.image.mime, image: req.image.dataUrl });
  const body: Record<string, unknown> = {
    model: "gpt-6-luna",
    messages: [{ role: "user", content }],
    canUseTools: true,
    reasoningEffort: "none",
    canUseApproxLocation: null,
    canDelegateImageGeneration: null,
    replySuggestionsVersion: 1,
    canShowGreeting: false,
    durableStream: {
      messageId: webcrypto.randomUUID(),
      conversationId,
      publicKey: { alg: "RSA-OAEP-256", e: jwk.e, ext: true, key_ops: ["encrypt"], kty: "RSA", n: jwk.n, use: "enc" },
    },
  };
  if (req.generate) body.metadata = { toolChoice: { GenerateImage: true } };

  const r = await ultra(`${base}/duckchat/v1/chat`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
      "user-agent": UA,
      referer: `${base}/`,
      origin: base,
      "accept-language": "en-US,en;q=0.9",
      "x-vqd-hash-1": solved,
      "x-fe-version": fe,
      "x-fe-signals": "{}",
      "x-ddg-journey-id": journeyId,
      "x-duckai-continuation": "resubmit-context",
      "x-duckai-tool-approval": "web-search",
      "x-duckai-consent-purposes": "user-location,image-generation,web-search,url-fetch",
      "x-duckai-response-id": webcrypto.randomUUID(),
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
  });
  const raw = await r.text();
  let answer = "";
  let image: { mime: string; base64: string } | undefined;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const d = line.slice(6).trim();
    if (d === "[DONE]" || d.startsWith("[")) continue;
    try {
      const j = JSON.parse(d);
      if (j.role === "assistant" && typeof j.message === "string") answer += j.message;
      const scan = (v: unknown, depth = 0): void => {
        if (depth > 6 || v == null) return;
        if (typeof v === "string") {
          const m = v.match(/^data:image\/(\w+);base64,(.+)$/s);
          if (m && !image) image = { mime: m[1] === "jpeg" ? "jpg" : m[1], base64: m[2] };
        } else if (Array.isArray(v)) {
          for (const x of v) scan(x, depth + 1);
        } else if (typeof v === "object") {
          const o = v as Record<string, unknown>;
          if (typeof o.b64Image === "string" && typeof o.format === "string" && (!image || o.status === "success" || image.base64.length < o.b64Image.length)) {
            image = { mime: o.format === "jpeg" ? "jpg" : String(o.format), base64: o.b64Image };
          }
          for (const x of Object.values(o)) scan(x, depth + 1);
        }
      };
      scan(j);
    } catch {}
  }
  return { status: r.status, raw, answer, image };
}
