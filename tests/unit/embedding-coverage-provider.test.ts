/**
 * SPEC FR-5: the embedding-coverage provider has one implementation
 * (`createDatabaseCoverageProvider`), used by the server's fallback wiring and the DI container.
 * A failed pattern count is a failed check, never "0 patterns" (which made an empty vector store
 * on a broken database read as 100% coverage).
 */
import { describe, expect, it } from 'vitest';
import {
  EmbeddingCoverageHealthCheck,
  createDatabaseCoverageProvider,
} from '../../src/health/embedding-coverage-health-check.js';
import { HealthStatus } from '../../src/health/types.js';
import type { DatabaseManager } from '../../src/services/database-manager.js';
import type { VectorOperationsService } from '../../src/services/vector-operations.js';

function fakeDb(query: () => unknown[]): DatabaseManager {
  return { query } as unknown as DatabaseManager;
}

function fakeVectorOps(totalVectors: number): VectorOperationsService {
  return { getStats: () => ({ totalVectors }) } as unknown as VectorOperationsService;
}

describe('createDatabaseCoverageProvider (FR-5)', () => {
  it('reads the pattern count from the database and the vector count from vectorOps', () => {
    const provider = createDatabaseCoverageProvider(
      fakeDb(() => [{ c: 710 }]),
      fakeVectorOps(700)
    );
    expect(provider.getPatternCount()).toBe(710);
    expect(provider.getTotalVectors()).toBe(700);
  });

  it('counts an empty result as 0 patterns', () => {
    const provider = createDatabaseCoverageProvider(
      fakeDb(() => []),
      fakeVectorOps(0)
    );
    expect(provider.getPatternCount()).toBe(0);
  });

  it('a failed count makes the coverage check UNHEALTHY with the cause, not HEALTHY', async () => {
    const provider = createDatabaseCoverageProvider(
      fakeDb(() => {
        throw new Error('no such table: patterns');
      }),
      fakeVectorOps(0)
    );
    const result = await new EmbeddingCoverageHealthCheck(provider).check();
    expect(result.status).toBe(HealthStatus.UNHEALTHY);
    expect(result.message).toContain('no such table: patterns');
  });
});
