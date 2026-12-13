# Queloucura

Open-source JavaScript lab that runs one prompt through different chat harness profiles and flags signs of invented output: fake files, citations, sandbox results or broken Markdown.

It contains no proprietary prompts, policies or data. Commercial product names appear only where a third-party system is described.


## Layout

- `src/server/`: The Node server: the API and the UI files.
- `src/client/`: The browser app (`main.js`, `styles.css`).
- `src/core/`: Harness profiles, probe prompts, response metrics and their tests.
- `src/providers/`: Ollama and OpenAI-compatible chat clients.
- `src/shared/`: Shared types, as JSDoc comments.
- `index.html`: The page.
- `docs/`: [Architecture](docs/architecture.md), [product vision](docs/product-vision.md).
- `.env.example`: The settings the server reads from `.env`.


## Status

| Check                       | Linux |
|-----------------------------|-------|
| `npm test` (Node 24)        | Y     |
| `npm start` and the UI      | N     |
| A live Ollama or OpenAI call | N     |

Node 20.12 or newer is required, because the server loads `.env` with `process.loadEnvFile`.


## Use

```sh
cp .env.example .env
npm start
```

Open `http://127.0.0.1:8787`. The port is `PORT`.

With Ollama, start `ollama serve` and pull a model such as `llama3.1`. For an OpenAI-compatible API, set `OPENAI_BASE_URL` and `OPENAI_API_KEY`, choose "OpenAI-compatible" in the UI and set the same base URL and a model to test. An environment key is sent only to its configured base URL. A different provider can use a key entered in the UI. Redirects are refused.

| Command | Does |
|---------|------|
| `npm start` | Runs the server on `127.0.0.1:8787`. |
| `npm run dev` | The same, restarted when a file changes. |
| `npm test` | Runs the tests with `node --test`. |

Transcripts stay in the browser. The server writes no transcript log.


## Build

Nothing to build: no dependencies, no bundler. `npm install` is not needed.


## License

MIT, see [LICENSE](LICENSE).
