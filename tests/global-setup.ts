/**
 * Vitest global setup (SPEC FR-7): makes `pnpm test` self-contained.
 *
 * Runs once, before any worker starts:
 * 1. Builds `dist/` when it is missing or older than any file under `src/`
 *    (the e2e and build-entrypoint suites execute the compiled server).
 * 2. Builds `data/design-patterns.db` with the project's own CLI when it is missing
 *    (migrate → seed → generate-embeddings → setup-relationships, as `bun run db:setup`).
 *
 * Each step has a timeout and fails the run with the step's stderr, never silently; a failed
 * database build removes the partial file so the next run starts over.
 */
import { spawnSync } from 'child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'fs';
import path from 'path';

const projectRoot = path.resolve(import.meta.dirname, '..');
const distEntry = path.join(projectRoot, 'dist', 'mcp-server.js');
const databasePath = path.join(projectRoot, 'data', 'design-patterns.db');
const STEP_TIMEOUT_MS = 180_000;

function newestMtimeMs(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const mtime = entry.isDirectory() ? newestMtimeMs(full) : statSync(full).mtimeMs;
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

export function runStep(label: string, command: string, args: string[]): void {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout: STEP_TIMEOUT_MS,
    // DATABASE_PATH is pinned: the CLIs honour it (SPEC BR-15), and a developer's own value
    // must not send the test database somewhere else.
    env: { ...process.env, LOG_LEVEL: 'error', DATABASE_PATH: databasePath },
  });
  if (result.error) {
    throw new Error(`[global-setup] ${label} could not run: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const output = `${result.stderr}\n${result.stdout}`.trim().slice(-4000);
    throw new Error(
      `[global-setup] ${label} failed (exit ${String(result.status)}, signal ${String(result.signal)}):\n${output}`
    );
  }
}

export function distIsStale(): boolean {
  if (!existsSync(distEntry)) return true;
  return newestMtimeMs(path.join(projectRoot, 'src')) > statSync(distEntry).mtimeMs;
}

export default function globalSetup(): void {
  const tsc = path.join(projectRoot, 'node_modules', 'typescript', 'bin', 'tsc');

  if (distIsStale()) {
    runStep('build (tsc -p tsconfig.build.json)', process.execPath, [
      tsc,
      '-p',
      'tsconfig.build.json',
    ]);
  }

  if (!existsSync(databasePath)) {
    buildDatabase(databasePath, (label, cli) =>
      runStep(label, process.execPath, [path.join('dist', 'cli', `${cli}.js`)])
    );
  }
}

const DB_STEPS = ['migrate', 'seed', 'generate-embeddings', 'setup-relationships'] as const;

/**
 * Run the CLI steps that build `target`. A step that fails or times out after an earlier one
 * created the file removes it before rethrowing, so the next run rebuilds instead of
 * skipping setup on a half-built database (existsSync is the only "is it built" signal).
 */
export function buildDatabase(
  target: string,
  run: (label: string, cli: (typeof DB_STEPS)[number]) => void
): void {
  try {
    for (const cli of DB_STEPS) run(`db setup: ${cli}`, cli);
    if (!existsSync(target)) {
      throw new Error(`[global-setup] db setup finished but ${target} does not exist`);
    }
  } catch (error) {
    rmSync(target, { force: true });
    throw error;
  }
}
