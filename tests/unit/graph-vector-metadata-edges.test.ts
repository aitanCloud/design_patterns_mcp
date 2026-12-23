/**
 * GraphVectorService.buildKNNGraph metadata edges (SPEC §9): patterns sharing a category get a
 * 0.15 edge and patterns sharing a tag a 0.1 edge (summed when both hold). A malformed tags or
 * embedding JSON row is logged with its pattern id and skipped; it never aborts the build.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { GraphVectorService } from '../../src/services/graph-vector-service.js';
import { logger } from '../../src/services/logger.js';
import type { VectorOperationsService } from '../../src/services/vector-operations.js';
import type { DatabaseManager } from '../../src/services/database-manager.js';

const patterns = [
  { id: 'a', category: 'Creational', tags: '["shared","only-a"]' },
  { id: 'b', category: 'Creational', tags: '["shared"]' },
  { id: 'c', category: 'Structural', tags: '["shared"]' },
  { id: 'd', category: 'Structural', tags: 'not json' },
];
const embeddings = [
  { pattern_id: 'a', embedding: '[0.1,0.2]' },
  { pattern_id: 'b', embedding: '[0.2,0.1]' },
  { pattern_id: 'c', embedding: '[0.3,0.3]' },
  { pattern_id: 'd', embedding: '[0.4,0.1]' },
  { pattern_id: 'e', embedding: '{broken' },
];

function makeService(): GraphVectorService {
  const db = {
    query: vi.fn((sql: string) => (sql.includes('pattern_embeddings') ? embeddings : patterns)),
    queryOne: vi.fn((_sql: string, params: string[]) => patterns.find(p => p.id === params[0])),
  } as unknown as DatabaseManager;
  const vectorOps = {
    searchSimilar: vi.fn().mockReturnValue([]),
  } as unknown as VectorOperationsService;
  return new GraphVectorService(vectorOps, db, { useMetadataEdges: true });
}

describe('GraphVectorService metadata edges', () => {
  afterEach(() => vi.restoreAllMocks());

  it('adds category and tag edges and skips malformed rows with a warning', async () => {
    const warn = vi.spyOn(logger, 'warn');

    const graph = await makeService().buildKNNGraph();

    expect([...graph.keys()].sort()).toEqual(['a', 'b', 'c', 'd']);
    const aToB = graph.get('a')?.neighbors.find(n => n.id === 'b');
    expect(aToB?.weight).toBeCloseTo(0.25, 9); // same category (0.15) + shared tag (0.1)
    const aToC = graph.get('a')?.neighbors.find(n => n.id === 'c');
    expect(aToC).toMatchObject({ weight: 0.1, distance: 0.9 });
    const cToD = graph.get('c')?.neighbors.find(n => n.id === 'd');
    expect(cToD).toMatchObject({ weight: 0.15, distance: 0.85 });
    expect(graph.get('d')?.metadata).toEqual({ category: 'Structural', tags: [] });

    expect(warn).toHaveBeenCalledWith(
      'graph-vector-service',
      expect.stringContaining('tags'),
      expect.objectContaining({ patternId: 'd' })
    );
    expect(warn).toHaveBeenCalledWith(
      'graph-vector-service',
      expect.stringContaining('embedding'),
      expect.objectContaining({ patternId: 'e' })
    );
  });
});
