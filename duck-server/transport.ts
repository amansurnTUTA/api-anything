/**
 * Ultra-mode transport (tier 1). Opt-in only: the default mode returns Node's own `fetch`, so the
 * normal path and the offline suite never load this. In ultra mode a request to a public host is
 * sent by a browser-fingerprint client (`impersonated-fetch`: browser TLS/JA3 + HTTP/2 + header
 * order); a loopback/private host, or a client that will not load, falls back to plain `fetch`.
 * Enabled by `--ultra` / `ultra:true` / `API_ANYTHING_MODE=ultra`; `API_ANYTHING_TRANSPORT=plain`
 * forces the plain path even then.
 */
import { proxyChoice } from "./proxy.js";

type Fetch = typeof fetch;

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?)$/i;
/**
 * The TLS profile to impersonate. impersonated-fetch 0.1.5 ships newer presets (Chrome 130/131/148,
 * Edge, Firefox 126+) whose hybrid key-share serializes as invalid, so every real HTTPS host fails
 * with "CurvePreferences includes unsupported curve 0". Among the intact presets, Chrome 122 is often
 * 403'd by Cloudflare while Safari macOS 18.3 passes the same hosts (Indeed, Medium, Glassdoor) and
 * every host Chrome passes, so Safari is the default. Override with API_ANYTHING_TLS=<preset name>.
 */
const DEFAULT_TLS = "TLS_SAFARI_MAC_OS_18_3";
let loader: Promise<Fetch | undefined> | undefined;
let warned = false;

function host(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

function load(): Promise<Fetch | undefined> {
  if (loader) return loader;
  loader = (async () => {
    try {
      const m = await import("impersonated-fetch");
      const tls = m[(process.env.API_ANYTHING_TLS || DEFAULT_TLS) as keyof typeof m] ?? m.TLS_SAFARI_MAC_OS_18_3;
      return ((input: RequestInfo | URL, init?: RequestInit) => {
        const proxy = proxyChoice()?.server;
        return m.fetch(input as never, { ...(init as object), tls, ...(proxy ? { proxy } : {}) } as never);
      }) as unknown as Fetch;
    } catch (e) {
      if (!warned) {
        warned = true;
        console.error(`ultra mode: impersonated-fetch unavailable (${(e as Error).message}); using plain fetch`);
      }
      return undefined;
    }
  })();
  return loader;
}

/** The ultra wrapper: loopback and failures go plain; the caller's timeout is enforced here. */
const ultraFetch: Fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
  const h = host(url);
  if (h === undefined || LOOPBACK.test(h)) return fetch(input, init);
  const impl = await load();
  if (!impl) return fetch(input, init);
  const signal = init?.signal ?? undefined;
  if (!signal) return impl(input, init);
  if (signal.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError");
  // The client ignores AbortSignal, so race it and reject with the signal's reason (TimeoutError for
  // a timeout); the abandoned request keeps running until its own socket closes.
  const call = impl(input, init);
  return await Promise.race([
    call,
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason ?? new DOMException("aborted", "AbortError")), {
        once: true,
      });
    }),
  ]);
};

/** Whether ultra is asked for: the per-call flag, else `API_ANYTHING_MODE=ultra`. */
export function ultraRequested(flag?: boolean): boolean {
  if (flag) return true;
  return (process.env.API_ANYTHING_MODE ?? "").toLowerCase() === "ultra";
}

/** The tier-1 fetch to use: the ultra client when asked (and not disabled), else Node's fetch. */
export function resolveFetch(ultra: boolean): Fetch {
  if (!ultra || (process.env.API_ANYTHING_TRANSPORT ?? "").toLowerCase() === "plain") return fetch;
  return ultraFetch;
}
