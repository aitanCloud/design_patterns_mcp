/**
 * SPEC BR-15 / §9 Observability: RelationshipIntegrityChecker labels each broken reference with
 * the catalog file it came from. The catalog is the package's `data/patterns` (or the directory
 * passed in), never `./data/patterns` of the cwd, and a file it cannot read or parse, or a
 * missing directory, is logged with the cause instead of being skipped silently.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RelationshipIntegrityChecker } from '../../src/services/relationship-integrity-checker.js';
import { DatabaseManager } from '../../src/services/database-manager.js';
import { logger } from '../../src/services/logger.js';
import { extractPatternEntries } from '../../src/utils/pattern-schema-validation.js';

async function dbWithBrokenReference(): Promise<DatabaseManager> {
  const db = new DatabaseManager({ filename: ':memory:' });
  await db.initialize();
  db.execute('CREATE TABLE patterns (id TEXT PRIMARY KEY, name TEXT)');
  db.execute(
    'CREATE TABLE pattern_relationships (id TEXT PRIMARY KEY, source_pattern_id TEXT, target_pattern_id TEXT, type TEXT, description TEXT)'
  );
  db.execute("INSERT INTO patterns VALUES ('observer', 'Observer')");
  db.execute("INSERT INTO pattern_relationships VALUES ('r1', 'observer', 'ghost', 'uses', '')");
  return db;
}

describe('RelationshipIntegrityChecker file map (BR-15)', () => {
  let db: DatabaseManager;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let workDir: string;
  const originalCwd = process.cwd();

  beforeEach(async () => {
    db = await dbWithBrokenReference();
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    workDir = mkdtempSync(path.join(os.tmpdir(), 'dp-integrity-'));
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    rmSync(workDir, { recursive: true, force: true });
    await db.close();
  });

  it('finds the packaged catalog when the cwd is elsewhere', async () => {
    process.chdir(workDir);
    // `observer` lives in one of the packaged catalog files.
    const result = await new RelationshipIntegrityChecker(db).checkIntegrity();
    expect(result.brokenReferences).toHaveLength(1);
    expect(result.brokenReferences[0].fileName).toMatch(/\.json$/);
    expect(warnSpy).not.toHaveBeenCalledWith(
      'integrity-checker',
      expect.stringMatching(/patterns directory/i),
      expect.anything()
    );
  });

  it('logs an unparsable catalog file with its name and still labels the rest', async () => {
    writeFileSync(path.join(workDir, 'broken.json'), '{ not json');
    writeFileSync(
      path.join(workDir, 'good.json'),
      JSON.stringify({ patterns: [{ id: 'observer' }] })
    );

    const result = await new RelationshipIntegrityChecker(db, workDir).checkIntegrity();

    expect(result.brokenReferences[0].fileName).toBe('good.json');
    expect(warnSpy).toHaveBeenCalledWith(
      'integrity-checker',
      expect.stringContaining('broken.json'),
      expect.any(Error)
    );
  });

  it('reads every catalog layout: array, {patterns: [...]} and a single object', async () => {
    db.execute("INSERT INTO pattern_relationships VALUES ('r2', 'a', 'ghost', 'uses', '')");
    db.execute("INSERT INTO pattern_relationships VALUES ('r3', 's', 'ghost', 'uses', '')");
    writeFileSync(path.join(workDir, 'array.json'), JSON.stringify([{ id: 'observer' }]));
    writeFileSync(
      path.join(workDir, 'container.json'),
      JSON.stringify({ patterns: [{ id: 'a' }] })
    );
    writeFileSync(path.join(workDir, 'single.json'), JSON.stringify({ id: 's' }));

    const result = await new RelationshipIntegrityChecker(db, workDir).checkIntegrity();
    const bySource = Object.fromEntries(
      result.brokenReferences.map(ref => [ref.sourcePatternId, ref.fileName])
    );
    expect(bySource).toEqual({ observer: 'array.json', a: 'container.json', s: 'single.json' });
  });

  it('logs a catalog file whose JSON has no known layout, as the seeder does', async () => {
    writeFileSync(path.join(workDir, 'odd.json'), JSON.stringify({ name: 'no id' }));
    await new RelationshipIntegrityChecker(db, workDir).checkIntegrity();
    expect(warnSpy).toHaveBeenCalledWith('integrity-checker', expect.stringContaining('odd.json'));
  });

  it('logs a missing catalog directory instead of returning an empty map silently', async () => {
    const missing = path.join(workDir, 'nope');
    const result = await new RelationshipIntegrityChecker(db, missing).checkIntegrity();

    expect(result.brokenReferences[0].fileName).toBe('Unknown');
    expect(warnSpy).toHaveBeenCalledWith(
      'integrity-checker',
      expect.stringContaining(missing),
      expect.any(Error)
    );
  });
});

describe('extractPatternEntries (BR-16)', () => {
  it('returns the entries of each accepted layout', () => {
    expect(extractPatternEntries([{ id: 'a' }, { id: 'b' }])).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(extractPatternEntries({ patterns: [{ id: 'a' }] })).toEqual([{ id: 'a' }]);
    expect(extractPatternEntries({ id: 's', name: 'S' })).toEqual([{ id: 's', name: 'S' }]);
    expect(extractPatternEntries([])).toEqual([]);
  });

  it('returns null for anything else', () => {
    expect(extractPatternEntries(null)).toBeNull();
    expect(extractPatternEntries('text')).toBeNull();
    expect(extractPatternEntries(42)).toBeNull();
    expect(extractPatternEntries({ name: 'no id' })).toBeNull();
    expect(extractPatternEntries({ patterns: 'not an array', id: 7 })).toBeNull();
  });
});
