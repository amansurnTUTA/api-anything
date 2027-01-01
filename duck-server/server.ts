import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CookieManager } from "./cookie-manager.js";
import { pinDuckHosts, pinnedStatus } from "./dns-pin.js";
import { outlineStatus, rotateOutlineProxy, startOutlineProxy } from "./outline.js";
import { cleanupFile, saveUpload, toWebp } from "./media.js";
import { duckChat, type ChatResult, type ChatState } from "./ultra-client.js";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const CONCURRENCY = Math.max(1, Number(process.env.MAX_CONCURRENCY || 2));
const MAX_QUEUE = Math.max(0, Number(process.env.MAX_QUEUE || 50));
const MAX_ATTEMPTS = Math.max(1, Number(process.env.MAX_ATTEMPTS || 5));
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 30 * 1024 * 1024);
const MAX_PROMPT_CHARS = Number(process.env.MAX_PROMPT_CHARS || 4000);
const API_KEY = process.env.API_KEY || "";
const JOB_TTL_MS = Number(process.env.JOB_TTL_MS || 15 * 60 * 1000);

const cookieManager = new CookieManager({ headed: process.env.DUCK_HEADED === "1" });

const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);
const dnsReady = pinDuckHosts().catch((e) => log(`[dns] pin failed: ${errorText(e)}`));
const proxyReady = startOutlineProxy().catch((e) => log(`[outline] start failed: ${errorText(e)}`));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function errorText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = (e as Error & { cause?: unknown }).cause;
  const c = cause instanceof Error ? ` (${cause.message})` : cause ? ` (${String(cause)})` : "";
  return e.message + c;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

class QueueFullError extends Error {}

class JobQueue {
  private active = 0;
  private waiting: Array<() => void> = [];

  get activeCount() {
    return this.active;
  }
  get waitingCount() {
    return this.waiting.length;
  }
  hasCapacity() {
    return this.active < CONCURRENCY || this.waiting.length < MAX_QUEUE;
  }
  run<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.hasCapacity()) return Promise.reject(new QueueFullError("queue full"));
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const start = () => {
        this.active++;
        Promise.resolve()
          .then(fn)
          .then(resolvePromise, rejectPromise)
          .finally(() => {
            this.active--;
            const next = this.waiting.shift();
            if (next) next();
          });
      };
      if (this.active < CONCURRENCY && this.waiting.length === 0) start();
      else this.waiting.push(start);
    });
  }
}

class Mutex {
  private tail = Promise.resolve();
  async lock(): Promise<() => void> {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const prev = this.tail;
    this.tail = prev.then(() => gate);
    await prev;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      release();
    };
  }
}

type SessionEntry = { state: ChatState; mutex: Mutex };
const sessions = new Map<string, SessionEntry>();

function getSession(id: string): SessionEntry {
  let entry = sessions.get(id);
  if (!entry) {
    entry = { state: {}, mutex: new Mutex() };
    sessions.set(id, entry);
  }
  return entry;
}

type JobStatus = "queued" | "running" | "succeeded" | "failed";
type JobResult = { mime: string; base64: string; bytes: number; answer: string };
type Job = {
  id: string;
  status: JobStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  sessionId?: string;
  attempts?: number;
  result?: JobResult;
  error?: string;
};

const jobs = new Map<string, Job>();
const queue = new JobQueue();

let pauseUntil = 0;
async function waitGlobalGate() {
  const ms = pauseUntil - Date.now();
  if (ms > 0) await sleep(ms + Math.floor(Math.random() * 250));
}
function pauseGlobal(ms: number) {
  pauseUntil = Math.max(pauseUntil, Date.now() + ms);
}

setInterval(() => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.finishedAt && job.finishedAt < cutoff) jobs.delete(id);
  }
}, 60_000).unref();

function errorKind(status: number, raw: string) {
  if (raw.includes("ERR_BN_LIMIT")) return "ERR_BN_LIMIT";
  if (raw.includes("ERR_CHALLENGE")) return "ERR_CHALLENGE";
  if (status === 418) return "ERR_418";
  if (status === 429) return "ERR_RATE_LIMIT";
  if (status === 401 || status === 403) return "ERR_AUTH";
  if (status >= 500) return "ERR_SERVER";
  return `HTTP_${status}`;
}

async function executeEdit(job: Job, uploadPath: string, prompt: string, sessionId: string | undefined, freshChat: boolean) {
  let convertedPath: string | undefined;
  let release: (() => void) | undefined;
  let cookieRefreshes = 0;
  let challengeFailures = 0;
  let lastFailure = "no attempt made";
  let attempt = 0;

  const tryRefresh = async (reason: string) => {
    if (cookieRefreshes >= 3) {
      log(`[job ${job.id}] cookie refresh budget exhausted`);
      return false;
    }
    cookieRefreshes++;
    try {
      if (reason === "ERR_BN_LIMIT") await cookieManager.onBnLimit();
      else await cookieManager.refresh(reason);
      log(`[job ${job.id}] cookies refreshed (${reason})`);
      return true;
    } catch (e) {
      lastFailure = errorText(e);
      log(`[job ${job.id}] cookie refresh failed: ${lastFailure}`);
      return false;
    }
  };

  try {
    await dnsReady;
    await proxyReady;
    const webp = toWebp(uploadPath);
    if (webp.converted) convertedPath = webp.path;
    const bytes = readFileSync(webp.path);
    if (bytes.length === 0) throw new Error("converted input image is empty");
    const dataUrl = `data:${webp.mime};base64,${bytes.toString("base64")}`;

    let entry: SessionEntry | undefined;
    let chatState: ChatState = {};
    if (sessionId) {
      entry = getSession(sessionId);
      release = await entry.mutex.lock();
      if (freshChat) entry.state = {};
      chatState = entry.state;
    }

    while (attempt < MAX_ATTEMPTS) {
      await waitGlobalGate();
      attempt++;
      job.attempts = attempt;
      const t0 = Date.now();

      // Experiment cookies are optional; chat works without them, so never fail a job
      // because a browser capture is unavailable on a cold free instance.
      const cookies = cookieManager.cached();
      if (cookies.length === 0) log(`[job ${job.id}] no cached cookies; continuing without`);

      let r: ChatResult;
      try {
        r = await duckChat(
          { text: prompt, image: { mime: webp.mime, dataUrl }, generate: true },
          { cookies, chatState },
        );
      } catch (e) {
        const msg = errorText(e);
        lastFailure = msg;
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        log(`[job ${job.id}] attempt ${attempt}/${MAX_ATTEMPTS} error ${elapsed}s: ${msg}`);
        if (msg.includes("ERR_BN_LIMIT")) {
          if (await tryRefresh("ERR_BN_LIMIT")) {
            pauseGlobal(3000);
            continue;
          }
        } else if (msg.includes("no challenge") || msg.includes("ERR_CHALLENGE") || msg.includes("duck.ai html: 418")) {
          challengeFailures++;
          if (challengeFailures >= 2 && (await tryRefresh("challenge failed"))) {
            pauseGlobal(2000);
            continue;
          }
        }
        if (attempt < MAX_ATTEMPTS) {
          pauseGlobal(Math.min(30000, 5000 * attempt));
          continue;
        }
        break;
      }

      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      if (r.status === 200 && r.image) {
        const buf = Buffer.from(r.image.base64, "base64");
        if (buf.length < 100) throw new Error(`duck.ai returned an empty/truncated image (${buf.length} bytes)`);
        log(`[job ${job.id}] attempt ${attempt}/${MAX_ATTEMPTS} 200 image ${elapsed}s (${buf.length} bytes)`);
        return { mime: r.image.mime, base64: r.image.base64, bytes: buf.length, answer: r.answer };
      }

      if (r.status === 200) {
        lastFailure = `status 200 but no image extracted (answer: ${r.answer.slice(0, 160) || "empty"})`;
        log(`[job ${job.id}] attempt ${attempt}/${MAX_ATTEMPTS} ${lastFailure}`);
        if (attempt < MAX_ATTEMPTS && !r.answer) {
          await sleep(1000);
          continue;
        }
        throw new Error(lastFailure);
      }

      const kind = errorKind(r.status, r.raw);
      lastFailure = `status ${r.status} (${kind}) ${r.raw.replace(/\s+/g, " ").slice(0, 240)}`;
      log(`[job ${job.id}] attempt ${attempt}/${MAX_ATTEMPTS} ${r.status} ${kind} ${elapsed}s`);

      if (r.status === 418 && kind === "ERR_BN_LIMIT") {
        if (await tryRefresh("ERR_BN_LIMIT")) {
          pauseGlobal(3000);
          continue;
        }
        if (attempt < MAX_ATTEMPTS) {
          pauseGlobal(Math.min(30000, 6000 * attempt));
          continue;
        }
        break;
      }
      if (r.status === 418 || kind === "ERR_CHALLENGE") {
        challengeFailures++;
        if (challengeFailures >= 2 && (await tryRefresh("challenge failed"))) {
          pauseGlobal(2000);
          continue;
        }
        if (attempt < MAX_ATTEMPTS) {
          pauseGlobal(Math.min(20000, 3000 * attempt));
          continue;
        }
        break;
      }
      if (r.status === 429 || r.status >= 500) {
        if (r.status === 429) await rotateOutlineProxy("429");
        if (attempt < MAX_ATTEMPTS) {
          pauseGlobal(Math.min(30000, 5000 * attempt));
          continue;
        }
        break;
      }
      throw new Error(`request failed: ${lastFailure}`);
    }

    throw new Error(`image edit failed after ${attempt} attempt(s): ${lastFailure}`);
  } finally {
    cleanupFile(uploadPath);
    cleanupFile(convertedPath);
    release?.();
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(data)),
    "access-control-allow-origin": "*",
    ...headers,
  });
  res.end(data);
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        done = true;
        rejectPromise(new HttpError(413, `request body exceeds ${MAX_BODY_BYTES} bytes`));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!done) resolvePromise(Buffer.concat(chunks));
    });
    req.on("error", (e) => {
      if (!done) rejectPromise(e);
    });
  });
}

type ParsedEdit = {
  imageBuffer: Buffer;
  mime: string;
  prompt: string;
  sessionId?: string;
  freshChat: boolean;
  wait: boolean;
};

function decodeDataUrl(dataUrl: string) {
  const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
  if (!m) throw new HttpError(400, "image must be a base64 data URL (png/jpeg/webp/gif/bmp/tiff)");
  const mime = m[1].toLowerCase() === "image/jpg" ? "image/jpeg" : m[1].toLowerCase();
  let bytes: Buffer;
  try {
    bytes = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
  } catch {
    throw new HttpError(400, "image data URL is not valid base64");
  }
  if (bytes.length === 0) throw new HttpError(400, "image is empty");
  return { bytes, mime };
}

async function parsePayload(req: IncomingMessage, body: Buffer): Promise<ParsedEdit> {
  const contentType = String(req.headers["content-type"] || "");
  const headerSession = typeof req.headers["x-session-id"] === "string" ? req.headers["x-session-id"] : undefined;
  let parsed: ParsedEdit;

  if (contentType.includes("application/json")) {
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    } catch {
      throw new HttpError(400, "invalid JSON body");
    }
    const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
    if (!prompt) throw new HttpError(400, "prompt is required");
    let dataUrl: string | undefined;
    if (typeof obj.image === "string") {
      dataUrl = obj.image;
    } else if (obj.image && typeof obj.image === "object") {
      const im = obj.image as Record<string, unknown>;
      if (typeof im.dataUrl === "string") dataUrl = im.dataUrl;
      else if (typeof im.base64 === "string") {
        const mime = typeof im.mime === "string" ? im.mime : "image/jpeg";
        dataUrl = `data:${mime};base64,${im.base64}`;
      }
    }
    if (!dataUrl) throw new HttpError(400, "image is required (data URL or {mime, base64})");
    const { bytes, mime } = decodeDataUrl(dataUrl);
    parsed = {
      imageBuffer: bytes,
      mime,
      prompt,
      sessionId: typeof obj.sessionId === "string" && obj.sessionId ? obj.sessionId : headerSession,
      freshChat: obj.freshChat === true,
      wait: obj.wait === true,
    };
  } else if (contentType.includes("multipart/form-data")) {
    let form: FormData;
    try {
      const fake = new Request("http://localhost/", {
        method: "POST",
        headers: { "content-type": contentType },
        body: body as unknown as BodyInit,
      });
      form = await fake.formData();
    } catch {
      throw new HttpError(400, "invalid multipart/form-data body");
    }
    const image = form.get("image");
    if (!image || typeof image === "string") throw new HttpError(400, "image file is required");
    const blob = image as Blob;
    let bytes: Buffer;
    try {
      bytes = Buffer.from(await blob.arrayBuffer());
    } catch {
      throw new HttpError(400, "could not read uploaded image");
    }
    if (bytes.length === 0) throw new HttpError(400, "uploaded image is empty");
    const mime = (blob.type || "image/jpeg").toLowerCase() === "image/jpg" ? "image/jpeg" : (blob.type || "image/jpeg").toLowerCase();
    const prompt = String(form.get("prompt") ?? "").trim();
    if (!prompt) throw new HttpError(400, "prompt is required");
    const session = form.get("sessionId");
    const fresh = String(form.get("freshChat") ?? "");
    const wait = String(form.get("wait") ?? "");
    parsed = {
      imageBuffer: bytes,
      mime,
      prompt,
      sessionId: session && String(session) ? String(session) : headerSession,
      freshChat: fresh === "true" || fresh === "1",
      wait: wait === "true" || wait === "1",
    };
  } else {
    throw new HttpError(415, "content-type must be application/json or multipart/form-data");
  }

  if (parsed.prompt.length > MAX_PROMPT_CHARS) {
    throw new HttpError(400, `prompt exceeds ${MAX_PROMPT_CHARS} characters`);
  }
  return parsed;
}

function publicJob(job: Job, includeResult = true) {
  const isTerminal = job.status === "succeeded" || job.status === "failed";
  const base: Record<string, unknown> = {
    id: job.id,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    sessionId: job.sessionId,
    attempts: job.attempts,
    error: job.error,
  };
  if (includeResult && isTerminal && job.result) {
    base.image = {
      mime: job.result.mime,
      bytes: job.result.bytes,
      base64: job.result.base64,
      dataUrl: `data:${job.result.mime === "jpg" ? "image/jpeg" : `image/${job.result.mime}`};base64,${job.result.base64}`,
    };
    base.answer = job.result.answer;
  }
  return base;
}

function authorized(req: IncomingMessage) {
  if (!API_KEY) return true;
  const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  const key = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "";
  return auth === `Bearer ${API_KEY}` || key === API_KEY;
}

function scheduleJob(parsed: ParsedEdit, uploadPath: string) {
  const job: Job = {
    id: randomUUID(),
    status: "queued",
    createdAt: Date.now(),
    sessionId: parsed.sessionId,
  };
  jobs.set(job.id, job);
  log(`[job ${job.id}] queued (active ${queue.activeCount}, waiting ${queue.waitingCount})`);

  const finished = queue
    .run(async () => {
      job.status = "running";
      job.startedAt = Date.now();
      log(`[job ${job.id}] started (active ${queue.activeCount}, waiting ${queue.waitingCount})`);
      try {
        const result = await executeEdit(job, uploadPath, parsed.prompt, parsed.sessionId, parsed.freshChat);
        job.result = result;
        job.status = "succeeded";
        job.finishedAt = Date.now();
        log(`[job ${job.id}] succeeded in ${((job.finishedAt - job.startedAt) / 1000).toFixed(1)}s`);
      } catch (e) {
        job.error = e instanceof Error ? e.message : String(e);
        job.status = "failed";
        job.finishedAt = Date.now();
        log(`[job ${job.id}] failed: ${job.error}`);
      }
      return job;
    })
    .catch((e) => {
      job.error = e instanceof Error ? e.message : String(e);
      job.status = "failed";
      job.finishedAt = Date.now();
      cleanupFile(uploadPath);
      log(`[job ${job.id}] failed: ${job.error}`);
      return job;
    });
  return { job, finished };
}

const server = createServer(async (req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "content-type, authorization, x-api-key, x-session-id");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");

  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host || "localhost"}`);

    if (req.method === "GET" && url.pathname === "/health") {
      const probe = url.searchParams.get("probe");
      if (probe) {
        const targets: Record<string, string> = {
          duck: "https://duck.ai/",
          ddg: "https://duckduckgo.com/duckchat/v1/status",
          example: "https://example.com/",
          ip: "https://api.ipify.org/?format=json",
        };
        const pins: Record<string, { host: string; ip: string; path: string }> = {
          duckpin: { host: "duck.ai", ip: "20.204.244.192", path: "/" },
          ddgpin: { host: "duckduckgo.com", ip: "20.204.244.192", path: "/duckchat/v1/status" },
        };
        const pin = pins[probe];
        if (pin) {
          const t0 = Date.now();
          const result = await new Promise<Record<string, unknown>>((resolvePin) => {
            const req = httpsRequest(
              {
                host: pin.host,
                servername: pin.host,
                path: pin.path,
                timeout: 12000,
                lookup: ((_h: string, o: { all?: boolean }, cb: (e: null, a: unknown, f?: number) => void) => {
                  if (o && o.all) cb(null, [{ address: pin.ip, family: 4 }]);
                  else cb(null, pin.ip, 4);
                }) as never,
              },
              (r) => {
                r.resume();
                resolvePin({ ok: true, probe, host: pin.host, ip: pin.ip, status: r.statusCode, ms: Date.now() - t0 });
              },
            );
            req.on("timeout", () => req.destroy(new Error("timeout")));
            req.on("error", (e) => resolvePin({ ok: false, probe, host: pin.host, ip: pin.ip, ms: Date.now() - t0, error: errorText(e) }));
            req.end();
          });
          sendJson(res, 200, result);
          return;
        }
        const target = targets[probe];
        if (!target) {
          sendJson(res, 400, { ok: false, error: "unknown probe" });
          return;
        }
        const t0 = Date.now();
        const host = new URL(target).hostname;
        const dns = await lookup(host, { all: true }).catch((e) => errorText(e));
        try {
          const r = await fetch(target, { signal: AbortSignal.timeout(12000) });
          const body = await r.text();
          sendJson(res, 200, {
            ok: true,
            probe,
            url: target,
            dns,
            status: r.status,
            ms: Date.now() - t0,
            body: body.slice(0, 300),
          });
        } catch (e) {
          sendJson(res, 200, { ok: false, probe, url: target, dns, ms: Date.now() - t0, error: errorText(e) });
        }
        return;
      }
      sendJson(res, 200, {
        ok: true,
        active: queue.activeCount,
        queued: queue.waitingCount,
        concurrency: CONCURRENCY,
        maxQueue: MAX_QUEUE,
        cookies: cookieManager.status(),
        dns: pinnedStatus(),
        egress: outlineStatus(),
      });
      return;
    }

    if (!authorized(req)) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/image-edits") {
      const body = await readBody(req);
      const parsed = await parsePayload(req, body);
      const wait = parsed.wait || url.searchParams.get("wait") === "1" || url.searchParams.get("wait") === "true";
      if (!queue.hasCapacity()) {
        sendJson(res, 429, { ok: false, error: "queue full" }, { "retry-after": "5" });
        return;
      }
      const uploadPath = saveUpload(parsed.imageBuffer, parsed.mime);
      const { job, finished } = scheduleJob(parsed, uploadPath);
      if (wait) {
        const finalJob = await finished;
        if (finalJob.status === "succeeded") {
          sendJson(res, 200, { ok: true, ...publicJob(finalJob, true) });
        } else {
          sendJson(res, 502, { ok: false, ...publicJob(finalJob, false) });
        }
      } else {
        sendJson(res, 202, {
          ok: true,
          ...publicJob(job, false),
          poll: `/v1/image-edits/${job.id}`,
        });
      }
      return;
    }

    const m = url.pathname.match(/^\/v1\/image-edits\/([^/]+)$/);
    if (req.method === "GET" && m) {
      const job = jobs.get(m[1]);
      if (!job) {
        sendJson(res, 404, { ok: false, error: "job not found" });
        return;
      }
      const ok = job.status !== "failed";
      sendJson(res, 200, { ok, ...publicJob(job, true) });
      return;
    }

    sendJson(res, 404, { ok: false, error: "not found" });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : e instanceof QueueFullError ? 429 : 500;
    const message = e instanceof Error ? e.message : String(e);
    if (status >= 500) log("request error", message);
    if (!res.headersSent) sendJson(res, status, { ok: false, error: message });
    else res.end();
  }
});

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, HOST, () => {
    log(`image-edit server listening on http://${HOST}:${PORT} concurrency=${CONCURRENCY} maxQueue=${MAX_QUEUE}`);
  });
  const shutdown = () => {
    log("shutting down");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

export { server };
