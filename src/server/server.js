import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { buildSystemPrompt, HARNESS_PROFILES } from "../core/harnessProfiles.js";
import { PROBES } from "../core/probes.js";
import { buildResponseStats, diagnoseMarkdown } from "../core/metrics.js";
import { callOllama, listOllamaModels } from "../providers/ollama.js";
import { callOpenAICompatible } from "../providers/openaiCompatible.js";

/** @typedef {import("node:http").IncomingMessage} IncomingMessage */
/** @typedef {import("node:http").ServerResponse} ServerResponse */
/** @typedef {import("../shared/types.js").ApiError} ApiError */
/** @typedef {import("../shared/types.js").ChatMessage} ChatMessage */
/** @typedef {import("../shared/types.js").ChatRequest} ChatRequest */
/** @typedef {import("../shared/types.js").ChatResponse} ChatResponse */
/** @typedef {import("../shared/types.js").ProviderConfig} ProviderConfig */

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
const session = isMain ? sessionConfig(process.argv.slice(2)) : null;
// Only the launch command can select an executable. Ignore project settings
// in a temporary session and let the OS choose an unused loopback port.
const envFile = fileURLToPath(new URL("../../.env", import.meta.url));
if (!session && existsSync(envFile)) process.loadEnvFile(envFile);
const port = session ? 0 : Number(process.env.PORT || 8787);
// The browser loads the page and its modules straight from the source tree:
// index.html, and the client, core and shared folders it imports. Nothing
// else under the repository root is served.
const appRoot = fileURLToPath(new URL("../../", import.meta.url));
const publicFolders = ["src/client/", "src/core/", "src/shared/"];
const maxBodyBytes = 1_000_000;
const sessionLifetimeMs = 30 * 60 * 1000;
const providerTimeoutMs = 2 * 60 * 1000;
const maxProviderBytes = 2_000_000;

function sessionConfig(args) {
  if (!args.length) return null;
  const [flag, model, ...argv] = args;
  if (flag !== "--session" || !model?.trim() || model.trim() !== model || !argv[0] || !isAbsolute(argv[0])) {
    throw new Error("Usage: --session MODEL /absolute/path/to/provider [ARGS...]");
  }
  return { argv, model, token: randomBytes(32).toString("base64url") };
}

const children = new Set();
let sessionExpired = false;

function sessionAuthorized(header) {
  const expected = Buffer.from(`Bearer ${session.token}`);
  const actual = Buffer.from(header || "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function callSessionProvider(messages, temperature) {
  return new Promise((resolve, reject) => {
    if (sessionExpired || children.size >= HARNESS_PROFILES.length) {
      reject(new Error("Session unavailable."));
      return;
    }
    const child = spawn(session.argv[0], session.argv.slice(1), { shell: false, stdio: ["pipe", "pipe", "ignore"] });
    children.add(child);
    let size = 0;
    const chunks = [];
    let failed = false;
    const fail = () => { if (!failed) { failed = true; child.kill("SIGKILL"); reject(new Error("Local provider failed.")); } };
    const timer = setTimeout(fail, providerTimeoutMs);
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxProviderBytes) fail();
      else chunks.push(chunk);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      children.delete(child);
      if (failed) return;
      if (code !== 0 || sessionExpired) { fail(); return; }
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const content = result.choices?.[0]?.message?.content;
        const usage = result.usage;
        if (typeof content !== "string" || !content || !usage || ![usage.prompt_tokens, usage.completion_tokens, usage.total_tokens].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new Error();
        resolve({ content, usage: { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens, totalTokens: usage.total_tokens } });
      } catch { fail(); }
    });
    child.stdin.end(JSON.stringify({ model: session.model, messages, temperature, stream: false }));
  });
}

/** @type {Record<string, string>} */
const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon"
};

/**
 * @param {ServerResponse} response
 * @param {number} status
 * @param {unknown} payload
 */
function sendJson(response, status, payload) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(payload, null, 2));
}

/**
 * @param {ServerResponse} response
 * @param {number} status
 * @param {string} error
 * @param {string} [detail]
 */
function sendError(response, status, error, detail) {
  /** @type {ApiError} */
  const payload = detail ? { error, detail } : { error };
  sendJson(response, status, payload);
}

/**
 * @param {IncomingMessage} request
 * @returns {Promise<any>}
 */
async function readJsonBody(request) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;

    if (size > maxBodyBytes) {
      throw new Error("Request body is too large.");
    }

    chunks.push(buffer);
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * @param {ChatRequest} value
 */
function validateChatRequest(value) {
  if (!value.provider?.kind) {
    throw new Error("provider.kind is required.");
  }

  if (!value.provider.model?.trim()) {
    throw new Error("provider.model is required.");
  }

  if (!Array.isArray(value.messages) || value.messages.length === 0) {
    throw new Error("At least one message is required.");
  }

  for (const message of value.messages) {
    if (!["user", "assistant"].includes(message.role)) {
      throw new Error("Request messages may only use user or assistant roles.");
    }

    if (!message.content.trim()) {
      throw new Error("Message content cannot be blank.");
    }
  }
}

/**
 * @param {ChatRequest} request
 * @returns {{ profileName: string, stressors: string[], messages: ChatMessage[] }}
 */
function composeMessages(request) {
  const profile = buildSystemPrompt(request.profileId, request.settings);
  return {
    profileName: profile.name,
    stressors: profile.stressors,
    messages: [{ role: "system", content: profile.systemPrompt }, ...request.messages]
  };
}

/**
 * @param {ProviderConfig} provider
 * @param {ChatMessage[]} messages
 * @param {number} temperature
 */
async function runProvider(provider, messages, temperature) {
  if (provider.kind === "ollama") {
    return callOllama(provider, messages, temperature);
  }

  if (provider.kind === "openai-compatible") {
    return callOpenAICompatible(provider, messages, temperature);
  }

  throw new Error(`Unsupported provider: ${provider.kind}`);
}

/**
 * @param {IncomingMessage} request
 * @param {ServerResponse} response
 */
async function handleChat(request, response) {
  /** @type {ChatRequest} */
  const body = await readJsonBody(request);
  validateChatRequest(body);
  if (session && (body.provider.kind !== "openai-compatible" || body.provider.model !== session.model || Object.keys(body.provider).some((key) => key !== "kind" && key !== "model"))) {
    sendError(response, 400, "Invalid session provider");
    return;
  }

  const { profileName, stressors, messages } = composeMessages(body);
  const started = performance.now();
  const providerResult = session ? await callSessionProvider(messages, body.settings.temperature) : await runProvider(body.provider, messages, body.settings.temperature);
  const elapsedMs = Math.round(performance.now() - started);
  const stats = buildResponseStats(messages, providerResult.content, elapsedMs, providerResult.usage);
  /** @type {ChatResponse} */
  const result = {
    content: providerResult.content,
    provider: {
      kind: body.provider.kind,
      model: body.provider.model
    },
    harness: {
      id: body.profileId,
      name: profileName,
      stressors
    },
    stats,
    diagnostics: diagnoseMarkdown(providerResult.content)
  };

  sendJson(response, 200, result);
}

/**
 * @param {URL} url
 * @param {ServerResponse} response
 */
async function handleModels(url, response) {
  const provider = url.searchParams.get("provider");

  if (provider !== "ollama") {
    sendJson(response, 200, { models: [] });
    return;
  }

  const baseUrl = url.searchParams.get("baseUrl") || process.env.OLLAMA_BASE_URL || "http://localhost:11434";
  const models = await listOllamaModels(baseUrl);
  sendJson(response, 200, { models });
}

/**
 * @param {string} relativePath a path relative to the app root, with forward slashes
 * @returns {boolean}
 */
function isPublic(relativePath) {
  if (relativePath === "index.html") {
    return true;
  }

  return !relativePath.endsWith(".test.js") && publicFolders.some((folder) => relativePath.startsWith(folder));
}

/**
 * @param {ServerResponse} response
 * @param {URL} url
 * @param {boolean} [headOnly]
 */
function serveStatic(response, url, headOnly = false) {
  const requestedPath = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  const filePath = normalize(join(appRoot, requestedPath));
  const relativePath = relative(appRoot, filePath);

  if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
    sendError(response, 403, "Forbidden");
    return;
  }

  if (!isPublic(relativePath.split(sep).join("/")) || !existsSync(filePath) || !statSync(filePath).isFile()) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  const headers = {
    "content-type": mimeTypes[extname(filePath)] || "application/octet-stream"
  };

  response.writeHead(200, headers);

  if (headOnly) {
    response.end();
    return;
  }

  const stream = createReadStream(filePath);
  stream.pipe(response);
}

export const server = createServer((request, response) => {
  void (async () => {
    // Only the local address serving the page is trusted. Checking Host as well
    // as Origin prevents a DNS-rebinding name from becoming a same-origin page.
    const host = request.headers.host || "";
    const allowedHost = /^(?:localhost|127\.0\.0\.1)(?::[0-9]+)?$/i.test(host);
    const origin = request.headers.origin;
    if (!allowedHost || (origin && origin !== `http://${host}`) || request.headers["sec-fetch-site"] === "cross-site") {
      sendError(response, 403, "Forbidden");
      return;
    }
    if (session) {
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    }
    const url = new URL(request.url || "/", "http://127.0.0.1");

    if (session && url.pathname.startsWith("/api/") && (sessionExpired || !sessionAuthorized(request.headers.authorization))) {
      sendError(response, 401, "Unauthorized");
      return;
    }

    if (request.method === "OPTIONS") {
      sendJson(response, 204, {});
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/health") {
      sendJson(response, 200, session ? { ok: true, sessionModel: session.model } : { ok: true });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/profiles") {
      sendJson(response, 200, { profiles: HARNESS_PROFILES, probes: PROBES });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/models") {
      if (session) { sendError(response, 403, "Forbidden"); return; }
      await handleModels(url, response);
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/chat") {
      if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers["content-type"] || "")) {
        sendError(response, 415, "Content-Type must be application/json");
        return;
      }
      await handleChat(request, response);
      return;
    }

    if (request.method === "GET" || request.method === "HEAD") {
      serveStatic(response, url, request.method === "HEAD");
      return;
    }

    sendError(response, 404, "Not found");
  })().catch((/** @type {unknown} */ error) => {
    const message = error instanceof Error ? error.message : "Unexpected server error.";
    sendError(response, 500, "Request failed", session ? undefined : message);
  });
});

if (session) {
  server.on("listening", () => {
    const timer = setTimeout(() => {
      sessionExpired = true;
      for (const child of children) child.kill("SIGKILL");
      server.close();
      server.closeAllConnections();
    }, sessionLifetimeMs);
    timer.unref();
    server.once("close", () => clearTimeout(timer));
  });
}

if (isMain) {
  server.listen(port, "127.0.0.1", () => {
    console.log(`Queloucura API listening on http://127.0.0.1:${server.address().port}${session ? `/#session=${session.token}` : ""}`);
  });
}
