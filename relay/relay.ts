// eRank relay: eRank 403s Cloudflare egress, so the Worker sends its eRank requests through here.
import { createHash, timingSafeEqual } from "node:crypto";

const BASE = "https://members.erank.com";
const FORWARD = ["accept", "content-type", "cookie", "origin", "referer", "user-agent",
  "x-requested-with", "x-user-agent", "x-xsrf-token"];

const digest = (value: string) => createHash("sha256").update(value).digest();

export async function handle(req: Request, key: string): Promise<Response> {
  if (!timingSafeEqual(digest(req.headers.get("x-relay-key") ?? ""), digest(key))) {
    return new Response("Unauthorized", { status: 401 });
  }
  const { pathname, search } = new URL(req.url);
  const target = new URL(BASE + pathname + search);
  if (target.origin !== BASE) return new Response("Bad target", { status: 400 });
  const headers = new Headers();
  for (const name of FORWARD) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const upstream = await fetch(target, {
    method: req.method, headers, body: hasBody ? await req.arrayBuffer() : undefined,
    redirect: "manual", signal: AbortSignal.timeout(30_000),
  });
  const out = new Headers();
  for (const name of ["content-type", "location"]) {
    const value = upstream.headers.get(name);
    if (value !== null) out.set(name, value);
  }
  for (const cookie of upstream.headers.getSetCookie()) out.append("set-cookie", cookie);
  return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: out });
}

if (import.meta.main) {
  const key = process.env.RELAY_KEY;
  if (!key || key.length < 32) throw new Error("RELAY_KEY must be set (32+ chars).");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(process.env.RELAY_PORT ?? 8790),
    fetch: (req) => handle(req, key).catch(() => new Response("Upstream error", { status: 502 })),
  });
  console.log(`erank-relay listening on ${server.url}`);
}
