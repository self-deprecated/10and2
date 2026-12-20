import { test } from "node:test";
import assert from "node:assert/strict";
import { checkReply } from "../src/setup-check.ts";

test("the setup check uses the computer's own credential, with no redirects, work data or error text", async () => {
  const origin = "https://example.test";
  for (const [result, status, message] of [
    ["read", 200, /read one reply/],
    ["registered", 200, /Finish setup/],
    ["online", 200, /Inbox.*update the connector/],
    ["offline", 200, /10and2 status/],
    ["agent_offline", 200, /coding app/],
    ["no_projects", 200, /Open a project/],
    ["no_threads", 200, /Open a thread/],
    ["limited", 200, /allowed project/],
    ["empty", 200, /Wait for a reply/],
    ["failed", 200, /10and2 status/],
    ["checking", 200, /again/],
    ["updating", 200, /again/],
    ["unknown", 200, /Inbox/],
    ["read", 401, /10and2 setup/],
    ["read", 403, /10and2 whoami/],
    ["read", 404, /Inbox/],
    ["read", 503, /again/],
  ] as const) {
    let calls = 0;
    const ask = async (url: string, init: RequestInit) => {
      calls++;
      assert.equal(url, origin + "/connector/check");
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(init.body, undefined);
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer CanaryKey");
      const code = status === 401 ? "sign_in" : status === 403 ? "forbidden" : undefined;
      return Response.json({ machine: "Atlas", setup: result, code, error: status !== 200 ? "CanaryError" : undefined, text: "CanaryReply" }, { status });
    };
    const { ok, line } = await checkReply(origin, "CanaryKey", ask as typeof fetch);
    assert.equal(calls, 1);
    assert.equal(ok, result === "read" && status === 200);
    assert.match(line, message);
    assert.doesNotMatch(line, /Canary/);
  }
  for (const ask of [
    async () => Response.json({ machine: "Atlas\nCanary", setup: "read" }),
    async () => Response.json({ machine: "Atlas", setup: "read", error: "Canary" }),
    async () => Response.json({ machine: "Atlas", setup: "read" }, { status: 202 }),
    async () => new Response("<html>Canary</html>", { status: 401 }),
    async () => Response.json({ error: "Canary" }, { status: 403 }),
    async () => new Response("Canary"),
    async () => { throw new Error("Canary"); },
  ]) {
    const { ok, line } = await checkReply(origin, "CanaryKey", ask as typeof fetch);
    assert.equal(ok, false);
    assert.doesNotMatch(line, /Canary|revoke/);
  }
});
