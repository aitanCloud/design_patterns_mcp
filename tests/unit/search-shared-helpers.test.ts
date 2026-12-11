/**
 * SPEC BR-14: PatternMatcher and the search handlers share one implementation of each
 * scoring/formatting step. These tests pin the shared helpers' behaviour (the values both
 * callers produced before the merge).
 */
import { describe, expect, it } from 'vitest';
import { toSemanticMatch } from '../../src/handlers/semantic-search-handler.js';
import { buildKeywordReasons } from '../../src/handlers/keyword-search-handler.js';
import { blendScores } from '../../src/handlers/hybrid-search-combiner.js';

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
