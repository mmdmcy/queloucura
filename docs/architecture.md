# Architecture

The app is a local JavaScript web tool with a small API server and a browser client, plain ES modules with no third-party dependencies and no build step.

## Runtime

- `src/server/server.js` exposes local API routes on `127.0.0.1:8787` and serves `index.html` and the `src/client/`, `src/core/` and `src/shared/` modules to the browser as they are.
- `src/client/main.js` renders the browser UI and keeps transcripts in memory.
- `src/shared/types.js` holds the shared JSDoc types.
- `src/core/harnessProfiles.js` defines simulated harness profiles.
- `src/core/probes.js` defines repeatable prompts for known failure modes.
- `src/core/metrics.js` contains deterministic diagnostics and stats helpers.
- `src/providers/` contains provider adapters for Ollama and OpenAI-compatible APIs.

## Data Flow

1. The browser sends a prompt, provider config, harness profile, and stress settings to `/api/chat`.
2. The server builds the system prompt from the selected profile.
3. The selected provider adapter sends the chat request to Ollama or a `/v1/chat/completions` endpoint.
4. The server calculates metrics and markdown diagnostics.
5. The browser renders the response, stats, and comparison rows.

## Privacy Shape

The server does not write transcripts, provider responses, uploads, or API keys to disk. The local API forwards an entered key to the chosen provider. Changing the provider or base URL clears the key field. Sending or comparing an existing conversation after changing the provider, base URL or model requires confirmation. Public repo hygiene is enforced through `.gitignore`; private notes, local env files, state, logs, uploads, and `AGENTS.md` are ignored.

The local server accepts browser requests only from its own origin and rejects
non-local Host names. Command-line clients can call it without an Origin header.
The environment API key is used only for the configured `OPENAI_BASE_URL`
(or the default OpenAI base); another base URL needs its own explicitly supplied
key. OpenAI-compatible requests do not follow redirects.

Temporary sessions listen on a random loopback port. The browser removes the
token from the URL fragment and keeps it in memory. All API requests require
that token. The server fixes the model and command at startup and refuses
provider overrides. Each request starts the command without a shell. It
inherits the server's environment and OS permissions. The command controls
where messages go and whether they are stored.
