/**
 * D4 / SPEC §3 "Strategy fallback": the simple-hash fallback that turns a query into a
 * vector must be the same function that produced the stored simple-hash pattern
 * embeddings, or fallback-mode semantic search compares vectors from two different
 * spaces. It used to be copied into four classes, and SemanticSearchService's copy
 * had drifted to a different formula.
 */
import { describe, expect, it } from 'vitest';
import { SimpleHashEmbeddingStrategy } from '../../src/strategies/embedding-strategy.js';
import { SemanticSearchService } from '../../src/services/semantic-search.js';
import { SemanticSearchHandler } from '../../src/handlers/semantic-search-handler.js';
import { PatternMatcher } from '../../src/services/pattern-matcher.js';
import { CacheService } from '../../src/services/cache.js';
import type { DatabaseManager } from '../../src/services/database-manager.js';
import type { VectorOperationsService } from '../../src/services/vector-operations.js';

type WithFallback = { generateFallbackEmbedding(text: string): number[] };

const db = {} as DatabaseManager;
const vectorOps = {} as VectorOperationsService;
const TEXTS = ['factory pattern for objects', 'Observer', '  mixed   CASE words 42 '];

describe('simple-hash fallback embedding is one function', () => {
  const fallbacks: Array<[string, WithFallback]> = [
    [
      'SemanticSearchService',
      new SemanticSearchService(db, vectorOps, {
        modelName: 'test',
        maxResults: 5,
        similarityThreshold: 0,
        contextWindow: 1,
        useQueryExpansion: false,
        useReRanking: false,
      }) as unknown as WithFallback,
    ],
    [
      'SemanticSearchHandler',
      new SemanticSearchHandler(vectorOps, new CacheService()) as unknown as WithFallback,
    ],
    [
      'PatternMatcher',
      new PatternMatcher(db, vectorOps, {
        maxResults: 5,
        minConfidence: 0,
        useSemanticSearch: true,
        useKeywordSearch: true,
        useHybridSearch: false,
        semanticWeight: 0.5,
        keywordWeight: 0.5,
      }) as unknown as WithFallback,
    ],
  ];

  for (const [name, holder] of fallbacks) {
    it(`${name} produces the stored simple-hash vectors`, async () => {
      const strategy = new SimpleHashEmbeddingStrategy();
      for (const text of TEXTS) {
        const expected = (await strategy.generateEmbedding(text)).values;
        expect(holder.generateFallbackEmbedding(text)).toEqual(expected);
      }
    });
  }
});
