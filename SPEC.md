# SPEC — design-patterns-mcp

Engineering standards: this spec inherits `~/.claude/lib/standards/ENGINEERING-STANDARDS.md`
(ES-1..ES-99); departures are listed under `## Standards exceptions`.

Written 2026-12-04 from the code, README.md, QUICKSTART.md and CHANGELOG.md (task
UPG-2026120405a3). Upstream project: `apolosan/design_patterns_mcp` (MIT); this checkout is the
owner's fork. Anything inferred rather than stated is marked `ASSUMPTION:`.

## 1. Purpose and users

An MCP (Model Context Protocol) server that recommends software design patterns from a local
catalog of 700+ patterns (`data/patterns/*.json`). Users are MCP clients (Claude Code, Cursor,
other agents) that call its tools over stdio or Streamable HTTP.

## 2. Scope and non-goals

In scope: the catalog, its SQLite store (sql.js), keyword (TF-IDF/BM25), semantic (embedding),
hybrid and fuzzy-ranked search, pattern details, health reporting, the CLI that builds the
database, and the Docker image.

Non-goals: no UI (the HTTP mode serves JSON only), no user accounts, no writes from MCP clients,
no real LLM calls (`LLMBridge` returns placeholder text; see BR-9).

## 3. Domain glossary

- **Pattern**: one catalog entry (`id`, `name`, `category`, `description`, `when_to_use`,
  `benefits`, `drawbacks`, `use_cases`, `complexity`, `tags`, optional `examples`).
- **Category**: the pattern's family (GoF Creational, Microservices, AI/ML, ...).
- **Embedding**: a 384-dimension vector for a pattern; produced by Transformers.js
  (`Xenova/all-MiniLM-L6-v2`), Ollama, or the deterministic `simple-hash` fallback.
- **Strategy fallback**: the embedding factory's order transformers → ollama → simple-hash.
- **Canonical tools**: `find_patterns`, `search_patterns`, `get_pattern_details`,
  `count_patterns`, `get_health_status` (`src/mcp/canonical-tools.ts`).

## 4. Business rules

- **BR-1** The server exposes exactly the canonical tools; the tool list is pinned by
  `tests/contract/` and `tests/e2e/`.
- **BR-2** Every tool input is validated at the boundary (`src/utils/input-validation.ts`); a bad
  input returns an MCP error naming the field, never a stack trace (ES-2, ES-12).
- **BR-3** Search results are ranked with scores in [0, 1]; the fuzzy path is on by default
  (`ENABLE_FUZZY_LOGIC`).
- **BR-4** The pattern database is built by the CLI (`migrate`, `seed`,
  `generate-embeddings`, `setup-relationships`). At startup the server opens it writable, applies
  any pending migrations and seeds patterns that are missing (`skipExisting`); MCP clients never
  write to it.
- **BR-5** A database opened read-only, or with `fileMustExist`, whose file is missing fails at
  `initialize()` with an error naming the path. It never silently starts on an empty database.
- **BR-6** Writing the database file back (`DatabaseManager.close()` on a writable database) is
  atomic: the new image goes to a temporary file in the same directory and is renamed over the
  target, so a failed write leaves the previous file intact. The failure is logged and rethrown.
- **BR-7** Every outbound network call (Ollama embeddings and health probe) has a timeout.
  Transient failures (network error, timeout, HTTP 408/429/5xx) are retried a bounded number of
  times with backoff; permanent failures (other 4xx, malformed body) are not retried. Each
  failure is logged with its cause.
- **BR-8** An embedding response is validated before use: a non-empty array of finite numbers.
  Anything else is an error naming the provider, never a `TypeError` from a missing field.
- **BR-9** `LLMBridge` makes no network call; with `ENABLE_LLM=true` it returns placeholder
  responses and its health check says so.
- **BR-10** A Transformers.js load failure is logged with its cause and the strategy reports
  unavailable, so the factory falls back; a later call may retry the load, at most
  `MAX_INIT_ATTEMPTS` (3) times per process.
- **BR-11** HTTP mode binds `127.0.0.1` unless `HTTP_BIND_HOST` says otherwise, and requires
  `HTTP_AUTH_TOKEN` (Bearer or `x-api-key`) on every route when the token is set (ES-13).
- **BR-12** Migrations are read from `<package root>/migrations` (resolved from the module's
  location, like `data/`), never relative to the process cwd, because MCP clients start the
  server from any directory. The directory ships in the npm package (`files`). A missing
  migrations directory is logged as an error naming the path and is never created.

## 5. Functional requirements

- **FR-1** `find_patterns(query, categories?, maxResults?, programmingLanguage?)` returns ranked
  recommendations with confidence and justification. Accept: contract tests.
- **FR-2** `search_patterns(query, searchType: keyword|semantic|hybrid, category?, limit?)`.
  Accept: `tests/unit/search-args-contract.test.ts`.
- **FR-3** `get_pattern_details(patternId)` returns the pattern, code examples and relationships.
- **FR-4** `count_patterns(includeDetails?)` returns totals, optionally per category.
- **FR-5** `get_health_status` and HTTP `GET /health` return the health report (database,
  embeddings, vector ops, LLM bridge) with an HTTP status mapped from the overall state.
- **FR-6** CLI: `design-patterns-migrate`, `-seed`, `-embeddings`; `integrity-check`.
- **FR-7** The test gate (`pnpm test` / `vitest run`) is self-contained: a fresh checkout with
  installed dependencies builds `dist/` and the pattern database before the suites run, and each
  test worker uses its own database copy. Accept: gate green on a clean checkout.

## 6. Data model and sources of truth

- Source of truth: `data/patterns/*.json` (committed). `data/design-patterns.db` is a build
  artefact (git-ignored), rebuilt by `bun run db:setup` or the test global setup.
- Schema: `migrations/*.sql` (mirrored in `src/db/migrations/`), tables `patterns`,
  `pattern_embeddings`, `pattern_relationships`, `pattern_implementations`, sparse index tables.

## 7. External integrations and failure behaviour

| Integration | Used for | Failure behaviour |
| --- | --- | --- |
| Hugging Face hub via `@xenova/transformers` | downloading the embedding model on first use | load failure logged (BR-10); fall back to Ollama / simple-hash |
| Ollama (`http://localhost:11434`) | optional embeddings | timeout + bounded retry (BR-7), validated body (BR-8), then fallback |
| Redis (optional, `ENABLE_MULTI_LEVEL_CACHE`) | L3 cache | ASSUMPTION: optional; unavailable Redis degrades to in-process cache |

## 8. Edge cases and error handling

- Missing database file in read-only mode → BR-5 error at startup.
- Server started from a directory other than the package root → migrations and patterns still
  resolve from the package (BR-12).
- Empty or corrupt embedding response → BR-8 error, strategy fallback.
- Unknown pattern id → MCP error "pattern not found".
- Rate limiting per client key in HTTP mode (`src/utils/rate-limiter.ts`).

## 9. Non-functional requirements

- Security: no secrets in the repo (ES-10); HTTP auth per BR-11; dependency advisories patched
  (bun audit) as part of each upgrade cycle.
- Observability: structured logs via `src/services/logger.ts` to stderr (stdout is the MCP
  stdio channel and must carry only JSON-RPC).
- Performance: keyword search answers in well under 1 s on the full catalog
  (`tests/performance/`).

## 10. Deployment and environments

- Local: `bun install && bun run db:setup`, then `bun dist/mcp-server.js` (stdio) or
  `TRANSPORT_MODE=http`.
- Docker: `Dockerfile` / `docker-compose.yml`, `entrypoint.sh` builds the database unless
  `SKIP_DB_SETUP=true`.
- Env vars: see README "Environment Variables" and `.env.example`.

## 11. Open questions

- OPEN QUESTION: whether to migrate `@xenova/transformers` (v2, unmaintained, pulls protobufjs 6
  and sharp 0.32) to `@huggingface/transformers` v3. Until then the vulnerable transitive
  packages are pinned forward with `overrides` (see CHANGELOG).

## Standards exceptions

- ES-1: the README names the upstream public GitHub repo; it is an open-source project and names
  no production host.

## Change log

- 2026-12-04 (UPG-2026120405a3): spec written; BR-5..BR-8, BR-10 and FR-7 added with the
  upgrade cycle's fixes.
