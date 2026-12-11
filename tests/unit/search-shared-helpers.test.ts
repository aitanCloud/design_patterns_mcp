/**
 * SPEC BR-14: PatternMatcher and the search handlers share one implementation of each
 * scoring/formatting step. These tests pin the shared helpers' behaviour (the values both
 * callers produced before the merge).
 */
import { describe, expect, it } from 'vitest';
import { toSemanticMatch } from '../../src/handlers/semantic-search-handler.js';
import { buildKeywordReasons } from '../../src/handlers/keyword-search-handler.js';
import {
  blendScores,
  DynamicAlphaTuner,
  mergeHybridMatches,
} from '../../src/handlers/hybrid-search-combiner.js';
import { createPatternMatcher } from '../../src/services/pattern-matcher.js';
import type { DatabaseManager } from '../../src/services/database-manager.js';
import type { VectorOperationsService } from '../../src/services/vector-operations.js';
import type { DynamicAlphaResult, MatchResult } from '../../src/types/search-types.js';

describe('toSemanticMatch (BR-14)', () => {
  it('maps a vector search result to a semantic match', () => {
    const match = toSemanticMatch({
      patternId: 'observer',
      score: 0.8234,
      pattern: {
        id: 'observer',
        name: 'Observer',
        category: 'Behavioral',
        description: 'Notify dependents',
        tags: [],
      },
    });
    expect(match).toEqual({
      pattern: {
        id: 'observer',
        name: 'Observer',
        category: 'Behavioral',
        description: 'Notify dependents',
      },
      confidence: 0.8234,
      matchType: 'semantic',
      reasons: ['Semantic similarity: 82.3%'],
      metadata: { semanticScore: 0.8234, finalScore: 0.8234 },
    });
  });

  it('fills placeholders when the pattern row is missing', () => {
    const match = toSemanticMatch({ patternId: 'ghost', score: 0.1 });
    expect(match.pattern).toEqual({
      id: 'ghost',
      name: 'Unknown Pattern',
      category: 'Unknown',
      description: 'No description available',
    });
  });
});

describe('buildKeywordReasons (BR-14)', () => {
  const pattern = {
    id: 'factory',
    name: 'Factory Method',
    category: 'Creational',
    description: 'Create objects without naming the class',
  };

  it('names each field a query word appears in', () => {
    expect(buildKeywordReasons(['factory', 'create', 'creational'], pattern)).toEqual([
      'Pattern name contains "factory"',
      'Pattern description mentions "create"',
      'Pattern category matches "creational"',
    ]);
  });

  it('falls back to a generic reason when nothing matches', () => {
    expect(buildKeywordReasons(['zzz'], pattern)).toEqual(['Keyword-based pattern match']);
    expect(buildKeywordReasons([], pattern)).toEqual(['Keyword-based pattern match']);
  });
});

describe('blendScores (BR-14)', () => {
  it('weights the two scores when both are present', () => {
    expect(blendScores(0.8, 0.4, 0.75, 0.25)).toBeCloseTo(0.7, 10);
  });

  it('uses the one score present', () => {
    expect(blendScores(0.6, 0, 0.5, 0.5)).toBe(0.6);
    expect(blendScores(0, 0.3, 0.5, 0.5)).toBe(0.3);
    expect(blendScores(0, 0, 0.5, 0.5)).toBe(0);
  });

  it('clamps to [0, 1] (BR-3)', () => {
    expect(blendScores(1.7, 0, 0.5, 0.5)).toBe(1);
    expect(blendScores(-0.2, -0.5, 0.5, 0.5)).toBe(0);
  });
});

describe('hybrid merge keeps each caller its keyword scale (BR-14)', () => {
  // PatternMatcher stores the raw keyword score (0..~20) and divides it by 10; the hybrid
  // handler's scores are already in [0, 1]. Swapping the normalisers would rank a raw 6 as 0.99.
  const pattern = { id: 'p', name: 'P', category: 'C', description: 'D' };
  const semantic: MatchResult = {
    pattern,
    confidence: 0.5,
    matchType: 'semantic',
    reasons: ['s'],
    metadata: { semanticScore: 0.5, finalScore: 0.5 },
  };
  const keyword: MatchResult = {
    pattern,
    confidence: 0.6,
    matchType: 'keyword',
    reasons: ['k'],
    metadata: { keywordScore: 6, finalScore: 0.6 },
  };

  it('PatternMatcher normalises a raw keyword score of 6 to 0.6 before blending', () => {
    const matcher = createPatternMatcher({} as DatabaseManager, {} as VectorOperationsService);
    const internals = matcher as unknown as {
      combineMatches(matches: MatchResult[], alpha: DynamicAlphaResult): MatchResult[];
    };
    const alpha = { semanticAlpha: 0.7, keywordAlpha: 0.3 } as DynamicAlphaResult;

    const [merged] = internals.combineMatches.call(matcher, [semantic, keyword], alpha);

    expect(merged.metadata.keywordScore).toBeCloseTo(0.6, 10);
    expect(merged.confidence).toBeCloseTo(0.7 * 0.5 + 0.3 * 0.6, 10);
    expect(merged.matchType).toBe('hybrid');
    expect(merged.reasons).toEqual(['s', 'k']);
  });

  it('mergeHybridMatches gives one match per pattern in first-seen order', () => {
    const first = { ...semantic, pattern: { ...pattern, id: 'q' } };
    const merged = mergeHybridMatches([first, semantic, keyword], 0.5, 0.5, raw => raw / 10);
    expect(merged.map(m => m.pattern.id)).toEqual(['q', 'p']);
    expect(merged[1].metadata).toEqual({ semanticScore: 0.5, keywordScore: 0.6, finalScore: 0.55 });
  });
});

/**
 * BR-14 weights: the config's semanticWeight/keywordWeight scale each source when hybrid search is
 * off; with hybrid on, the DynamicAlphaTuner's alphas are used for scaling and the merge. The
 * tuner always returns numeric alphas, so the pre-merge `?? config` fallback was unreachable and
 * dropping it changed no behaviour.
 */
describe('PatternMatcher weights (BR-14)', () => {
  const pattern = { id: 'p', name: 'P', category: 'C', description: 'd', tags: [] };
  const fresh = (matchType: 'semantic' | 'keyword', confidence: number): MatchResult => ({
    pattern,
    confidence,
    matchType,
    reasons: [matchType],
    metadata:
      matchType === 'semantic'
        ? { semanticScore: confidence, finalScore: confidence }
        : { keywordScore: confidence, finalScore: confidence },
  });
  type Internals = {
    semanticSearch(): Promise<MatchResult[]>;
    keywordSearch(): Promise<MatchResult[]>;
    combineMatches(matches: MatchResult[], alpha: DynamicAlphaResult): MatchResult[];
    performMatching(request: { id: string; query: string }): Promise<MatchResult[]>;
  };
  const build = (config: Record<string, unknown>) => {
    const matcher = createPatternMatcher({} as DatabaseManager, {} as VectorOperationsService, {
      useSemanticSearch: true,
      useKeywordSearch: true,
      ...config,
    });
    const internals = matcher as unknown as Internals;
    internals.semanticSearch = () => Promise.resolve([fresh('semantic', 1)]);
    internals.keywordSearch = () => Promise.resolve([fresh('keyword', 1)]);
    return internals;
  };

  it('scales each source by the configured weights when hybrid search is off', async () => {
    const internals = build({ useHybridSearch: false, semanticWeight: 0.9, keywordWeight: 0.1 });
    const matches = await internals.performMatching({ id: 'r', query: 'observer' });
    expect(matches.map(m => [m.matchType, m.confidence])).toEqual([
      ['semantic', 0.9],
      ['keyword', 0.1],
    ]);
  });

  it('uses the tuner alphas, not the config weights, when hybrid search is on', async () => {
    const internals = build({ useHybridSearch: true, semanticWeight: 0.9, keywordWeight: 0.1 });
    let seen: DynamicAlphaResult | undefined;
    const original = internals.combineMatches.bind(internals);
    internals.combineMatches = (matches, alpha) => {
      seen = alpha;
      return original(matches, alpha);
    };
    await internals.performMatching({ id: 'r', query: 'observer' });
    expect(seen).toBeDefined();
    expect(seen?.semanticAlpha).not.toBe(0.9);
    expect(seen?.semanticAlpha).toBeGreaterThan(0);
    expect(seen?.keywordAlpha).toBeGreaterThan(0);
  });

  it.each(['', '   ', 'x'.repeat(2000), 'observer pattern'])(
    'the tuner returns finite alphas for %#',
    query => {
      const alpha = new DynamicAlphaTuner(0.2).calculateAlpha(query);
      expect(Number.isFinite(alpha.semanticAlpha)).toBe(true);
      expect(Number.isFinite(alpha.keywordAlpha)).toBe(true);
    }
  );
});
