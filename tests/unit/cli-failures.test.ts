/**
 * SPEC BR-27: a CLI bin exits non-zero when its work failed or was not saved, and
 * `integrity-check --json` prints only JSON.
 */
import { spawnSync } from 'child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import initSqlJs from 'sql.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GenerateEmbeddingsCommand } from '../../src/cli/commands/generate-embeddings-command.js';
import { MigrateCommand } from '../../src/cli/commands/migrate-command.js';
import { SeedCommand } from '../../src/cli/commands/seed-command.js';
import { EmbeddingStrategyFactory } from '../../src/factories/embedding-factory.js';
import { MigrationManager } from '../../src/services/migrations.js';
import { PatternSeeder } from '../../src/services/pattern-seeder.js';

const projectRoot = path.resolve(import.meta.dirname, '..', '..');
const builtDatabase = path.join(projectRoot, 'data', 'design-patterns.db');

describe('CLI failures (SPEC BR-27)', () => {
  let dir: string;
  let target: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'dp-cli-fail-'));
    target = path.join(dir, 'copy.db');
    copyFileSync(builtDatabase, target);
    vi.stubEnv('DATABASE_PATH', target);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function integrityCheck(args: string[], databasePath = target) {
    return spawnSync(
      process.execPath,
      [path.join(projectRoot, 'dist', 'cli', 'integrity-check.js'), ...args],
      {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, LOG_LEVEL: 'error', DATABASE_PATH: databasePath },
      }
    );
  }

  /** Point one relationship at a pattern that does not exist. */
  async function breakReference(): Promise<void> {
    const SQL = await initSqlJs();
    const db = new SQL.Database(readFileSync(target));
    try {
      db.run('PRAGMA foreign_keys = OFF');
      db.run(
        "INSERT INTO pattern_relationships (id, source_pattern_id, target_pattern_id, type, description) SELECT 'broken', id, 'no-such-pattern', 'related', 'x' FROM patterns LIMIT 1"
      );
      writeFileSync(target, db.export());
    } finally {
      db.close();
    }
  }

  it('migrate rejects with the failed migration, not "No new migrations"', async () => {
    vi.spyOn(MigrationManager.prototype, 'migrate').mockResolvedValue({
      success: false,
      message: 'Migration failed: 1 migrations failed',
      executed: [],
      error: new Error('near "BAD": syntax error'),
    });
    await expect(new MigrateCommand().execute()).rejects.toThrow(/near "BAD"/);
  });

  it('seed rejects when a catalog file failed, even though the database has patterns', async () => {
    vi.spyOn(PatternSeeder.prototype, 'seedAll').mockResolvedValue({
      success: false,
      message: 'Seeded 0 patterns with 1 error',
      errors: ['bad.json: Unexpected end of JSON input'],
    });
    await expect(new SeedCommand().execute()).rejects.toThrow(/bad\.json/);
  });

  it('a database that could not be written back fails the command', async () => {
    const readOnlyDir = path.join(dir, 'ro');
    mkdirSync(readOnlyDir);
    chmodSync(readOnlyDir, 0o555);
    vi.stubEnv('DATABASE_PATH', path.join(readOnlyDir, 'new.db'));
    try {
      await expect(new MigrateCommand().execute()).rejects.toThrow(/EACCES/);
    } finally {
      chmodSync(readOnlyDir, 0o755);
    }
  });

  it('integrity-check --json prints one JSON document and exits 1 on a broken reference', async () => {
    const clean = integrityCheck(['--json']);
    expect(clean.status, clean.stderr).toBe(0);
    expect(JSON.parse(clean.stdout)).toMatchObject({ valid: true });

    await breakReference();
    const broken = integrityCheck(['--json']);
    expect(broken.status, broken.stderr).toBe(1);
    expect(JSON.parse(broken.stdout)).toMatchObject({
      valid: false,
      brokenReferences: [{ targetPatternId: 'no-such-pattern' }],
    });
  }, 120_000);

  it('integrity-check --fix saves the repair and exits 0', async () => {
    await breakReference();
    expect(integrityCheck([]).status).toBe(1);
    const fix = integrityCheck(['--fix']);
    expect(fix.status, fix.stderr).toBe(0);
    expect(integrityCheck([]).status).toBe(0);
  }, 120_000);

  it('integrity-check names a missing database and creates none (BR-5)', () => {
    const missing = path.join(dir, 'missing.db');
    const result = integrityCheck([], missing);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Database file does not exist: ${missing}`);
    expect(existsSync(missing)).toBe(false);
  }, 60_000);

  it('integrity-check without --fix only reads: it works in a read-only directory', () => {
    const before = readFileSync(target);
    chmodSync(dir, 0o555);
    try {
      const result = integrityCheck(['--json']);
      expect(result.status, result.stderr).toBe(0);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(readFileSync(target).equals(before)).toBe(true);
  }, 60_000);

  it.each([
    ['the model fails part-way', () => Promise.reject(new Error('model crashed'))],
    ['a vector has the wrong size', () => Promise.resolve({ values: [1, 2, 3] })],
  ])(
    'generate-embeddings keeps the saved embeddings when %s',
    async (_label, later) => {
      const SQL = await initSqlJs();
      const seedDb = new SQL.Database(readFileSync(target));
      seedDb.run('DELETE FROM pattern_embeddings');
      seedDb.run(
        "INSERT INTO pattern_embeddings (pattern_id, embedding, model, strategy, dimensions) SELECT id, '[0.5]', 'old', 'semantic', 1 FROM patterns LIMIT 5"
      );
      writeFileSync(target, seedDb.export());
      seedDb.close();

      let calls = 0;
      const good = { values: new Array<number>(384).fill(0.1) };
      vi.spyOn(EmbeddingStrategyFactory.getInstance(), 'createStrategy').mockResolvedValue({
        generateEmbedding: () => (++calls < 15 ? Promise.resolve(good) : later()),
      } as never);

      await expect(new GenerateEmbeddingsCommand().execute()).rejects.toThrow(
        /model crashed|dimensions mismatch/
      );

      const after = new SQL.Database(readFileSync(target));
      const rows = after.exec('SELECT model, COUNT(*) FROM pattern_embeddings GROUP BY model');
      after.close();
      expect(rows[0]?.values).toEqual([['old', 5]]);
    },
    60_000
  );

  it('db:setup stops at the first failing step and exits with its failure', () => {
    const { scripts } = JSON.parse(
      readFileSync(path.join(projectRoot, 'package.json'), 'utf8')
    ) as { scripts: Record<string, string> };
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    // A stand-in `bun` that records the step and fails the seed.
    writeFileSync(
      path.join(bin, 'bun'),
      `#!/bin/sh\necho "$2" >> "${dir}/steps"\n[ "$2" != seed ]\n`,
      { mode: 0o755 }
    );
    const result = spawnSync('sh', ['-c', scripts['db:setup']], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    expect(result.status).toBe(1);
    expect(readFileSync(path.join(dir, 'steps'), 'utf8')).toBe('build\nmigrate\nseed\n');
  });
});
