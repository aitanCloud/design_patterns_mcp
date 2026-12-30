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

  it('a refused second definition is reported on every run, like a date that is no date', async () => {
    write('a.json', [pattern('p')]);
    write('b.json', [
      pattern('p', { complexity: 5 }),
      pattern('p', { createdAt: 'someday' }),
      pattern('p', { updatedAt: 'someday' }),
    ]);
    const errors = [
      expect.stringMatching(/pattern p .*b\.json.*complexity/),
      expect.stringMatching(/pattern p .*b\.json.*createdAt/),
      expect.stringMatching(/pattern p .*b\.json.*updatedAt/),
    ];

    expect(await seed()).toMatchObject({ success: false, totalPatterns: 1, errors });
    expect(await seed()).toMatchObject({ success: false, totalPatterns: 0, errors });
  });

  it('an error names the bad field and does not quote the entry', async () => {
    const code = 'x'.repeat(5000);
    write('p.json', [pattern('p', { implementations: [{ code, language: 7 }] })]);

    const [error] = (await seed()).errors;

    expect(error).toContain('language');
    expect(error).not.toContain('xxx');
  });

  it('a relationship target that is not text is named in the error', async () => {
    write('p.json', [pattern('p', { relationships: [{ targetPatternId: 5, name: 'p' }] })]);
    expect((await seed()).errors).toEqual([expect.stringContaining('targetPatternId')]);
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

  it.each([
    ['a file with an unknown layout', { items: [] }],
    ['a pattern without its required fields', [{ id: 'incomplete' }]],
    ['an entry that is not an object', [null]],
  ])('%s is reported and the rest is still seeded', async (_label, content) => {
    write('a-bad.json', content);
    write('b-good.json', [pattern('good')]);

    const result = await seed();

    expect(seeded()).toEqual(['good']);
    expect(result.success).toBe(false);
    expect(result.errors).toEqual([expect.stringContaining('a-bad.json')]);
  });

  it.each([
    ['relatedPatterns that is not a list', { relatedPatterns: { x: 1 } }],
    ['a null relatedPatterns entry', { relatedPatterns: [null] }],
    ['relationships that is not a list', { relationships: 5 }],
    ['a null relationship', { relationships: [null] }],
    ['a relationship without a target', { relationships: [{ type: 'uses' }] }],
    ['implementations that is not a list', { implementations: { language: 'ts' } }],
    ['a null implementation', { implementations: [null] }],
    ['a list as an implementation', { implementations: [[1]] }],
    ['an implementation field that is not text', { implementations: [{ code: { a: 1 } }] }],
    ['dependencies that are not a list', { implementations: [{ dependencies: { a: 1 } }] }],
    ['a dependency that is not text', { implementations: [{ dependencies: [1] }] }],
    [
      'a relationship type that is not text, before a good one to the same pattern',
      {
        relationships: [
          { name: 'good', type: { a: 1 } },
          { name: 'good', type: 'uses' },
        ],
      },
    ],
    [
      'a relationship strength that is not a number, after a good one to the same pattern',
      { relationships: [{ name: 'good' }, { name: 'good', strength: 'high' }] },
    ],
  ])('%s is reported and costs no pattern', async (_label, extra) => {
    write('p.json', [pattern('bad', extra), pattern('good')]);

    const result = await seed();

    expect(seeded()).toEqual(['bad', 'good']);
    expect(result.success).toBe(false);
    expect(result.errors).toEqual([expect.stringMatching(/\bbad\b/)]);
    // Still reported when the pattern is already there: a second run must not look clean.
    expect((await seed()).errors).toEqual(result.errors);
  });

  it.each([
    ['no catalog files', undefined],
    ['an empty catalog file', []],
  ])('%s is a failure naming the directory', async (_label, content) => {
    if (content) write('p.json', content);
    const result = await seed();
    expect(result.success).toBe(false);
    expect(result.errors).toEqual([expect.stringContaining(dir)]);
  });

  it('seeding again adds no second copy of an implementation; the first definition wins', async () => {
    write('a.json', [pattern('p', { implementations: [{ language: 'ts' }, { language: 'go' }] })]);
    write('b.json', [pattern('p', { implementations: [{ language: 'rust' }] })]);
    const languages = () =>
      db.query('SELECT language FROM pattern_implementations ORDER BY language');

    expect(await seed()).toMatchObject({ success: true, totalImplementations: 2 });
    expect(await seed()).toMatchObject({ success: true, totalImplementations: 0 });
    expect(languages()).toEqual([{ language: 'go' }, { language: 'ts' }]);

    await new PatternSeeder(db, { patternsPath: dir, skipExisting: false }).seedAll();
    expect(languages()).toEqual([{ language: 'go' }, { language: 'ts' }]);
  });

  it.each([true, false])(
    'one file defines the whole pattern, implementations included (skipExisting: %s)',
    async skipExisting => {
      write('a.json', [pattern('p', { description: 'from a' })]);
      write('b.json', [
        pattern('p', { description: 'from b', implementations: [{ language: 'rust' }] }),
      ]);

      await new PatternSeeder(db, { patternsPath: dir, skipExisting }).seedAll();

      expect(db.query('SELECT description FROM patterns')).toEqual([{ description: 'from a' }]);
      expect(db.query('SELECT language FROM pattern_implementations')).toEqual([]);
    }
  );

  it('a second definition replaces a first one the database refuses', async () => {
    const refused = {
      complexity: undefined,
      implementations: [{ language: 'c' }, {}],
      relationships: [{ name: 'p', type: 'uses' }],
    };
    write('a.json', [pattern('p', refused)]);
    write('b.json', [pattern('p', { implementations: [{ language: 'rust' }] })]);

    const result = await seed();

    expect(result).toMatchObject({ success: false, totalPatterns: 1, totalImplementations: 1 });
    expect(seeded()).toEqual(['p']);

    // A later seed reports the refused definition again; none of its content is stored.
    expect((await seed()).errors).toEqual(result.errors);
    expect(db.query('SELECT language FROM pattern_implementations')).toEqual([
      { language: 'rust' },
    ]);
    expect(db.query('SELECT id FROM pattern_relationships')).toEqual([]);
  });
});
