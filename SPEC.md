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
  An in-memory (`:memory:`) database is never written to a file. A symlinked path is resolved
  first, including one whose target does not exist yet (the link survives, its target is
  written), and the temp file is created with the replaced file's permission bits. Because the
  file is replaced by rename, the directory must be writable, and the owner/group and any hard
  links of the old file are not carried over.
- **BR-7** Every outbound network call (Ollama embeddings and availability probe) has a timeout.
  Transient embedding failures (network error, timeout, HTTP 408/429/5xx) are retried a bounded
  number of times with backoff; permanent failures (other 4xx, malformed body) are not retried.
  The availability probe (`isAvailable`, 5 s) is not retried: it answers "use a fallback" fast.
  Each failure is logged with its cause.
- **BR-8** An embedding response is validated before use: a non-empty array of finite numbers.
  Anything else is an error naming the provider, never a `TypeError` from a missing field.
- **BR-9** `LLMBridge` makes no network call; with `ENABLE_LLM=true` it returns placeholder
  responses and its health check says so.
- **BR-10** A Transformers.js load failure is logged with its cause and the strategy reports
  unavailable, so the factory falls back; a later call may retry the load, at most
  `MAX_INIT_ATTEMPTS` (3) times per process. The load state is shared by every strategy
  instance (the factory creates them freely), each attempt is bounded by `INIT_TIMEOUT_MS`
  (120 s), and a download that outlives its attempt's timeout is awaited by the next attempt,
  never duplicated.
- **BR-11** HTTP mode binds `127.0.0.1` unless `HTTP_BIND_HOST` says otherwise, and requires
  `HTTP_AUTH_TOKEN` (Bearer or `x-api-key`) on every route when the token is set (ES-13).
  A wrong, cut or empty token is a 401, and a Bearer token is read before `x-api-key`. Tests:
  `tests/e2e/mcp-server-http.test.ts`, which fails when the check is removed.
- **BR-12** Migrations are read from `<package root>/migrations` (resolved from the module's
  location, like `data/`), never relative to the process cwd, because MCP clients start the
  server from any directory. The directory ships in the npm package (`files`). A missing
  migrations directory is logged as an error naming the path and is never created, and
  `migrate()` rejects with that error, so startup fails at the cause instead of later with
  "no such table".
- **BR-13** The `simple-hash` fallback embedding has one implementation
  (`simpleHashEmbedding` in `src/strategies/embedding-strategy.ts`), used for stored pattern
  vectors and for query vectors alike, so the two always agree. Pinned by
  `tests/unit/simple-hash-embedding-consistency.test.ts`.
- **BR-14** Hybrid search uses one `DynamicAlphaTuner` and recommendations one
  `RecommendationBuilder` (`src/handlers/`); `PatternMatcher` delegates to them rather
  than keeping copies. The merge keeps each caller's ranking: a 1-2 word query is "specific"
  above specificity 0.1 (one specific word) for the hybrid handler and above 0.2 (two words) for
  `PatternMatcher`, as on master. Delegating to `RecommendationBuilder` adds `semanticScore` and
  `keywordScore` to PatternMatcher's recommendations (fields master did not return); the MCP tool
  adapter maps them away, so tool output is unchanged. Pinned by `tests/unit/search-handlers.test.ts`.
  The per-step helpers are shared the same way: `toSemanticMatch` (semantic handler),
  `buildKeywordReasons` (keyword handler) and `mergeHybridMatches` / `blendScores` (hybrid
  combiner). Each caller passes its own keyword-score normalisation to `mergeHybridMatches`
  (the handler's scores are already in [0, 1]; PatternMatcher's raw score is divided by 10),
  so neither ranking changes. Pinned by `tests/unit/search-shared-helpers.test.ts`, including
  PatternMatcher's own scale (a raw keyword score of 6 blends as 0.6). PatternMatcher's weights:
  with `useHybridSearch` off, the config's `semanticWeight` / `keywordWeight` scale each source;
  with it on, the tuner's alphas scale and merge them (the tuner always returns finite alphas, so
  master's `?? config` fallback in the merge was unreachable). Pinned in the same file.
- **BR-15** Every process resolves its paths the same way. The database is `DATABASE_PATH` when
  set and non-empty (whitespace trimmed), else `<package root>/data/design-patterns.db`
  (`resolveDatabasePathFromEnv`); the catalog is `<package root>/data/patterns`. This holds for
  the server (`MCPServerConfigBuilder.fromEnvironment`) and for every CLI bin (`migrate`, `seed`,
  `generate-embeddings`, `setup-relationships`, `integrity-check`). Before, the bins ignored
  `DATABASE_PATH` and used `./data/...` of the cwd, so a globally installed bin built or checked
  the wrong database, and the server used the value untrimmed, so `"/srv/dp.db "` opened a
  different file from the one the bins built.
  Pinned by `tests/unit/cli-paths.test.ts` (runs the compiled bins from a foreign cwd) and
  `tests/unit/path-resolver.test.ts`.
- **BR-16** A catalog file is one of three layouts: a JSON array of patterns (canonical), a
  `{ "patterns": [...] }` container, or a single pattern object. One parser,
  `extractPatternEntries` (`src/utils/pattern-schema-validation.ts`), serves the seeder and the
  relationship integrity checker. The checker had its own copy without the array layout, so
  it never matched a real catalog file and labelled every broken reference `Unknown`. A file
  it cannot read or parse, one whose JSON has no known layout, or a missing catalog directory,
  is logged as a warning naming it (the seeder reports it as a failure, BR-26);
  the labels degrade to `Unknown` and the check still runs. Pinned by
  `tests/unit/relationship-integrity-file-map.test.ts`.
- **BR-17** Telemetry never keeps a process alive or leaks process listeners. A
  `TelemetryService`'s 60 s flush timer is unref'd; each instance adds one `beforeExit` listener,
  and `dispose()` (idempotent) stops the timer, removes the listener and flushes once. A flush
  that throws is logged as an error, never thrown out of the timer or exit hook. A flush logs
  its "Periodic telemetry flush" line only when events arrived since the last flush (an idle
  server used to repeat it every minute for the 24 h retention window). Importing the
  module creates no instance. Before, an unused global instance was built at import with a
  ref'd timer, so the server (which imports it through the container) and any process that
  imported it never exited on its own, and every instance added a listener that was never
  removed (the gate's `MaxListenersExceededWarning`). Pinned by
  `tests/unit/telemetry-service-lifecycle.test.ts`.
- **BR-18** The server runs however it is launched and stops cleanly when its stdio client goes
  away. `isMainModule` (`src/core/path-resolver.ts`) compares real paths, so the bin started
  through a symlink (npm and npx install bins as symlinks) or from a path with URL-escaped
  characters runs `main()`; before, it compared `import.meta.url` with `file://<argv[1]>` and
  such a launch exited 0 without starting. In stdio mode, stdin EOF runs the same graceful
  shutdown as SIGTERM (database closed and written back per BR-6, "Server stopped" logged) and
  exits 0. One handler, `createShutdownHandler` (`src/mcp-server.ts`), serves SIGINT, SIGTERM and
  stdin EOF: it runs `stop` once even when a signal arrives while the first stop is running,
  exits 0 on success and 1 on failure with the cause logged. The stop is bounded: if it has not
  settled within `SHUTDOWN_TIMEOUT_MS` (positive integer ms, default 10000; an unset or invalid
  value means the default) the handler logs an error naming the trigger and exits 1, so a hung
  database close or transport close cannot keep the process alive. A trigger that arrives while
  a shutdown runs is logged as a warning and does not run `stop` again. Pinned by
  `tests/unit/server-entrypoint.test.ts`. `stop` first stops the HTTP listener (running requests
  get 3 s to finish, or half of a shorter `SHUTDOWN_TIMEOUT_MS`, then their connections are closed
  and that is logged), then the MCP server,
  then the database; a step that fails is logged and the next ones still run, so the database is
  always closed and written back, and the first error is rethrown. Before, the HTTP listener was
  never stopped: requests kept arriving on a closed database. Pinned by
  `tests/unit/server-lifecycle-failures.test.ts` and `tests/e2e/mcp-server-http.test.ts`.
- **BR-19** Every log line at or above the level is written to stderr when it is logged, in
  order. Both global loggers (`logger` in `src/services/logger.ts`, `structuredLogger` in
  `src/utils/logger.ts`) take their level from `LOG_LEVEL`, and the container's logger from the
  config's `logLevel`, through one parser, `parseLogLevel` (`src/strategies/logging-strategy.ts`;
  case and whitespace ignored, unknown names fall back to INFO, or ERROR for the container as
  before). `MCPServerConfigBuilder.fromEnvironment` reads `LOG_LEVEL` through the same parser
  (`fatal` becomes `error`, the strictest config level), so `LOG_LEVEL=DEBUG` reaches every
  logger (`tests/unit/config-log-level.test.ts`). Before, the two global loggers buffered debug/info/warn lines until 100 had piled up
  and never flushed at exit, so most warnings (skipped catalog files, malformed examples, model
  load failures) were lost, and both ignored `LOG_LEVEL`. Pinned by
  `tests/unit/logger-delivery.test.ts`.
- **BR-20** The multi-level cache (`src/services/multi-level-cache.ts`; not wired into a request
  path, §11) is best-effort but never silent: every L2 (Redis) and L3 (SQLite) failure (setup,
  connect, read, write, delete, clear, stats, shutdown, an unreadable stored entry) is logged as
  a warning naming the level, the operation, the key where there is one, and the cause, and the
  call still answers from the other levels. L2 enabled without the `redis` or `ioredis` package
  is logged once as "L2 disabled". An L3 whose table setup fails is switched off, so later calls
  do not fail again on the missing table. Before, each of these was an empty `catch`. Pinned by
  `tests/unit/multi-level-cache-failures.test.ts`.
- **BR-21** The search and count tools have one implementation each (`runFindPatternsTool`,
  `runSearchPatternsTool`, `runCountPatternsTool` in `src/mcp/tool-handlers.ts`), called by the
  stdio server and by the exported `createHttpToolHandlers`, so the two cannot drift. A bad
  `count_patterns` input keeps the validator's error naming the field (BR-2); only a database
  failure becomes `McpError(InternalError, "Pattern count failed: <cause>")`. Before, the HTTP
  copy let a database failure escape as a raw `Error`, and the stdio copy wrapped the validator's
  error as InternalError. Pinned by `tests/unit/tool-handlers-shared.test.ts` and
  `tests/e2e/mcp-server-binary.test.ts`.
- **BR-22** `DatabaseManager.execute`, `query` and `queryOne` share one prepared-statement path
  (`runPrepared`): the pooled statement is bound, stepped and reset for reuse even when a step
  fails, and a failure is logged as `<Execute|Query> failed: <sql>` with the cause and rethrown.
  `transaction()` rolls back only a transaction its own `BEGIN` opened, and a `ROLLBACK` that
  fails is logged as a warning while the caller still gets the error that failed the
  transaction. Before, a failed `BEGIN` (a nested call) still ran `ROLLBACK`, which ended the
  outer transaction, and the outer `ROLLBACK` then threw "no transaction is active", hiding the
  cause. `getStats()` logs a failure as a warning and returns zeroed stats whose `error` is
  `Failed to get stats: <cause>` (it was silent and read `Error: ...`).
  Pinned by `tests/unit/database-manager-statements.test.ts`.
- **BR-23** HTTP mode serves every request. `/mcp` accepts only `POST`: any other method (a
  client's `GET` for an SSE stream, `DELETE` for a session) is answered `405`, `Allow: POST`, a
  JSON-RPC error body, and builds no server; served as an instantly-closed stream, the SDK client
  re-opened its GET about once a second while connected. Each `POST /mcp` gets its own stateless
  transport and its own MCP `Server` (`createMcpServer`, built by the server's
  `createProtocolServer` with the same handlers stdio uses), closed after the JSON response, because
  the SDK allows one transport per Server. Before, the one Server was connected again per request,
  so only the first request after start worked: every later one failed "Already connected to a
  transport" and bun answered 500 with its development error page (stack and cwd). `Bun.serve`
  now runs with `development: false` and an `error` handler that logs "HTTP request failed" with
  the cause and answers `{"error":"Internal server error"}` (500). Pinned by
  `tests/unit/http-transport-requests.test.ts` and, under bun with BR-11's token checks,
  `tests/e2e/mcp-server-http.test.ts`.
- **BR-24** Tool calls are limited per client key and tool (`src/utils/rate-limiter.ts`): a token
  bucket of 20 refilled at 60 per minute, and at most `MAX_CONCURRENT_REQUESTS` running at once. A
  call needs a whole token. A refused call holds no slot; it used to release one that belonged to a
  running call, so the concurrency limit gave way after one refusal. The refusal names the real
  wait ("Try again in 1 seconds"; it said 60). A bucket that is idle and full again is dropped, at
  most once a minute; client keys come from HTTP headers and the map only grew. The configured
  "per hour" limit was never enforced and is removed. Pinned by
  `tests/unit/rate-limiter-slots.test.ts`.
- **BR-25** A migration that fails changes nothing. Each attempt, with its tracking row, runs in one
  transaction, so a failure undoes all of it, a dropped or altered table included. (The old rollback dropped every
  object the migration names, and the migrations re-declare tables `IF NOT EXISTS`, so it dropped
  existing tables with their rows.) `PRAGMA foreign_keys` has no effect inside a transaction, so a
  migration cannot switch it. Every statement of the DOWN section and of the tracking-table SQL
  runs (only the first did, so `rollback` left tables behind and `idx_migrations_executed_at` was
  never created). A migration file that cannot be read fails `migrate()` before anything runs; it
  used to be left out. So do two files with one id, since the second would never run. Pinned by
  `tests/unit/migration-failures.test.ts`.
- **BR-26** Seeding survives a bad catalog entry and reports it. `seedAll` never rejects: a file
  that cannot be read or has an unknown layout, an invalid pattern, or a malformed implementation
  or relationship is logged and listed in `errors` with `success: false`, and the rest is seeded
  (one unparseable file used to lose the whole catalog). A catalog without any pattern is a
  failure too. A well-formed relationship to a pattern that does not exist is only a warning.
  Files are read in name order, so the first definition of a duplicated id that the database
  accepts is the pattern, its implementations included, on every file system. Seeding
  again leaves an existing pattern as it is, implementations included (it added a second copy of
  each implementation), so a corrected entry of a stored pattern needs a rebuilt database; a
  malformed entry is still reported on every run, and the error names a field of the wrong type
  without quoting the entry. `complexity` must be text and `createdAt`/`updatedAt`, when set,
  dates; a definition refused for these contributes nothing, relationships included. At startup the server
  stops with the cause when a migration fails or the database holds no pattern after seeding;
  when seeding failed in part it logs an error and starts with what it has. Both results used to
  be ignored. Pinned by `tests/unit/seeder-failures.test.ts` and
  `tests/unit/server-lifecycle-failures.test.ts`.
- **BR-27** A CLI bin exits 0 only when its work succeeded and was saved. A failed migration, a
  catalog entry that did not seed (the rest is kept), or a database file that could not be written
  back makes it exit 1 with the cause; each of these used to exit 0. `db:setup` stops at its first
  failing step and exits with that failure (it ended in `|| true`). `generate-embeddings` replaces
  the saved embeddings in one transaction once every new one exists, so a failure keeps them (it
  deleted them first). `integrity-check` opens only an existing database (BR-5) and writes it only
  with `--fix`, exits 1 when a reference is broken or remains broken after `--fix`, and with
  `--json` prints one JSON document on stdout and nothing else (nothing at all when `--schema`
  fails first; that report goes to stderr). Pinned by `tests/unit/cli-failures.test.ts`.
- **BR-28** The embedding circuit breaker closes after `successThreshold` successes counted from
  the start of that recovery; successes from before the outage no longer count. Pinned by
  `tests/unit/circuit-breaker.test.ts`.

## 5. Functional requirements

- **FR-1** `find_patterns(query, categories?, maxResults?, programmingLanguage?)` returns ranked
  recommendations with confidence and justification. Accept: contract tests.
- **FR-2** `search_patterns(query, searchType: keyword|semantic|hybrid, category?, limit?)`.
  Accept: `tests/unit/search-args-contract.test.ts`.
- **FR-3** `get_pattern_details(patternId)` returns the pattern, code examples and relationships.
  Malformed examples JSON, a non-object examples value, or an entry without string `code` is
  logged as a warning with the pattern id and skipped entry by entry; it never fails the tool.
  Accept: `tests/unit/pattern-details-formatter.test.ts`. Similar-pattern suggestions
  (`SemanticSearchService.findSimilarPatterns`) map results through the same `toSearchResult`
  as semantic search: tags are kept and `searchTime` is a duration in ms, never a timestamp.
  Accept: `tests/unit/semantic-similar-patterns.test.ts`.
- **FR-4** `count_patterns(includeDetails?)` returns totals, optionally per category.
- **FR-5** `get_health_status` and HTTP `GET /health` return the health report (database,
  embeddings, vector ops, LLM bridge) with an HTTP status mapped from the overall state. Each
  check runs under its own timeout, its timer is cleared when it settles, and its duration is
  reported; a check that times out is reported unhealthy, not left pending. Accept:
  `tests/unit/health-check-service-timeouts.test.ts`. A bad `checkName` or `tags` value, or a
  `checkName` no check has, is the caller's error naming it (BR-2), not an InternalError. Accept:
  `tests/unit/server-lifecycle-failures.test.ts`.
  The database check times one `COUNT(*)` on each core table (`patterns`,
  `pattern_relationships`, `pattern_embeddings`); a probe query that fails makes the check
  DEGRADED, is listed in `details.performance.failedQueries` and logged, and is never timed
  (it used to query the non-existent `relationships` and `vectors` tables and record a made-up
  100 ms each). The embedding-coverage check has one provider (`createDatabaseCoverageProvider`)
  for the server and the container; a failed pattern count makes the check UNHEALTHY with the
  cause, never coverage against 0 patterns (which read an empty store on a broken database as
  100%). Accept: `tests/unit/database-health-check-performance.test.ts`,
  `tests/unit/embedding-coverage-provider.test.ts`.
  A check that throws becomes one UNHEALTHY result built by `failedCheckResult`
  (`src/health/types.ts`) for the service's runner and the embedding checks:
  `<label> failed: <cause>`, where a thrown non-Error keeps its string form (it used to read
  "Unknown error"). Accept: `tests/unit/health-failed-result.test.ts`.
- **FR-6** CLI: `design-patterns-migrate`, `-seed`, `-embeddings`; `integrity-check`.
- **FR-7** The test gate (`pnpm test` / `vitest run`) is self-contained: a fresh checkout with
  installed dependencies builds `dist/` and the pattern database before the suites run, and each
  test worker uses its own database copy. A database build step that fails or times out removes
  the partial file, so the next run rebuilds it. Accept: gate green on a clean checkout;
  `tests/unit/global-setup-db-build.test.ts`.

## 6. Data model and sources of truth

- Source of truth: `data/patterns/*.json` (committed). `data/design-patterns.db` is a build
  artefact (git-ignored), rebuilt by `bun run db:setup` or the test global setup.
- Schema: `migrations/*.sql`, the only copy (`src/db/migrations/`, unused and drifted from it, was
  removed 2026-12-30), tables `patterns`,
  `pattern_embeddings`, `pattern_relationships`, `pattern_implementations`, sparse index tables.

## 7. External integrations and failure behaviour

| Integration                                 | Used for                                     | Failure behaviour                                                                        |
| ------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Hugging Face hub via `@xenova/transformers` | downloading the embedding model on first use | load failure logged (BR-10); fall back to Ollama / simple-hash                           |
| Ollama (`http://localhost:11434`)           | optional embeddings                          | timeout + bounded retry (BR-7), validated body (BR-8), then fallback                     |
| Redis (`REDIS_*`)                           | L2 of the multi-level cache                  | Not wired: no request path uses the multi-level cache (§11), so Redis is never contacted |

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
  stdio channel and must carry only JSON-RPC). Every text log line has one format
  (`formatTextLogLine` in `src/strategies/logging-strategy.ts`) and is colourised only on a
  TTY; a rethrown error keeps the original as `cause`. Accept: `tests/unit/log-line-format.test.ts`.
  A caught value becomes an `Error` through one helper, `toError` (`src/utils/type-guards.ts`;
  `tests/unit/to-error.test.ts`). Log lines are written at once and follow `LOG_LEVEL` (BR-19).
  A best-effort fallback still logs why it fell back: the vector index probe
  (`hasVectorIndex`, `tests/unit/vector-index-probe.test.ts`) and each adaptive-compression
  technique that fails (`tests/unit/advanced-embedding-compressor.test.ts`) log a warning with
  the cause; both used to be empty `catch` blocks.
- Embedding compression: both compressors quantize through one `affineQuantize` and restore
  through one `dequantizeLinear` (`src/services/embedding-compressor.ts`). A constant embedding
  (every value equal) keeps a finite scale (|value|, or 1 for zero) and zero point 0 and
  round-trips exactly; it once gave scale 0 and a non-finite zero point
  (`tests/unit/affine-quantize.test.ts`).
- Batch embedding (`EmbeddingServiceAdapter.generateEmbeddings`), with or without the circuit
  breaker, goes through one `embedInBatches`: a batch that fails, or answers a different number
  of vectors than it was given texts, is logged with the cause and embedded text by text, so
  every embedding stays aligned with its text. With no strategy initialized both paths reject
  "Embedding strategy not initialized"; the breaker path used to return no embeddings, and the
  caller cached `undefined` (`tests/unit/embedding-adapter-batches.test.ts`).
- Caches: `CacheService` and `MultiLevelCache` share one key hash (`hashCacheKey`, FNV-1a), one
  search key (`searchResultsKey`), one size estimate, one `getStats` entry snapshot and one guard
  per cached value kind, all in `src/services/cache.ts`; a cached embedding containing NaN is a
  miss. Pinned on both caches by `tests/unit/cache-shared-helpers.test.ts`.
- Hybrid search telemetry: `search_start` and `search_error` carry one context (query cut to
  100 chars, context id, strategy, user, session); `search_error` adds the cause
  (`tests/unit/hybrid-search-telemetry.test.ts`).
- Graph build (`GraphVectorService.buildKNNGraph`): patterns sharing a category get a 0.15 edge,
  a shared tag a 0.1 edge, summed when both hold. A malformed tags or embedding JSON row is
  logged with its pattern id and skipped; it used to abort the whole build
  (`tests/unit/graph-vector-metadata-edges.test.ts`).
- Performance: keyword search answers in well under 1 s on the full catalog
  (`tests/performance/`).

## 10. Deployment and environments

- Local: `bun install && bun run db:setup`, then `bun dist/mcp-server.js` (stdio) or
  `TRANSPORT_MODE=http`.
- Docker: `Dockerfile` / `docker-compose.yml`, `entrypoint.sh` builds the database unless
  `SKIP_DB_SETUP=true`. The entrypoint's log lines and the setup steps' output go to stderr, so
  stdout carries only the exec'd server's JSON-RPC (§9); `DATA_DIR` defaults to `/app/data`.
  Pinned by `tests/unit/docker-entrypoint.test.ts`.
- Env vars: see README "Environment Variables" and `.env.example`. The README table is true: a
  variable it lists as working is read by the code, and one with no effect is marked "Not
  wired" (pinned by `tests/unit/readme-env-vars.test.ts`).
- Runtime: Node.js >= 20.9.0 (`engines`) or Bun; `bun.lock` is the canonical lockfile. The floor
  is set by the runtime dependency sharp 0.35.6 (`engines.node >=20.9.0`), the first sharp line
  without the libvips/libheif advisories (GHSA-f88m-g3jw-g9cj, GHSA-rgj7-g3m4-5g8c). Dev-only
  tools (eslint 10, vite 8 via vitest) need more, below; they never reach a consumer install.
  Development (lint, tests) needs a Node that eslint 10 supports (`^20.19.0 || ^22.13.0 || >=24`);
  the tests and `eslint.config.mjs` also use `import.meta.dirname` (Node >= 20.11).
  HTTP mode runs only under bun (`Bun.serve`), so the gate needs `bun` on PATH for
  `tests/e2e/mcp-server-http.test.ts` (BR-23); it fails with that message when bun is missing.

## 11. Open questions

- OPEN QUESTION: whether to migrate `@xenova/transformers` (v2, unmaintained, pulls protobufjs 6
  and sharp 0.32) to `@huggingface/transformers` v3. Until then the vulnerable transitive
  packages are pinned forward with `overrides`, each forced past the range transformers 2.17.2
  declares. Proof the real pipeline still works with them:
  `tests/integration/transformers-real-pipeline.test.ts` (real model, no mocks).
  - `protobufjs` ^6 -> ^7.6.6 (via onnxruntime-web > onnx-proto): 6.11.4 had GHSA-xq3m-2v4x-88gg
    (critical, <6.11.6), and GHSA-66ff-xgx4-vchm, -75px-5xx7-5xc7, -jvwf-75h9-cwgg, -685m-2w69-288q
    (high, <=7.5.5), GHSA-wcpc-wj8m-hjx6 (high, <=7.6.0), GHSA-f38q-mgvj-vph7 (<=7.6.2) and others.
    Most have no 6.x fix, so 7.6.x is the only clean line. (The older CVE-2023-36665 is not the
    reason; 6.11.4 already had that fix.)
  - `sharp` ^0.32 -> ^0.35.6: GHSA-f88m-g3jw-g9cj (high, <0.35.0) and GHSA-rgj7-g3m4-5g8c (high,
    <0.35.4). sharp 0.35 also ships prebuilt binaries, so Transformers.js loads under bun.
  - `@hono/node-server` -> ^2.1.11 (via @modelcontextprotocol/sdk, which declares
    `^1.19.9 || ^2.0.5`): the newest 1.x (1.19.19) still has GHSA-rmxm-3fg6-px4f (<2.1.3).
- OPEN QUESTION: embedding model consistency. Stored vectors are produced by whichever strategy
  was available when `generate-embeddings` ran, and query vectors by whichever is available at
  runtime. If they differ (e.g. stored `simple-hash`, runtime Transformers.js), semantic scores are
  meaningless. Should the server compare the stored model name with the runtime one and refuse
  semantic search on a mismatch, or re-embed?
- Resolved 2026-12-17 (BR-18): the stdio server did not exit on stdin EOF. The cause was the
  telemetry timer (BR-17), not a choice; it now shuts down gracefully on EOF, which the MCP
  stdio shutdown sequence (close stdin, then SIGTERM) expects first.
- OPEN QUESTION: the HTTP client key (BR-24) is the first `X-Forwarded-For` address, else
  `X-Api-Key`, else `X-Real-IP`. A client that reaches the port directly can send any value and so
  get a fresh bucket. With the default `127.0.0.1` bind only local processes can, and
  `HTTP_AUTH_TOKEN` keeps strangers out otherwise. Should forwarded headers be trusted only from a
  configured proxy? That needs the deployment's proxy addresses.
- OPEN QUESTION: five documented settings have no effect. `CACHE_MAX_SIZE` and `CACHE_TTL` are
  never read; `ENABLE_GRAPH_AUGMENTATION`, `EMBEDDING_COMPRESSION` and `ENABLE_MULTI_LEVEL_CACHE`
  are parsed by `MCPServerConfigBuilder` into config fields that nothing consumes. The
  multi-level cache (`src/services/multi-level-cache.ts`, with optional Redis via `REDIS_*`) is
  registered in the container and never resolved, so no request path uses it. Should these be
  wired in or removed? Until decided the docs mark them "Not wired".

## Standards exceptions

- ES-1: the README names the upstream public GitHub repo; it is an open-source project and names
  no production host.

## Change log

- 2026-12-04 (UPG-2026120405a3): spec written; BR-5..BR-8, BR-10 and FR-7 added with the
  upgrade cycle's fixes.
- 2026-12-04 (UPG-2026120405a3), by commit:
  - `e4323a4` §9 Security: bun audit 135 -> 0 advisories; `overrides` for `@hono/node-server`,
    `protobufjs` and `sharp`. sharp 0.35 ships prebuilt binaries, so Transformers.js now loads
    (BR-10 path). eslint 10 flat config. `engines.node` >= 20.9.0 (§10).
  - `9d96e54` FR-7: global setup builds `dist/` and the database; each test file gets its own
    temp dir, so parallel files no longer delete each other's database.
  - `3314a86` §9 Observability: rethrown errors keep `cause`. BR-2: `parseTags` no longer
    turns an object tag into `"[object Object]"`; `Result.unwrap` always throws an `Error`.
    Dead code removed.
  - `1092706` BR-13, BR-14, FR-5 and §9 log format: duplicated logic merged into one symbol each.
    This fixed a drifted simple-hash copy in `SemanticSearchService`, a health-check timer leak,
    and a second `DynamicAlphaTuner` whose thresholds had drifted.
  - `d50c086` BR-5, BR-6 (including `:memory:`), BR-7, BR-8, BR-10.
  - `95d8f5c` BR-4 corrected (the server migrates and seeds at startup), BR-12 added.
  - Review fixes (D11): BR-14 per-caller threshold (the D4 merge had moved PatternMatcher onto
    the handler's 0.1); BR-10 bound made per process across instances, with no duplicate
    download after a timeout; BR-6 keeps symlinks and file mode; FR-7 `tests/temp/` ignored.
    Second review nits: BR-6 follows a not-yet-existing symlink target and creates the temp file
    with the old mode; BR-7 probe wording; BR-14 added fields noted; §10 development Node floor.
  - Supervisor review: BR-12 `migrate()` rejects on a missing directory; FR-7 a failed DB build
    removes the partial file; `Result.unwrap` describes a circular or BigInt payload without
    throwing; `FuzzyHealthCheck.check()` rejects (never throws) when a sub-check fails; §10
    names the runtime driver of the Node floor; §11 cites the advisory behind each override and
    the real-pipeline test.
- 2026-12-11 (UPG-20261211aa97), second upgrade cycle:
  - `f01ede3` §9 Security: typescript-eslint 8.75.0; `bun audit` 0 -> 0.
  - `f3b621b` BR-14: PatternMatcher's semantic mapping, keyword reasons and hybrid merge
    delegate to the handlers' helpers; its local copies of the search types are gone
    (jscpd 3 clones -> 0).
  - `df678f4` FR-5: one embedding-coverage provider; a failed count is UNHEALTHY.
  - `3ce2e70` FR-5: the database probe queries the real tables; failures are DEGRADED and logged.
  - `ec02023` BR-15, BR-16 added: CLI bins honour `DATABASE_PATH` and the packaged catalog; the
    integrity checker reads every catalog layout and logs skipped files.
  - `16ee9fc` FR-3: malformed examples are logged and skipped entry by entry.
  - `d4df5af` §10, §11: README/QUICKSTART env tables corrected; the no-op settings recorded.
  - Review fixes (D11): SPEC header restored and the §11 question moved into §11; §7 Redis row
    marked not wired; README feature/test-count claims corrected; BR-15 server trims
    `DATABASE_PATH` like the bins; BR-16 parser moved to `src/utils/`, unknown layouts logged
    by the checker; BR-14 PatternMatcher scale pinned.
  - Supervisor review: BR-14 PatternMatcher weight rule pinned (config weights when hybrid is off,
    tuner alphas when on); BR-15 CLI test asserts the seeded database holds patterns.
    Evidence (head `f803f26`). BR-15 RED: `resolvePatternsPath` (`src/core/path-resolver.ts:41`)
    pointed at `data/patterns-does-not-exist`, `pnpm test tests/unit/cli-paths.test.ts` -> rc=1,
    `Tests 2 failed (2)`. The seed test fails its exit-status check (`pattern-seeder Failed to read
pattern files Error: ENOENT ... scandir '<repo>/data/patterns-does-not-exist'`, `expected 1 to
be +0`) and integrity-check fails the same way. The seeder also exits 1 when it inserts no
    patterns, and `SELECT COUNT(*) FROM patterns > 0` checks the result positively. GREEN: break
    reverted -> `Tests 2 passed (2)`, rc=0. BR-14 mutation: `if (this.config.useHybridSearch)` ->
    `if (true)` in `performMatching` -> `Tests 1 failed | 14 passed (15)`; reverted -> 15 passed.
    Gate: `pnpm test` rc=0, 93 files / 756 tests passed; eslint 0; tsc 0.
    Foreground reviewer re-review at `9a0dd9a`: both CLI breaks reproduced RED then GREEN, no
    findings, `VERDICT: APPROVE`.
- 2026-12-17 (UPG-202612173a7d), third upgrade cycle:
  - `cab85bc` §9 Security: eslint 10.17.0, typescript-eslint 8.76.0, rimraf 6.1.5; `bun audit`
    0 -> 0 (322 -> 318 packages checked).
  - `7761512` BR-17: telemetry timer unref'd, `dispose()`, no import-time instance. The gate's
    `MaxListenersExceededWarning` 1 -> 0.
  - `07adad2` BR-18: the bin starts through a symlink; stdin EOF shuts down gracefully (§11
    question resolved).
  - `fb774b8` BR-19, §9: loggers write each line at once and honour `LOG_LEVEL`; one
    `parseLogLevel` replaces the container's ternary.
  - `0911871` §9: one `toError` replaces 63 inline copies in 18 files (ast-grep count 63 -> 0
    outside the helper). Migration "already exists" detection reads the error message directly.
  - `ba7e5b7` BR-20: multi-level cache failures logged; a failed L3 setup switches L3 off.
  - Gate RED proof (D7): `isMainModule` mutated back to the `file://` string compare ->
    `pnpm test` rc=1, `Tests 3 failed | 781 passed`; restored -> rc=0, 97 files, 784 passed.
  - Review fixes (D11), each RED -> GREEN: `45f0496` BR-18 `createShutdownHandler` (once-guard
    off -> "called 2 times"); `7e86dd7` BR-19 config builder parses `LOG_LEVEL` any case
    (`DEBUG` gave `info`); `3db6ac6` BR-17 idle telemetry stops logging every minute (4 lines ->
    1); `f04401a` §9/§10 entrypoint logs and setup output to stderr (`[INFO]` lines were on
    stdout); `006cb17` the migration test's `:memory:<suffix>` names wrote 7 files per run -> 0.
    Gate: 99 files, 793 passed.
    Foreground reviewer re-review at `0ad4cd3`: every fix reproduced RED then GREEN, no
    must-fix findings, `VERDICT: APPROVE`. The migration test's `:memory:` fix is proven by the
    stray-file count per run (7 -> 0); the rule it relies on (BR-6, `:memory:` is never written)
    has its own test.
  - Supervisor review fix, RED -> GREEN: BR-18 shutdown bounded by `SHUTDOWN_TIMEOUT_MS`
    (default 10 s, exit 1 with the trigger logged) and a repeated trigger logged as a warning;
    before, a hung `stop()` kept the process alive and every later signal returned silently
    (RED: 8 failed, the never-settling stop hung 30 s).
- 2026-12-23 (UPG-20261223192c), by commit (base `origin/master`; gate before: 99 files, 802
  passed; after: 113 files, 851 passed):
  - `2f648f0`, narrowed by `1a00bd9`, §9 Security: only security-driven updates. Against
    master the manifest changes `@modelcontextprotocol/sdk` ^1.32.2 -> ^1.32.3 and the lock
    hono 4.13.23 -> 4.13.26 (`bun audit fix`), which fixes GHSA-fchq-xxfc-3c5m (low); the
    devDependency ranges are master's. bun audit: 1 low -> "No vulnerabilities found (checked
    318 packages)".
  - `aff9b32`, `8839c06` §9 dead code: `knip --include exports` 41 symbols in 14 files -> 4 in 3
    at the branch head (`createEmbeddingCompressor`, used by tests; `PatternStorageService`, the
    class behind `getPatternStorageService`; `validatePatternFile` and `formatValidationResult`,
    used by the `integrity-check` bin, which knip does not see as an entry), two unused barrels
    removed; test mocks match the sync `searchSimilar` (gate "is not a function" stacks
    34 -> 0). tsc and eslint: 0 errors and 0 warnings before and after.
  - D4 duplicated logic, jscpd (`src`, TypeScript) 20 clones -> 0: `a1e4636` BR-21, `e6c2f15`
    BR-22, `de8561e` FR-5, `601ae0b`, `692d2c8`, `108712e`, `30baea5` BR-14, `117e5b4` FR-3,
    `9d39d3d`, `5412395`, `8580b83`, `90e3766` §9. Merges that changed no behaviour have tests
    passing on old and new code; merges that fixed a defect have RED runs (count_patterns
    validation error as InternalError; health "Unknown error"; similar-pattern tags dropped and
    searchTime an epoch; constant embedding quantized with scale 0; search_error without its
    cause; one malformed tags row aborting the graph build).
  - D5 error handling, RED -> GREEN: `47e5567` BR-23 HTTP mode served only its first request
    (the second got Bun's dev HTML error page with a stack); `0b85b01` BR-22 nested
    transaction rollback and getStats failure logged; `be239af` §9 vector index probe and
    adaptive-compression fallbacks logged. Network calls already had timeouts (model load,
    HTTP embedding requests 10 s with transient-only retry, health checks, shutdown).
  - Supervisor review: `33da755` §9 batch embedding: the breaker path rejects with no strategy
    (it returned no embeddings and the caller cached `undefined`), and a batch with the wrong
    vector count falls back per text with a warning (RED: 3 failed -> pass).
  - Review fixes: `bb5e009` BR-23 `/mcp` non-POST is 405 (SDK clients polled GET every
    second); `ac37880` cache-internal helpers un-exported.
  - Docs: `a5d01fd`, `fbc4410` and the commits above update BR-21..BR-23, FR-3, FR-5 and §9.
- 2026-12-30 (UPG-20261230c587), fifth upgrade cycle, scope: build, start, serve, stop (base
  `origin/master` f1388b6; gate before: 113 files, 850 passed; after: 118 files, 917 passed, also
  from a clean `dist/` and database, whose 710 patterns equal the previous build's row for row):
  - §9 Security: `bun audit fix`, minimatch 11.0.10 / 11.0.13 -> 11.0.25
    (GHSA-p9q2-3w37-w9wr); bun audit 1 moderate -> 0.
  - D5 error handling: BR-24 rate limiter, BR-25 migrations, BR-26 seeding and startup, BR-27 CLI
    exit codes, BR-28 circuit breaker added; BR-18 shutdown order and HTTP drain; FR-5 bad
    `get_health_status` input. RED: with `src/` and `package.json` of the base and this branch's
    tests, `pnpm test` is rc=1, 61 failed; restored, rc=0. The SIGTERM e2e case and `integrity-check` with `--fix` or
    in a read-only directory pass on the base too: they pin behaviour, they prove no fix.
    Review fixes in `c26d6a9` (19 tests RED before it), `4a9c713`, `29f2a62` (3 each), `4f19d8b` (5), `f7b4ab8` (2),
    `9a159de` (7) and `75290a0` (1):
    skipped catalog entries reported,
    migrations and embedding rebuilds atomic, `db:setup` exit code, drain under a short limit.
  - Dead code: `src/db/migrations/` (§6); unused methods of `MigrationManager`, `PatternSeeder` and
    `MCPRateLimiter`; unused exported types in `src/` by `knip@5` 77 -> 2
    (`CircuitBreakerStats` and `PoolMetrics`, which declaration output needs); 4 more that only
    knip 6 lists are un-exported too. tsc and eslint 0 before and after.
  - Duplicates: the statement split (6 copies) is `splitStatements`, or gone where sql.js runs
    several statements itself, and 20 inline error coercions
    in the touched files use `toError`, so a thrown non-Error keeps its text (it read
    "Unknown error"). jscpd 0 clones before and after.
  - D6: no UI (0 tracked html, css, jsx, tsx, vue or svelte files). D8: no `docs/plans/requests/`.
- 2027-01-01 (T-460): BR-11's real check is tested with a wrong, cut and empty token on `/mcp` and on an
  unknown path; the cases were shown to fail with the check removed, with `x-api-key` not compared,
  and with the check on `/mcp` only. They replace a unit test deleted on 2026-12-23, which tested its own copy.
