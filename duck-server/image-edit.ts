import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CookieManager } from "./cookie-manager.js";
import { CHAT_STATE_PATH, COOKIE_PATH, OUT_DIR } from "./config.js";
import { cleanupFile, toWebp } from "./media.js";
import { duckChat, type ChatResult } from "./ultra-client.js";

const CALLER_CWD = process.cwd();

type Options = {
  input: string;
  prompt: string;
  out?: string;
  freshChat: boolean;
  refreshCookies: boolean;
  headed: boolean;
  json: boolean;
  maxAttempts: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const HELP = `Usage:
  node --import tsx duck-server/image-edit.ts <image> "<prompt>" [options]

Options:
  --out <path>           output image path
  --fresh-chat           start a new duck.ai conversation
  --refresh-cookies      force a fresh Playwright cookie capture
  --headed               show the browser while capturing cookies
  --max-attempts <n>     retry budget (default 5)
  --json                 print one JSON result to stdout
  -h, --help             show this help

Env:
  DUCK_DATA_DIR          runtime data directory (default: duck-server/data)
  DUCK_COOKIES           cookie JSON path
  DUCK_HEADED=1          same as --headed
  DUCK_CHAT_TIMEOUT_MS   per-request timeout (default 180000)
`;

function parseOptions(argv: string[]): Options {
  const opts: Options = {
    input: "",
    prompt: "",
    freshChat: false,
    refreshCookies: false,
    headed: process.env.DUCK_HEADED === "1",
    json: false,
    maxAttempts: 5,
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      console.log(HELP);
      process.exit(0);
    } else if (a === "--out") {
      const v = argv[++i];
      if (!v) throw new Error("--out needs a path");
      opts.out = v;
    } else if (a === "--fresh-chat") opts.freshChat = true;
    else if (a === "--refresh-cookies") opts.refreshCookies = true;
    else if (a === "--headed") opts.headed = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--max-attempts") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error("--max-attempts must be an integer 1..20");
      opts.maxAttempts = n;
    } else if (a.startsWith("--")) throw new Error(`unknown option: ${a}`);
    else positional.push(a);
  }
  if (positional[0] !== undefined) opts.input = positional[0];
  if (positional[1] !== undefined) opts.prompt = positional[1];
  if (!opts.input) throw new Error("input image is required");
  if (!opts.prompt.trim()) throw new Error("prompt cannot be empty");
  return opts;
}

let options: Options = {
  input: "",
  prompt: "",
  freshChat: false,
  refreshCookies: false,
  headed: process.env.DUCK_HEADED === "1",
  json: false,
  maxAttempts: 5,
};
const log = (...args: unknown[]) => {
  if (options.json) console.error(...args);
  else console.log(...args);
};

function errorKind(status: number, raw: string) {
  if (raw.includes("ERR_BN_LIMIT")) return "ERR_BN_LIMIT";
  if (raw.includes("ERR_CHALLENGE")) return "ERR_CHALLENGE";
  if (status === 418) return "ERR_418";
  if (status === 429) return "ERR_RATE_LIMIT";
  if (status === 401 || status === 403) return "ERR_AUTH";
  if (status >= 500) return "ERR_SERVER";
  return `HTTP_${status}`;
}

function mimeExt(mime: string) {
  if (mime === "jpeg") return "jpg";
  const clean = mime.toLowerCase().replace(/[^a-z0-9]/g, "");
  return clean || "jpg";
}

async function run(opts: Options) {
  const startedAt = Date.now();
  const input = isAbsolute(opts.input) ? opts.input : resolve(CALLER_CWD, opts.input);
  const image = toWebp(input);
  const bytes = readFileSync(image.path);
  if (bytes.length === 0) throw new Error(`converted input is empty: ${image.path}`);
  const dataUrl = `data:${image.mime};base64,${bytes.toString("base64")}`;
  log(`[input] ${input} -> ${image.path} (${image.mime}, ${bytes.length} bytes${image.converted ? ", converted" : ""})`);

  if (opts.freshChat && existsSync(CHAT_STATE_PATH)) {
    rmSync(CHAT_STATE_PATH, { force: true });
    log("[chat] cleared conversation state");
  }

  const cookieManager = new CookieManager({ path: COOKIE_PATH, headed: opts.headed });
  if (opts.refreshCookies) {
    try {
      log("[cookies] forced refresh requested");
      await cookieManager.refresh("forced");
    } catch (e) {
      const fallback = await cookieManager.get().catch(() => []);
      if (!fallback.length) throw e;
      log("[cookies] refresh failed; falling back to cached cookies");
    }
  }
  try {
    await cookieManager.get();
    log(`[cookies] ready (${cookieManager.status().count} cookie(s))`);
  } catch (e) {
    log(`[cookies] error: ${e instanceof Error ? e.message : String(e)}`);
    throw e;
  }

  let attempt = 0;
  let cookieRefreshes = 0;
  let challengeFailures = 0;
  let lastFailure = "no attempt made";

  const tryRefresh = async (reason: string) => {
    if (cookieRefreshes >= 3) {
      log("[cookies] refresh budget exhausted");
      return false;
    }
    cookieRefreshes++;
    try {
      if (reason === "ERR_BN_LIMIT") await cookieManager.onBnLimit();
      else await cookieManager.refresh(reason);
      log(`[cookies] refreshed (${reason})`);
      return true;
    } catch (e) {
      log(`[cookies] ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };

  try {
    while (attempt < opts.maxAttempts) {
      attempt++;
      const t0 = Date.now();
      let r: ChatResult;
      try {
        const cookies = await cookieManager.get();
        r = await duckChat({ text: opts.prompt, image: { mime: image.mime, dataUrl }, generate: true }, { cookies });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        lastFailure = msg;
        log(`[attempt ${attempt}/${opts.maxAttempts}] error after ${((Date.now() - t0) / 1000).toFixed(1)}s: ${msg}`);
        if (msg.includes("ERR_BN_LIMIT")) {
          if (await tryRefresh("ERR_BN_LIMIT")) {
            await sleep(1000);
            continue;
          }
        } else if (msg.includes("no challenge") || msg.includes("ERR_CHALLENGE") || msg.includes("duck.ai html: 418")) {
          challengeFailures++;
          if (challengeFailures >= 2 && (await tryRefresh("challenge failed"))) {
            await sleep(1000);
            continue;
          }
        }
        if (attempt >= opts.maxAttempts) break;
        await sleep(Math.min(10000, 1500 * attempt));
        continue;
      }

      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      mkdirSync(OUT_DIR, { recursive: true });
      writeFileSync(join(OUT_DIR, "edit-ultra-sse.txt"), r.raw);

      if (r.status === 200 && r.image) {
        const out = opts.out
          ? isAbsolute(opts.out)
            ? opts.out
            : resolve(CALLER_CWD, opts.out)
          : join(OUT_DIR, `ultra-edit-${Date.now()}.${mimeExt(r.image.mime)}`);
        mkdirSync(dirname(out), { recursive: true });
        const buf = Buffer.from(r.image.base64, "base64");
        if (buf.length < 100) throw new Error(`duck.ai returned an empty/truncated image (${buf.length} bytes)`);
        writeFileSync(out, buf);
        const result = {
          ok: true,
          status: r.status,
          attempts: attempt,
          input,
          convertedInput: image.converted ? image.path : undefined,
          output: out,
          bytes: buf.length,
          mime: r.image.mime,
          elapsedMs: Date.now() - startedAt,
          answer: r.answer,
        };
        log(`[attempt ${attempt}/${opts.maxAttempts}] 200 image in ${elapsed}s`);
        return result;
      }

      if (r.status === 200) {
        lastFailure = `status 200 but no image extracted (answer: ${r.answer.slice(0, 160) || "empty"})`;
        log(`[attempt ${attempt}/${opts.maxAttempts}] ${lastFailure}`);
        if (attempt < opts.maxAttempts && !r.answer) {
          await sleep(1000);
          continue;
        }
        throw new Error(lastFailure);
      }

      const kind = errorKind(r.status, r.raw);
      lastFailure = `status ${r.status} (${kind}) ${r.raw.replace(/\s+/g, " ").slice(0, 240)}`;
      log(`[attempt ${attempt}/${opts.maxAttempts}] ${r.status} ${kind} in ${elapsed}s`);

      if (r.status === 418 && kind === "ERR_BN_LIMIT") {
        if (await tryRefresh("ERR_BN_LIMIT")) {
          await sleep(1000);
          continue;
        }
        if (attempt < opts.maxAttempts) {
          await sleep(Math.min(10000, 3000 * attempt));
          continue;
        }
        break;
      }
      if (r.status === 418 || kind === "ERR_CHALLENGE") {
        challengeFailures++;
        if (challengeFailures >= 2 && (await tryRefresh("challenge failed"))) {
          await sleep(1000);
          continue;
        }
        if (attempt < opts.maxAttempts) {
          await sleep(Math.min(10000, 1000 * attempt));
          continue;
        }
        break;
      }
      if (r.status === 429 || r.status >= 500) {
        if (attempt < opts.maxAttempts) {
          await sleep(Math.min(15000, 2000 * attempt));
          continue;
        }
        break;
      }
      throw new Error(`request failed: ${lastFailure}`);
    }

    throw new Error(`image edit failed after ${attempt} attempt(s): ${lastFailure}`);
  } finally {
    cleanupFile(image.converted ? image.path : undefined);
  }
}

async function main() {
  const opts = parseOptions(process.argv.slice(2));
  options = opts;
  const result = await run(opts);
  if (opts.json) console.log(JSON.stringify(result));
  else {
    console.log(`status 200, attempts ${result.attempts}, elapsed ${(result.elapsedMs / 1000).toFixed(1)}s`);
    console.log(`image -> ${result.output} (${result.bytes} bytes, ${result.mime})`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    const msg = e instanceof Error ? e.message : String(e);
    if (options.json) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error("ERROR:", msg);
    process.exit(1);
  });
}

export { run as editImage };
export type { Options as EditOptions };
