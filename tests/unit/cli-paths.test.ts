/**
 * SPEC BR-15: the CLI bins resolve their paths like the server does. The database is
 * `DATABASE_PATH` when set, else `<package root>/data/design-patterns.db`; the pattern catalog is
 * always `<package root>/data/patterns`. Neither depends on the process cwd, because a globally
 * installed bin runs from anywhere. Runs the compiled CLIs (built by the global setup).
 */
import { spawnSync } from 'child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import initSqlJs from 'sql.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const projectRoot = path.resolve(import.meta.dirname, '..', '..');
const builtDatabase = path.join(projectRoot, 'data', 'design-patterns.db');

function runCli(cli: string, args: string[], cwd: string, env: Record<string, string>) {
  return spawnSync(
    process.execPath,
    [path.join(projectRoot, 'dist', 'cli', `${cli}.js`), ...args],
    {
      cwd,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, LOG_LEVEL: 'error', ...env },
    }
  );
}

describe('CLI path resolution (BR-15)', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(path.join(os.tmpdir(), 'dp-cli-paths-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('migrate and seed write DATABASE_PATH from any cwd, reading the packaged catalog', async () => {
    const target = path.join(workDir, 'custom.db');

    const migrate = runCli('migrate', [], workDir, { DATABASE_PATH: target });
    expect(migrate.status, migrate.stderr).toBe(0);
    const seed = runCli('seed', [], workDir, { DATABASE_PATH: target });
    expect(seed.status, seed.stderr).toBe(0);

    expect(existsSync(target)).toBe(true);
    // Nothing is created relative to the cwd.
    expect(existsSync(path.join(workDir, 'data'))).toBe(false);
    // The packaged catalog was found: the seeded database holds patterns (a positive check; the
    // CLI logs at LOG_LEVEL=error, so its summary line is not printed).
    const SQL = await initSqlJs();
    const db = new SQL.Database(readFileSync(target));
    try {
      const [{ values }] = db.exec('SELECT COUNT(*) FROM patterns');
      expect(Number(values[0][0])).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  }, 240_000);

  it('integrity-check --schema validates the packaged catalog from any cwd', () => {
    const target = path.join(workDir, 'copy.db');
    copyFileSync(builtDatabase, target);

    const check = runCli('integrity-check', ['--schema'], workDir, { DATABASE_PATH: target });
    expect(check.status, `${check.stderr}\n${check.stdout}`).toBe(0);
    const total = /Total files: (\d+)/.exec(check.stdout);
    expect(total).not.toBeNull();
    expect(Number(total?.[1])).toBeGreaterThan(0);
  }, 120_000);
});
