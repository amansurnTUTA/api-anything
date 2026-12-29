import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { chromium } from "playwright-core";
import { browserChoice, freshProfileDir, resetFreshProfile } from "./browser.js";
import { COOKIE_PATH } from "./config.js";
import type { Cookie } from "./ultra-client.js";

export type StoredCookie = Cookie & {
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
};

export type CookieManagerOptions = {
  path?: string;
  headed?: boolean;
};

export class CookieManager {
  private cookies: StoredCookie[] = [];
  private loaded = false;
  private refreshing?: Promise<StoredCookie[]>;
  private lastRefreshAt = 0;
  private lastError = "";
  private path: string;
  private headed: boolean;

  constructor(opts: CookieManagerOptions = {}) {
    this.path = resolve(opts.path ?? COOKIE_PATH);
    this.headed = opts.headed ?? false;
  }

  private usable(cs: StoredCookie[]) {
    return cs.some((c) => c.name.startsWith("duckai_experiment_") && c.value.length > 0);
  }

  private filterValid(cs: StoredCookie[]) {
    return cs.filter(
      (c) =>
        c &&
        typeof c.name === "string" &&
        typeof c.value === "string" &&
        c.value.length > 0 &&
        (c.expires === undefined || c.expires < 0 || c.expires * 1000 > Date.now()),
    );
  }

  private readDisk(): StoredCookie[] {
    try {
      if (!existsSync(this.path)) return [];
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      if (!Array.isArray(raw)) return [];
      return this.filterValid(raw as StoredCookie[]);
    } catch {
      return [];
    }
  }

  async get(): Promise<StoredCookie[]> {
    const current = this.filterValid(this.cookies);
    if (this.usable(current)) {
      this.cookies = current;
      this.loaded = true;
      return current;
    }
    if (!this.loaded) {
      const disk = this.readDisk();
      if (this.usable(disk)) {
        this.cookies = disk;
        this.loaded = true;
        return disk;
      }
    }
    return this.refresh("missing");
  }

  async onBnLimit(): Promise<StoredCookie[]> {
    if (this.refreshing) return this.refreshing;
    if (Date.now() - this.lastRefreshAt < 2000) return this.get();
    return this.refresh("ERR_BN_LIMIT");
  }

  async refresh(reason = "manual"): Promise<StoredCookie[]> {
    if (this.refreshing) return this.refreshing;
    const p = this.capture(reason);
    this.refreshing = p;
    p.finally(() => {
      if (this.refreshing === p) this.refreshing = undefined;
    }).catch(() => {});
    return p;
  }

  private async capture(reason: string) {
    try {
      await resetFreshProfile();
      const choice = browserChoice();
      if (!choice) throw new Error("no Chromium binary found for playwright-core");
      const ctx = await chromium.launchPersistentContext(freshProfileDir(), {
        executablePath: choice.bin,
        headless: !this.headed,
        serviceWorkers: "block",
        args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
      });
      try {
        const page = await ctx.newPage();
        await page.goto("https://duck.ai/", { waitUntil: "domcontentloaded", timeout: 45000 });
        await page.waitForTimeout(2500);
        let raw = await ctx.cookies();
        if (!raw.some((c) => c.name.startsWith("duckai_experiment_") && c.value)) {
          await page.reload({ waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
          await page.waitForTimeout(2500);
          raw = await ctx.cookies();
        }
        const kept: StoredCookie[] = raw
          .filter((c) => (c.domain ?? "").includes("duck.ai"))
          .map((c) => ({
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path,
            expires: c.expires,
            httpOnly: c.httpOnly,
            secure: c.secure,
            sameSite: c.sameSite,
          }));
        if (!this.usable(kept)) {
          throw new Error(`duck.ai did not set experiment cookies (${reason}, got ${kept.length} cookies)`);
        }
        mkdirSync(dirname(this.path), { recursive: true });
        const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
        writeFileSync(tmp, JSON.stringify(kept));
        renameSync(tmp, this.path);
        this.cookies = kept;
        this.loaded = true;
        this.lastRefreshAt = Date.now();
        this.lastError = "";
        return kept;
      } finally {
        await ctx.close().catch(() => {});
      }
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      throw e;
    }
  }

  status() {
    return {
      loaded: this.loaded,
      count: this.cookies.length,
      names: this.cookies.map((c) => c.name),
      refreshing: Boolean(this.refreshing),
      lastRefreshAt: this.lastRefreshAt || undefined,
      lastError: this.lastError || undefined,
    };
  }
}
