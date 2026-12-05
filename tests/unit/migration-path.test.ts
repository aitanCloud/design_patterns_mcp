/**
 * SPEC BR-12: migrations are found next to the package, not relative to the process cwd.
 * MCP clients start the server from whatever directory they are in. Before this fix, a cwd
 * other than the repo root made MigrationManager create an empty ./migrations there, run
 * zero migrations, and the server came up on a schema-less database with nothing logged.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../../src/services/database-manager.js';
import { logger } from '../../src/services/logger.js';
import { MigrationManager } from '../../src/services/migrations.js';

const REPO_MIGRATIONS = path.resolve(__dirname, '../../migrations');

describe('MigrationManager migrations path (BR-12)', () => {
  let originalCwd: string;
  let elsewhere: string;
  let db: DatabaseManager;

  beforeEach(async () => {
    originalCwd = process.cwd();
    elsewhere = mkdtempSync(path.join(os.tmpdir(), 'mig-cwd-'));
    db = new DatabaseManager({ filename: ':memory:' });
    await db.initialize();
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    await db.close();
    rmSync(elsewhere, { recursive: true, force: true });
  });

  it('finds every shipped migration when the cwd is not the repo root', () => {
    process.chdir(elsewhere);
    const expected = readdirSync(REPO_MIGRATIONS).filter(f => f.endsWith('.sql')).length;

    const migrations = new MigrationManager(db).getAvailableMigrations();

    expect(expected).toBeGreaterThan(0);
    expect(migrations).toHaveLength(expected);
    expect(existsSync(path.join(elsewhere, 'migrations'))).toBe(false);
  });

  it('migrates a fresh database from another cwd so the patterns table exists', async () => {
    process.chdir(elsewhere);
    const manager = new MigrationManager(db);
    manager.initialize();
    await manager.migrate();

    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'patterns'")).toHaveLength(1);
  });

  it('logs a missing migrations directory and does not create it', () => {
    const missing = path.join(elsewhere, 'no-such-dir');
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    expect(new MigrationManager(db, missing).getAvailableMigrations()).toEqual([]);

    expect(existsSync(missing)).toBe(false);
    expect(errorLog).toHaveBeenCalledWith('migrations', expect.stringContaining(missing));
  });

  it('migrate() rejects when the migrations directory is missing, instead of reporting success', async () => {
    const missing = path.join(elsewhere, 'no-such-dir');
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const manager = new MigrationManager(db, missing);
    manager.initialize();

    await expect(manager.migrate()).rejects.toThrow(`Migrations directory not found: ${missing}`);
  });
});
