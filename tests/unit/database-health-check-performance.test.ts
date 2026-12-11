/**
 * SPEC FR-5: the database health check's performance probe queries the real schema tables
 * (`patterns`, `pattern_relationships`, `pattern_embeddings`). A probe query that fails is
 * reported (DEGRADED, named in the message and details, logged) and never timed as a made-up
 * 100 ms. Before the fix it queried `relationships` and `vectors`, which do not exist.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseHealthCheck } from '../../src/health/database-health-check.js';
import { HealthStatus } from '../../src/health/types.js';
import { DatabaseManager } from '../../src/services/database-manager.js';
import { logger } from '../../src/services/logger.js';

const SCHEMA = [
  'CREATE TABLE patterns (id TEXT PRIMARY KEY, name TEXT)',
  'CREATE TABLE pattern_relationships (id TEXT PRIMARY KEY, source_pattern_id TEXT)',
  'CREATE TABLE pattern_embeddings (pattern_id TEXT PRIMARY KEY, embedding TEXT)',
];

interface PerformanceDetails {
  queryCount: number;
  failedQueries: Array<{ query: string; error: string }>;
}

async function openDb(statements: string[]): Promise<DatabaseManager> {
  const db = new DatabaseManager({ filename: ':memory:' });
  await db.initialize();
  for (const sql of statements) db.execute(sql);
  return db;
}

describe('DatabaseHealthCheck performance probe (FR-5)', () => {
  let db: DatabaseManager;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
  });

  it('runs every probe query against the real schema without failures', async () => {
    db = await openDb(SCHEMA);
    const result = await new DatabaseHealthCheck(db).check();

    const performance = result.details?.performance as PerformanceDetails;
    expect(performance.failedQueries).toEqual([]);
    expect(performance.queryCount).toBe(3);
    expect(result.status).toBe(HealthStatus.HEALTHY);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('reports a failed probe query as DEGRADED, named and logged', async () => {
    db = await openDb(SCHEMA.slice(0, 2)); // no pattern_embeddings table
    const result = await new DatabaseHealthCheck(db).check();

    const performance = result.details?.performance as PerformanceDetails;
    expect(performance.queryCount).toBe(2);
    expect(performance.failedQueries).toHaveLength(1);
    expect(performance.failedQueries[0].query).toContain('pattern_embeddings');
    expect(performance.failedQueries[0].error).toMatch(/no such table/);
    expect(result.status).toBe(HealthStatus.DEGRADED);
    expect(result.message).toMatch(/1 of 3 probe queries failed/);
    expect(warnSpy).toHaveBeenCalledWith(
      'database-health-check',
      expect.stringContaining('pattern_embeddings'),
      expect.any(Error)
    );
  });
});
