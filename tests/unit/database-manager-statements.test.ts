/**
 * DatabaseManager's pooled prepared-statement path (one `runPrepared` for execute, query and
 * queryOne; SPEC BR-22): binding, statement reuse across calls, and failure logging.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../../src/services/database-manager.js';
import { logger } from '../../src/services/logger.js';

describe('DatabaseManager prepared statements (SPEC BR-22)', () => {
  let db: DatabaseManager;

  beforeEach(async () => {
    db = new DatabaseManager({ filename: ':memory:' });
    await db.initialize();
    db.execute('CREATE TABLE t (n INTEGER, label TEXT)');
    for (const [n, label] of [
      [1, 'one'],
      [2, 'two'],
      [3, 'three'],
    ] as const) {
      db.execute('INSERT INTO t (n, label) VALUES (?, ?)', [n, label]);
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
  });

  it('execute binds parameters; query and queryOne read the rows back', () => {
    expect(db.query<{ n: number }>('SELECT n FROM t ORDER BY n')).toEqual([
      { n: 1 },
      { n: 2 },
      { n: 3 },
    ]);
    expect(db.queryOne<{ label: string }>('SELECT label FROM t WHERE n = ?', [2])).toEqual({
      label: 'two',
    });
    expect(db.queryOne('SELECT label FROM t WHERE n = ?', [9])).toBeNull();
  });

  it('a reused statement starts from the first row with fresh bindings every call', () => {
    const sql = 'SELECT n FROM t WHERE n >= ? ORDER BY n';
    expect(db.queryOne<{ n: number }>(sql, [2])).toEqual({ n: 2 });
    expect(db.query<{ n: number }>(sql, [1]).map(r => r.n)).toEqual([1, 2, 3]);
    expect(db.queryOne<{ n: number }>(sql, [3])).toEqual({ n: 3 });
    // queryOne leaves the cursor mid-result; the next run of the same SQL must not continue it.
    const all = 'SELECT n FROM t ORDER BY n';
    expect(db.queryOne<{ n: number }>(all)).toEqual({ n: 1 });
    expect(db.query<{ n: number }>(all).map(r => r.n)).toEqual([1, 2, 3]);
  });

  it('a failing statement is logged with its SQL and rethrown; the next run reads every row', () => {
    let failNext = true;
    db.getDatabase().create_function('flaky', (n: number) => {
      if (failNext && n === 2) {
        failNext = false;
        throw new Error('flaky failed');
      }
      return n;
    });
    const errorSpy = vi.spyOn(logger, 'error');
    const sql = 'SELECT flaky(n) AS n FROM t ORDER BY n';

    expect(() => db.query(sql)).toThrow(/flaky failed/);
    expect(errorSpy).toHaveBeenCalledWith(
      'database-manager',
      `Query failed: ${sql}`,
      expect.any(Error)
    );
    expect(db.query<{ n: number }>(sql).map(r => r.n)).toEqual([1, 2, 3]);

    expect(() => db.execute('INSERT INTO missing_table VALUES (1)')).toThrow(/no such table/);
    expect(errorSpy).toHaveBeenCalledWith(
      'database-manager',
      'Execute failed: INSERT INTO missing_table VALUES (1)',
      expect.any(Error)
    );
  });
});
