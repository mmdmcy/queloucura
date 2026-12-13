import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { fileURLToPath } from "node:url";

const serverFile = fileURLToPath(new URL("./server.js", import.meta.url));
const provider = `
  let input = "";
  process.stdin.on("data", chunk => input += chunk);
  process.stdin.on("end", () => {
    const value = JSON.parse(input);
    if (Object.keys(value).sort().join() !== "messages,model,stream,temperature"
        || value.model !== "fixed" || value.stream !== false) process.exit(2);
    console.log(JSON.stringify({
      choices: [{ message: { content: "synthetic" } }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }
    }));
  });
`;

function call(base, path, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = request(base + path, { method: body ? "POST" : "GET", headers }, (res) => {
      let data = "";
      res.on("data", (part) => data += part);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(data) }));
    });
    req.on("error", reject);
    req.end(body && JSON.stringify(body));
  });
}

test("session requires authentication and fixes the provider", async () => {
  const child = spawn(process.execPath, [serverFile, "--session", "fixed", process.execPath, "-e", provider], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    const [chunk] = await once(child.stdout, "data");
    const match = chunk.toString().match(/(http:\/\/127\.0\.0\.1:\d+)\/#session=([^\s]+)/);
    assert.ok(match);
    const [, base, token] = match;
    const auth = { authorization: `Bearer ${token}` };
    assert.equal((await call(base, "/api/health")).status, 401);
    assert.equal((await call(base, "/api/health", { authorization: "Bearer wrong" })).status, 401);
    const health = await call(base, "/api/health", auth);
    assert.equal(health.headers["cache-control"], "no-store");
    assert.deepEqual(health.body, { ok: true, sessionModel: "fixed" });
    assert.equal((await call(base, "/api/health", { ...auth, origin: "https://example.invalid" })).status, 403);
    assert.equal((await call(base, "/api/models?provider=ollama", auth)).status, 403);
    const headers = { ...auth, "content-type": "application/json" };
    const body = { provider: { kind: "openai-compatible", model: "fixed" }, profileId: "direct", settings: { temperature: 0.2 }, messages: [{ role: "user", content: "synthetic" }] };
    const result = await call(base, "/api/chat", headers, body);
    assert.equal(result.status, 200); assert.equal(result.body.content, "synthetic");
    for (const bad of [{ kind: "ollama", model: "fixed" }, { kind: "openai-compatible", model: "other" }, { ...body.provider, baseUrl: "http://example.invalid" }, { ...body.provider, apiKey: "synthetic" }]) {
      assert.equal((await call(base, "/api/chat", headers, { ...body, provider: bad })).status, 400);
    }
  } finally { child.kill(); await once(child, "exit"); }
});

test("incomplete and unsafe session configuration fails closed", () => {
  for (const args of [[], ["fixed"], ["fixed", "relative"], ["", process.execPath]]) {
    const result = spawnSync(process.execPath, [serverFile, "--session", ...args], { timeout: 5000 });
    assert.equal(result.status, 1);
  }
});
