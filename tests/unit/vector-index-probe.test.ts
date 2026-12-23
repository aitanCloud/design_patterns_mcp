/**
 * `VectorOperationsService.hasVectorIndex` answers false when the probe fails, and logs why
 * (SPEC §9: no silent swallow). Before, the failure vanished in an empty catch.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VectorOperationsService } from '../../src/services/vector-operations.js';
import { logger } from '../../src/services/logger.js';

describe('vector index probe', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a failed probe is logged and answers false', () => {
    const warnSpy = vi.spyOn(logger, 'warn');
    const db = {
      queryOne: () => {
        throw new Error('database is closed');
      },
    };
    const vectorOps = new VectorOperationsService(
      db as never,
      {
        model: 'all-MiniLM-L6-v2',
        dimensions: 384,
        similarityThreshold: 0.3,
        maxResults: 10,
        cacheEnabled: false,
      } as never
    );

    expect(vectorOps.hasVectorIndex()).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      'vector-operations',
      'Vector index probe failed; treating the index as absent',
      { error: 'database is closed' }
    );
  });

  it('answers from the probe when it succeeds', () => {
    const db = { queryOne: () => ({ count: 1 }) };
    const vectorOps = new VectorOperationsService(db as never, {} as never);
    expect(vectorOps.hasVectorIndex()).toBe(true);
  });
});
