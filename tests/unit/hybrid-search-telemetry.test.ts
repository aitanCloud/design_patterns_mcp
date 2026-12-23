/**
 * HybridSearchEngine.search telemetry (SPEC §9): search_start and search_error carry the same
 * context (query cut to 100 chars, context id, strategy, user, session); search_error also
 * carries the cause, so a failed search can be diagnosed from telemetry alone.
 */
import { describe, it, expect, vi } from 'vitest';
import { HybridSearchEngine } from '../../src/services/hybrid-search-engine.js';
import type { VectorOperationsService } from '../../src/services/vector-operations.js';
import type { DatabaseManager } from '../../src/services/database-manager.js';
import type { CacheService } from '../../src/services/cache.js';
import type { TelemetryService } from '../../src/services/telemetry-service.js';

describe('HybridSearchEngine search telemetry', () => {
  it('records search_start and search_error with the shared context and the cause', async () => {
    const recordEvent = vi.fn();
    const vectorOps = {
      searchSimilar: vi.fn().mockReturnValue([]),
    } as unknown as VectorOperationsService;
    const db = {
      execute: vi.fn(),
      query: vi.fn().mockReturnValue([]),
      queryOne: vi.fn(),
    } as unknown as DatabaseManager;
    const engine = new HybridSearchEngine(vectorOps, db, {} as CacheService, {}, {
      recordEvent,
      recordSearchMetrics: vi.fn(),
    } as unknown as TelemetryService);
    vi.spyOn(engine, 'analyzeQuery').mockImplementation(() => {
      throw new Error('index offline');
    });
    const query = 'q'.repeat(150);

    await expect(
      engine.search(query, [0.1, 0.2], { id: 'ctx-1', userId: 'u1', sessionId: 's1' })
    ).rejects.toThrow('index offline');

    const types = recordEvent.mock.calls.map(([e]) => (e as { type: string }).type);
    expect(types[0]).toBe('search_start');
    expect(types).toContain('search_error');
    const shared = {
      query: 'q'.repeat(100),
      contextId: 'ctx-1',
      userId: 'u1',
      sessionId: 's1',
    };
    const start = recordEvent.mock.calls[0][0] as { context: Record<string, unknown> };
    expect(start.context).toMatchObject({ ...shared, strategy: 'hybrid' });
    const errorEvent = recordEvent.mock.calls.find(
      ([e]) => (e as { type: string }).type === 'search_error'
    )?.[0] as { context: Record<string, unknown> };
    expect(errorEvent.context).toMatchObject({ ...shared, error: 'index offline' });
  });
});
