/**
 * SemanticSearchService builds every SearchResult through one mapper (`toSearchResult`):
 * findSimilarPatterns now keeps the pattern's tags and reports `searchTime` as a duration in
 * ms, like search(). Before, its copy dropped the tags and put the epoch time (Date.now()) in
 * `searchTime`.
 */
import { describe, expect, it } from 'vitest';
import { SemanticSearchService } from '../../src/services/semantic-search.js';

const hit = {
  patternId: 'observer',
  score: 0.8,
  pattern: { name: 'Observer', category: 'Behavioral', description: 'Notify', tags: ['events'] },
};

function service(): SemanticSearchService {
  const vectorOps = {
    getEmbedding: () => [0.1, 0.2],
    searchSimilar: () => [hit, { ...hit, patternId: 'self' }],
  };
  return new SemanticSearchService({} as never, vectorOps as never, {
    modelName: 'm',
    maxResults: 5,
    similarityThreshold: 0,
    contextWindow: 0,
    useQueryExpansion: false,
    useReRanking: false,
  });
}

describe('SemanticSearchService.findSimilarPatterns', () => {
  it('keeps tags, excludes the source pattern and reports a duration', async () => {
    const results = await service().findSimilarPatterns('self');

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      patternId: 'observer',
      rank: 1,
      score: 0.8,
      pattern: {
        id: 'observer',
        name: 'Observer',
        category: 'Behavioral',
        description: 'Notify',
        complexity: 'Intermediate',
        tags: ['events'],
      },
      metadata: { searchQuery: 'similar to self', totalCandidates: 2, similarityMethod: 'cosine' },
    });
    expect(results[0].metadata.searchTime).toBeGreaterThanOrEqual(0);
    expect(results[0].metadata.searchTime).toBeLessThan(60000);
  });
});
