/**
 * SPEC FR-7: every test file gets its own copy of the pattern database.
 *
 * Before this fix every worker copied the database to the same
 * `tests/temp/test-patterns.db` and deleted the whole `tests/temp` directory in
 * `afterAll`, so a worker finishing early truncated or removed the file another
 * worker was loading ("no such table: patterns", 27-40 failures per full run).
 */
import { existsSync, statSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

describe('test harness database isolation (FR-7)', () => {
  it('points TEST_DB_PATH at a per-file copy, not a path shared by all workers', () => {
    const dbPath = process.env.TEST_DB_PATH;
    expect(dbPath).toBeDefined();
    const shared = path.join(path.resolve(import.meta.dirname, '..'), 'temp', 'test-patterns.db');
    expect(dbPath).not.toBe(shared);
  });

  it('gives the copy the full database content', () => {
    const dbPath = process.env.TEST_DB_PATH ?? '';
    expect(existsSync(dbPath)).toBe(true);
    const main = path.resolve(import.meta.dirname, '..', '..', 'data', 'design-patterns.db');
    expect(statSync(dbPath).size).toBe(statSync(main).size);
  });
});
