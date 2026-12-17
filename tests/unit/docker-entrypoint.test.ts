/**
 * SPEC §9, §10: stdout is the MCP stdio channel, so the Docker entrypoint writes its own log
 * lines to stderr and leaves stdout to the server it `exec`s. Before, `docker run -i` clients got
 * `[INFO] ...` lines ahead of the first JSON-RPC frame.
 */
import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const entrypoint = path.resolve(import.meta.dirname, '..', '..', 'entrypoint.sh');

describe('Docker entrypoint (SPEC §9)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'dp-entrypoint-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(env: Record<string, string>) {
    return spawnSync('/bin/sh', [entrypoint, 'printf', '{"jsonrpc":"2.0"}'], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { PATH: process.env.PATH ?? '', DATA_DIR: dir, TRANSPORT_MODE: 'stdio', ...env },
    });
  }

  it('keeps stdout for the server when the database exists', () => {
    const databasePath = path.join(dir, 'design-patterns.db');
    writeFileSync(databasePath, '');
    const result = run({ DATABASE_PATH: databasePath });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('{"jsonrpc":"2.0"}');
    expect(result.stderr).toContain('[INFO]');
    expect(result.stderr).toContain('Database already exists, skipping setup');
  });

  it('keeps stdout for the server when the setup steps print to stdout', () => {
    const binDir = path.join(dir, 'bin');
    mkdirSync(binDir);
    const fakeBun = path.join(binDir, 'bun');
    writeFileSync(fakeBun, '#!/bin/sh\necho "bun stdout: $*"\n');
    chmodSync(fakeBun, 0o755);
    const result = run({
      DATABASE_PATH: path.join(dir, 'missing.db'),
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('{"jsonrpc":"2.0"}');
    expect(result.stderr).toContain('bun stdout: run migrate');
    expect(result.stderr).toContain('bun stdout: run setup-relationships');
    expect(result.stderr).toContain('Database setup complete');
  });

  it('keeps stdout for the server when setup is skipped', () => {
    const result = run({ SKIP_DB_SETUP: 'true' });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('{"jsonrpc":"2.0"}');
    expect(result.stderr).toContain('Database setup skipped (SKIP_DB_SETUP=true)');
  });
});
