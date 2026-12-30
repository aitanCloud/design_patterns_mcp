/**
 * SPEC BR-25: a failed migration costs no existing data and is never reported as success; every
 * statement of a migration's SQL runs, up and down.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '../../src/services/database-manager.js';
import { MigrationManager } from '../../src/services/migrations.js';

describe('migration failures (SPEC BR-25)', () => {
  let dir: string;
  let db: DatabaseManager;

  const objects = (): string[] =>
    db
      .query<{ name: string }>("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
      .map(row => row.name);
  const write = (file: string, up: string, down = ''): void =>
    writeFileSync(path.join(dir, file), `-- UP\n${up}\n\n-- DOWN\n${down}\n`);

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'dp-migrations-'));
    db = new DatabaseManager({ filename: ':memory:' });
    await db.initialize();
  });

  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('rolling back a failed migration keeps the tables that were there before it', async () => {
    write('001_base.sql', 'CREATE TABLE kept (id INTEGER PRIMARY KEY);');
    const manager = new MigrationManager(db, dir);
    manager.initialize();
    expect((await manager.migrate()).success).toBe(true);
    db.execute('INSERT INTO kept (id) VALUES (7)');

    // The style of the real migrations: re-declare a table IF NOT EXISTS, then fail later on.
    write(
      '002_broken.sql',
      'CREATE TABLE IF NOT EXISTS kept (id INTEGER PRIMARY KEY);\n' +
        'CREATE TABLE added (id INTEGER);\nCREATE INDEX idx_bad ON missing_table(id);'
    );
    const result = await manager.migrate({ maxRetries: 2, retryDelay: 1 });

    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/missing_table/);
    expect(db.query('SELECT id FROM kept')).toEqual([{ id: 7 }]);
    expect(objects()).not.toContain('added');
    expect((await manager.getStatus()).pending).toBe(1);
  });

  it('runs every statement of the tracking-table SQL', () => {
    new MigrationManager(db, dir).initialize();
    expect(objects()).toEqual(
      expect.arrayContaining(['schema_migrations', 'idx_migrations_executed_at'])
    );
  });

  it('rollback runs every statement of the DOWN section', async () => {
    write(
      '001_two.sql',
      'CREATE TABLE a (id INTEGER);\nCREATE TABLE b (id INTEGER);',
      'DROP TABLE b;\nDROP TABLE a;'
    );
    const manager = new MigrationManager(db, dir);
    manager.initialize();
    await manager.migrate();
    expect(objects()).toEqual(expect.arrayContaining(['a', 'b']));

    expect((await manager.rollback(1)).success).toBe(true);
    expect(objects()).not.toContain('a');
    expect(objects()).not.toContain('b');
  });

  it('a migration file that cannot be read fails migrate() instead of being skipped', async () => {
    write('001_base.sql', 'CREATE TABLE base (id INTEGER);');
    mkdirSync(path.join(dir, '002_unreadable.sql')); // reading a directory fails (EISDIR)
    const manager = new MigrationManager(db, dir);
    manager.initialize();

    await expect(manager.migrate()).rejects.toThrow(/002_unreadable\.sql/);
    expect(objects()).not.toContain('base');
  });

  it('undoes everything a failed migration did, a dropped table included', async () => {
    write('001_base.sql', 'CREATE TABLE kept (id INTEGER PRIMARY KEY);');
    const manager = new MigrationManager(db, dir);
    manager.initialize();
    await manager.migrate();
    db.execute('INSERT INTO kept (id) VALUES (7)');

    write(
      '002_broken.sql',
      'ALTER TABLE kept ADD COLUMN extra TEXT;\nDROP TABLE kept;\n' +
        'CREATE INDEX idx_bad ON missing_table(id);'
    );
    const result = await manager.migrate({ maxRetries: 2, retryDelay: 1 });

    expect(result.success).toBe(false);
    expect(db.query('SELECT * FROM kept')).toEqual([{ id: 7 }]);
  });

  it('a migration that cannot be recorded changes nothing', async () => {
    write('001_a.sql', 'CREATE TABLE a (id INTEGER);');
    const manager = new MigrationManager(db, dir);
    manager.initialize();
    db.execute(
      "CREATE TRIGGER refuse BEFORE INSERT ON schema_migrations BEGIN SELECT RAISE(ABORT, 'refused'); END"
    );

    const result = await manager.migrate({ maxRetries: 1 });

    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/refused/);
    expect(objects()).not.toContain('a');
  });

  it.each(['migrate', 'migrateGradually', 'dryRun'] as const)(
    '%s() refuses two files with one id, on every run, before running anything',
    async method => {
      write('001_a.sql', 'CREATE TABLE a (id INTEGER);');
      write('001_b.sql', 'CREATE TABLE b (id INTEGER);');
      const manager = new MigrationManager(db, dir);
      manager.initialize();

      const duplicate = 'Duplicate migration ID: 001 (a, b)';
      await expect(manager[method]()).rejects.toThrow(duplicate);
      await expect(manager[method]()).rejects.toThrow(duplicate);
      expect(objects()).not.toContain('a');
    }
  );
});
