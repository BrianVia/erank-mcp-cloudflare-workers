import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.js";

const BASE = "https://members.erank.com";
const BROWSER_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
  + "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CACHE_TTL = 60 * 60_000;
const LOGIN_REQUIRED = "eRank session expired. eRank signs in with an emailed code: call login_start, "
  + "then login_finish with the code from the email.";

type Cached = { value: unknown; expiresAt: number };

export class ErankSession extends DurableObject<Env> {
  private cookies?: Map<string, string>;
  // ponytail: in-memory cache only; add persisted entries if eviction becomes costly.
  private cache = new Map<string, Cached>();
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestAt = 0;

  async api(path: string): Promise<unknown> {
    const pending = this.queue.then(() => this.get(path));
    this.queue = pending.catch(() => undefined);
    return pending;
  }

  async status(): Promise<{ authorized: boolean; loginAt: string | null; cached: number }> {
    const loginAt = await this.ctx.storage.get<number>("loginAt");
    return {
      authorized: loginAt !== undefined,
      loginAt: loginAt === undefined ? null : new Date(loginAt).toISOString(),
      cached: this.cache.size,
    };
  }

  async invalidate(): Promise<void> {
    await this.signOut();
    this.cache.clear();
  }

  // eRank dropped password login (Dec 2026): it emails a one-time code instead.
  async startLogin(): Promise<{ sentTo: string }> {
    await this.signOut();
    const email = this.env.ERANK_USERNAME;
    const exists = await this.post("/api/auth/check-email", { email });
    if (exists.status === 404) throw new Error("eRank has no account for ERANK_USERNAME. Check the email address.");
    if (!exists.ok) throw new Error(`eRank email check failed (HTTP ${exists.status}).`);
    const sent = await this.post("/api/auth/email", { email });
    if (!sent.ok) throw new Error(`eRank did not send a sign-in code (HTTP ${sent.status}).`);
    return { sentTo: email.replace(/^(.).*(@.*)$/, "$1…$2") };
  }

  async finishLogin(code: string): Promise<{ authorized: true }> {
    const response = await this.post("/api/auth/verify-code", { email: this.env.ERANK_USERNAME, code });
    if (!response.ok) throw new Error(`eRank rejected the code (HTTP ${response.status}). Run login_start for a new one.`);
    await this.ctx.storage.put("loginAt", Date.now());
    this.cache.clear();
    return { authorized: true };
  }

  private async get(path: string): Promise<unknown> {
    const cached = this.cache.get(path);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    if (!(await this.status()).authorized) throw new Error(LOGIN_REQUIRED);
    const wait = 250 - (Date.now() - this.lastRequestAt);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const response = await this.raw(path, { method: "GET" });
    this.lastRequestAt = Date.now();
    if ([301, 302, 401, 403, 419].includes(response.status)) {
      await this.signOut();
      throw new Error(LOGIN_REQUIRED);
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`eRank GET ${path} failed: HTTP ${response.status}${body ? ` — ${body.slice(0, 200)}` : ""}`);
    }
    const value: unknown = await response.json();
    this.cache.set(path, { value, expiresAt: Date.now() + CACHE_TTL });
    return value;
  }

  private async post(path: string, body: unknown): Promise<Response> {
    if (!(await this.jar()).has("XSRF-TOKEN")) await this.raw("/sanctum/csrf-cookie", { method: "GET" });
    const xsrf = (await this.jar()).get("XSRF-TOKEN");
    if (!xsrf) throw new Error("eRank did not return an XSRF-TOKEN cookie.");
    return this.raw(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-XSRF-TOKEN": decodeURIComponent(xsrf) },
      body: JSON.stringify(body),
    });
  }

  private async raw(path: string, init: RequestInit): Promise<Response> {
    const cookies = await this.jar();
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    headers.set("User-Agent", BROWSER_USER_AGENT);
    if (cookies.size) headers.set("Cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    headers.set("Origin", BASE);
    headers.set("Referer", `${BASE}/`);
    headers.set("X-Requested-With", "XMLHttpRequest");
    headers.set("X-User-Agent", "erank-app/3.0");
    // eRank 403s Cloudflare egress; relay/relay.ts forwards from a non-Cloudflare host.
    const relay = this.env.ERANK_RELAY_URL && this.env.ERANK_RELAY_KEY ? this.env.ERANK_RELAY_URL : undefined;
    if (relay) headers.set("X-Relay-Key", this.env.ERANK_RELAY_KEY!);
    const response = await fetch(`${relay?.replace(/\/$/, "") ?? BASE}${path}`, {
      ...init, headers, redirect: "manual", signal: AbortSignal.timeout(30_000),
    });
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";", 1)[0] ?? "", at = pair.indexOf("=");
      if (at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
    await this.ctx.storage.put("cookies", Object.fromEntries(cookies));
    return response;
  }

  private async jar(): Promise<Map<string, string>> {
    if (!this.cookies) {
      const stored = await this.ctx.storage.get<Record<string, string>>("cookies");
      this.cookies = new Map(Object.entries(stored ?? {}));
    }
    return this.cookies;
  }

  private async signOut(): Promise<void> {
    this.cookies = new Map();
    await this.ctx.storage.delete(["cookies", "loginAt"]);
  }
}
