import { expect, test } from "bun:test";
import { handle } from "./relay.ts";

const KEY = "k".repeat(40);

test("rejects a missing or wrong key", async () => {
  expect((await handle(new Request("http://relay/api/user"), KEY)).status).toBe(401);
  const wrong = new Request("http://relay/api/user", { headers: { "X-Relay-Key": "nope" } });
  expect((await handle(wrong, KEY)).status).toBe(401);
});

test("only ever targets members.erank.com", async () => {
  const seen: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: URL) => {
    seen.push(url.href);
    const headers = new Headers();
    headers.append("set-cookie", "a=1; path=/");
    headers.append("set-cookie", "b=2; path=/");
    return new Response("{}", { status: 204, headers });
  }) as typeof fetch;
  try {
    for (const path of ["/sanctum/csrf-cookie?x=1", "//evil.com/x", "/@evil.com", "/..%2f..%2fevil"]) {
      const res = await handle(new Request(`http://relay${path}`, { headers: { "X-Relay-Key": KEY } }), KEY);
      expect(res.headers.getSetCookie()).toEqual(["a=1; path=/", "b=2; path=/"]);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  for (const href of seen) expect(new URL(href).origin).toBe("https://members.erank.com");
  expect(seen[0]).toBe("https://members.erank.com/sanctum/csrf-cookie?x=1");
});
