/**
 * SPEC BR-26: one bad catalog file or pattern costs only itself; the seeder reports it in
 * `errors` with `success: false`, and the seed order does not depend on the file system.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../../src/services/database-manager.js';
import { MigrationManager } from '../../src/services/migrations.js';
import { PatternSeeder } from '../../src/services/pattern-seeder.js';

const pattern = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Name ${id}`,
  category: 'Test',
  description: `About ${id}`,
  complexity: 'Low',
  ...extra,
});

describe('pattern seeder failures (SPEC BR-26)', () => {
  let dir: string;
  let db: DatabaseManager;

  const write = (file: string, content: unknown): void =>
    fs.writeFileSync(
      path.join(dir, file),
      typeof content === 'string' ? content : JSON.stringify(content)
    );
  const seed = (patternsPath = dir) =>
    new PatternSeeder(db, { patternsPath, skipExisting: true }).seedAll();
  const seeded = (): string[] =>
    db.query<{ id: string }>('SELECT id FROM patterns ORDER BY id').map(row => row.id);

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-seeder-'));
    db = new DatabaseManager({ filename: ':memory:' });
    await db.initialize();
    const migrations = new MigrationManager(db);
    migrations.initialize();
    await migrations.migrate();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('an unparseable file is reported and the other files are still seeded', async () => {
    write('a-broken.json', '{ "patterns": [');
    write('b-good.json', [pattern('good')]);

    const result = await seed();

    expect(seeded()).toEqual(['good']);
    expect(result.success).toBe(false);
    expect(result.totalPatterns).toBe(1);
    expect(result.errors).toEqual([expect.stringContaining('a-broken.json')]);
  });

  it('a pattern the database refuses is reported and the others are still seeded', async () => {
    write('p.json', [pattern('no-complexity', { complexity: undefined }), pattern('good')]);

    const result = await seed();

    expect(seeded()).toEqual(['good']);
    expect(result.success).toBe(false);
    expect(result.errors).toEqual([expect.stringContaining('no-complexity')]);
  });

  it('a missing catalog directory is a failure naming the path, not "seeded 0 patterns"', async () => {
    const missing = path.join(dir, 'nope');
    const result = await seed(missing);
    expect(result.success).toBe(false);
    expect(result.message).toContain(missing);
  });

  it('a clean catalog succeeds with no errors, twice', async () => {
    write('p.json', [pattern('one'), pattern('two')]);
    expect(await seed()).toMatchObject({ success: true, totalPatterns: 2, errors: [] });
    expect(await seed()).toMatchObject({ success: true, totalPatterns: 0, errors: [] });
  });

  it('for a duplicated id the first file by name wins, whatever order the file system lists', async () => {
    write('a.json', [pattern('dup', { description: 'from a' })]);
    write('b.json', [pattern('dup', { description: 'from b' })]);
    vi.spyOn(fs, 'readdirSync').mockReturnValue(['b.json', 'a.json'] as never);

    await seed();

    expect(db.queryOne('SELECT description FROM patterns WHERE id = ?', ['dup'])).toEqual({
      description: 'from a',
    });
  });
});
