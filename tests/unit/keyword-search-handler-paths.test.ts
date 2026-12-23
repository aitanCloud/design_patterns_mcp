/**
 * KeywordSearchHandler's search and broadSearch share one BM25 match loop (`scoreMatches`,
 * SPEC BR-14): search applies minConfidence and the category filter; broadSearch applies the
 * lower broadSearchThreshold and no category filter. Both stop at maxResults, in score order.
 */
import { describe, expect, it } from 'vitest';
import { KeywordSearchHandler } from '../../src/handlers/keyword-search-handler.js';

const rows = [
  ['factory', 'Factory Method', 'Creational', 'Create objects through a factory method'],
  ['abstract-factory', 'Abstract Factory', 'Creational', 'Families of objects from a factory'],
  ['observer', 'Observer', 'Behavioral', 'Notify observers; no factory here at all'],
  ['adapter', 'Adapter', 'Structural', 'Convert one interface into another'],
].map(([id, name, category, description]) => ({
  id,
  name,
  category,
  description,
  complexity: 'Intermediate',
  tags: '[]',
}));

function handler(config = {}): KeywordSearchHandler {
  return new KeywordSearchHandler({ query: () => rows } as never, config);
}

describe('KeywordSearchHandler search paths (SPEC BR-14)', () => {
  it('search: ranked keyword matches with reasons and scores', async () => {
    const matches = await handler().search({ id: 'r', query: 'factory', maxResults: 10 });
    expect(matches.map(m => m.pattern.id)).toEqual(['abstract-factory', 'factory', 'observer']);
    for (const m of matches) {
      expect(m.matchType).toBe('keyword');
      expect(m.confidence).toBeLessThanOrEqual(0.99);
      expect(m.metadata?.finalScore).toBe(m.confidence);
    }
    expect(matches[1].reasons).toContain('Pattern name contains "factory"');
  });

  it('search: the category filter and maxResults apply', async () => {
    const filtered = await handler().search({
      id: 'r',
      query: 'factory',
      categories: ['Behavioral'],
    });
    expect(filtered.map(m => m.pattern.id)).toEqual(['observer']);

    const capped = await handler({ maxResults: 1 }).search({ id: 'r', query: 'factory' });
    expect(capped.map(m => m.pattern.id)).toEqual(['abstract-factory']);
  });

  it('broadSearch: lower threshold, categories ignored', async () => {
    const strict = await handler({ minConfidence: 0.9 }).search({ id: 'r', query: 'factory' });
    const broad = await handler({ minConfidence: 0.9 }).broadSearch({
      id: 'r',
      query: 'factory',
      categories: ['Structural'],
    });
    expect(strict.length).toBeLessThan(broad.length);
    expect(broad.map(m => m.pattern.id)).toEqual(['abstract-factory', 'factory', 'observer']);
  });
});
