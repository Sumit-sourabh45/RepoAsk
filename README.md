# RepoAsk

RepoAsk is a retrieval-augmented generation (RAG) app for exploring public JavaScript and TypeScript repositories. Submit a GitHub URL, ask a question in plain language, and get a streamed answer with links to relevant source files and line ranges.

## How it works

1. **Connect:** the Express API validates the GitHub URL and starts indexing the repository in the background.
2. **Parse and chunk:** supported source files are parsed with the TypeScript compiler API. The function-aware strategy extracts functions, classes, methods, and selected top-level code. Long chunks are split with overlap; a fixed-size fallback is available. A 40-line strategy is also implemented as a retrieval baseline.
3. **Embed and store:** Gemini creates 768-dimensional document embeddings. Code, symbols, file paths, line ranges, strategy, and vectors are stored in PostgreSQL with pgvector.
4. **Retrieve:** a question embedding is searched alongside PostgreSQL full-text and symbol matches. Reciprocal Rank Fusion combines the result lists.
5. **Answer and cite:** the retrieved code and repository context are sent to Gemini. The API streams answer tokens over Server-Sent Events (SSE), followed by citation links.

## Features

- Natural-language Q&A for public JavaScript and TypeScript repositories
- Function-aware AST chunking and fixed-size chunking strategies
- Hybrid semantic, keyword, and symbol retrieval
- Streaming answers, cancellation, and GitHub file-and-line citations
- Embedding request pacing and retry handling for transient API errors
- A benchmark comparing chunking strategies on a curated question set
- Optional interview mode in the ask API for design trade-offs and follow-up questions

## Tech stack

- **Frontend:** React, TypeScript, Vite
- **Backend:** Node.js, Express, TypeScript
- **Database:** PostgreSQL with the `pgvector` extension
- **AI:** Gemini embeddings and streaming text generation
- **Repository access:** `simple-git`

## Requirements

- Node.js compatible with the installed project dependencies
- PostgreSQL with `pgvector` enabled (Neon is supported)
- A Google Gemini API key with access to the configured embedding and chat models
- Git installed and available on `PATH` for repository cloning

## Local development

1. Install dependencies from the repository root:

   ```bash
   npm install
   npm install --prefix server
   npm install --prefix client
   ```

2. Configure the server environment:

   ```bash
   cp .env.example server/.env
   ```

   Set `DATABASE_URL` and `GEMINI_API_KEY` in `server/.env`. The other variables have defaults in `.env.example`.

3. Ensure the PostgreSQL database has the `vector` extension available, then initialize the schema:

   ```bash
   npm run db:init --prefix server
   ```

4. Start the API and Vite development server:

   ```bash
   npm run dev
   ```

   The API listens on port `3000` by default and Vite on port `5173`. The Vite development server proxies `/api` requests to the API.

5. Open the Vite URL, paste a public GitHub repository URL, wait for indexing to finish, and ask a question.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | Yes | PostgreSQL connection string. |
| `GEMINI_API_KEY` | Yes | Google Gemini API key used by embeddings and chat generation. |
| `GEMINI_EMBEDDING_MODEL` | No | Embedding model; defaults to `gemini-embedding-001`. |
| `GEMINI_CHAT_MODEL` | No | Chat model; defaults to `gemini-3.5-flash-lite`. |
| `PORT` | No | Express port; defaults to `3000`. |

See [`.env.example`](.env.example) for a template. Keep real credentials out of source control.

## API overview

### `POST /api/repos`

Start indexing a public GitHub repository. The JSON body accepts `url`, optional `force`, and optional indexing `strategies` (`function` and/or `fixed40`). Returns a repository ID and indexing status.

```json
{ "url": "https://github.com/tj/commander.js" }
```

### `GET /api/repos/:id`

Read repository indexing status and metadata. The client polls this endpoint while indexing is in progress.

### `POST /api/repos/:id/ask`

Ask a question and receive an SSE response. The JSON body accepts `question`, optional `strategy` (`function` or `fixed40`), and optional boolean `interviewMode`.

```json
{ "question": "How are subcommands registered?", "strategy": "function" }
```

SSE events include `token`, `citations`, `error`, and `done`.

### `GET /health`

Health-check endpoint used by the Render deployment configuration.

## Retrieval evaluation

The checked-in benchmark configuration is [`eval/questions.json`](eval/questions.json), and the recorded run is [`eval/results.json`](eval/results.json). It compares whether the expected file appears in the top five retrieved results for ten questions about the eleven core source files of `tj/commander.js`:

| Strategy | Hits | Recall@5 |
| --- | ---: | ---: |
| AST-based function chunking | 9 / 10 | 90% |
| Fixed 40-line baseline | 8 / 10 | 80% |

This is a small, repository-specific retrieval benchmark. It measures expected-file recall, not generated-answer correctness, citation faithfulness, latency, or performance across arbitrary repositories. Treat the 10-point difference as an observed result on this dataset, not a general guarantee.

To run the benchmark, configure `server/.env` and make sure the database is available:

```bash
npm run eval --prefix server
```

The evaluator also supports deterministic mock embeddings for a repeatable local run:

```bash
npm run eval --prefix server -- --mock
```

## Tests and builds

```bash
npm test --prefix server
npm run build --prefix server
npm run build --prefix client
```

The root `npm run build` builds both server and client.

## Deployment

The repository includes a Render Blueprint in [`render.yaml`](render.yaml). Create a Render Blueprint from this repository and provide `DATABASE_URL` and `GEMINI_API_KEY` as secrets. The service builds the client and server together and serves the built frontend from Express.

## Current scope and limitations

- Only public GitHub repositories with supported JavaScript/TypeScript source files are in scope.
- Indexing runs as a background task in the API process; it is not backed by a durable job queue.
- The evaluation set is small and measures retrieval by expected file, not answer quality.
- Citations point to GitHub `HEAD`; they are not pinned to the exact commit that was indexed.
- Retrieved code is supplied as model context, but RAG and citations do not guarantee that every generated statement is correct. Review cited source for important decisions.

