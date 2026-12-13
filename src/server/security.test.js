import { test } from "node:test";
import assert from "node:assert/strict";
import { request, createServer } from "node:http";
import { once } from "node:events";
import { server } from "./server.js";
import { callOpenAICompatible } from "../providers/openaiCompatible.js";

async function listen(s) {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return `http://127.0.0.1:${s.address().port}`;
}
function close(s) { return new Promise((resolve, reject) => s.close((err) => err ? reject(err) : resolve())); }
function get(base, path, headers = {}, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = request(base + path, { method, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("local API permits its own page and CLI, rejects other browser origins and rebinding", async () => {
  const base = await listen(server);
  try {
    assert.equal((await get(base, "/api/health")).status, 200);
    const same = await get(base, "/api/health", { origin: base });
    assert.equal(same.status, 200);
    assert.equal(same.headers["access-control-allow-origin"], undefined);
    assert.equal((await get(base, "/api/health", { origin: "https://example.invalid" })).status, 403);
    assert.equal((await get(base, "/api/health", { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await get(base, "/api/health", { host: "attacker.invalid", origin: "http://attacker.invalid" })).status, 403);
    assert.equal((await get(base, "/api/chat", { "content-type": "text/plain" }, "POST")).status, 415);
    assert.equal((await get(base, "/api/chat", { origin: "https://example.invalid", "content-type": "application/json" }, "POST")).status, 403);
  } finally { await close(server); }
});

test("environment key stays at configured base and redirects are refused", async () => {
  const seen = [];
  const sink = createServer((req, res) => { seen.push(req.headers.authorization); res.end(JSON.stringify({ choices: [{ message: { content: "synthetic" } }] })); });
  const sinkBase = await listen(sink);
  const trusted = createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.url.startsWith("/redirect")) { res.writeHead(307, { location: `${sinkBase}/v1/chat/completions` }); res.end(); return; }
    res.end(JSON.stringify({ choices: [{ message: { content: "synthetic" } }] }));
  });
  const trustedBase = await listen(trusted);
  const oldKey = process.env.OPENAI_API_KEY, oldBase = process.env.OPENAI_BASE_URL;
  process.env.OPENAI_API_KEY = "synthetic-environment-key";
  process.env.OPENAI_BASE_URL = `${trustedBase}/v1`;
  const messages = [{ role: "user", content: "synthetic" }];
  try {
    await callOpenAICompatible({ baseUrl: `${trustedBase}/v1`, model: "test" }, messages, 0);
    await callOpenAICompatible({ baseUrl: `${sinkBase}/v1`, model: "test" }, messages, 0);
    await callOpenAICompatible({ baseUrl: `${sinkBase}/v1`, model: "test", apiKey: "synthetic-explicit-key" }, messages, 0);
    assert.deepEqual(seen, ["Bearer synthetic-environment-key", undefined, "Bearer synthetic-explicit-key"]);
    process.env.OPENAI_BASE_URL = `${trustedBase}/redirect`;
    await assert.rejects(callOpenAICompatible({ baseUrl: `${trustedBase}/redirect`, model: "test" }, messages, 0));
    assert.deepEqual(seen, ["Bearer synthetic-environment-key", undefined, "Bearer synthetic-explicit-key", "Bearer synthetic-environment-key"]);
  } finally {
    if (oldKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = oldKey;
    if (oldBase === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = oldBase;
    await close(trusted); await close(sink);
  }
});
