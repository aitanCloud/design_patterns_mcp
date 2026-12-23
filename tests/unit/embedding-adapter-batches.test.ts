/**
 * EmbeddingServiceAdapter batches texts and, when a batch fails, embeds that batch's texts one
 * by one, with or without the circuit breaker (one `embedInBatches` path; SPEC §9 logs the
 * fallback with its cause). Order is kept across batches.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmbeddingServiceAdapter } from '../../src/adapters/embedding-service-adapter.js';
import { structuredLogger } from '../../src/utils/logger.js';

function fakeStrategy() {
  const vec = (text: string) => ({ values: [text.length], dimensions: 1, model: 'fake' });
  return {
    name: 'fake',
    model: 'fake',
    dimensions: 1,
    isAvailable: () => Promise.resolve(true),
    generateEmbedding: vi.fn((text: string) => Promise.resolve(vec(text))),
    batchGenerateEmbeddings: vi.fn((texts: string[]) =>
      texts.includes('bad')
        ? Promise.reject(new Error('batch endpoint down'))
        : Promise.resolve(texts.map(vec))
    ),
  };
}

describe.each([true, false])('EmbeddingServiceAdapter batches (circuit breaker %s)', breaker => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('embeds in batches, falls back per text for a failed batch, keeps order', async () => {
    const warnSpy = vi.spyOn(structuredLogger, 'warn');
    const adapter = new EmbeddingServiceAdapter({
      cacheEnabled: false,
      batchSize: 2,
      retryAttempts: 1,
      retryDelay: 0,
      circuitBreakerEnabled: breaker,
    });
    const strategy = fakeStrategy();
    (adapter as unknown as { strategy: unknown }).strategy = strategy;

    const result = await adapter.generateEmbeddings(['a', 'bb', 'bad', 'dddd', 'eeeee']);

    expect(result).toEqual([[1], [2], [3], [4], [5]]);
    expect(strategy.batchGenerateEmbeddings).toHaveBeenCalledTimes(3);
    expect(strategy.generateEmbedding.mock.calls.map(c => c[0])).toEqual(['bad', 'dddd']);
    expect(warnSpy).toHaveBeenCalledWith(
      'embedding-adapter',
      'Batch processing failed, falling back to individual processing',
      expect.objectContaining({ message: 'batch endpoint down' })
    );
  });

  it('rejects when no strategy is initialized instead of returning no embeddings', async () => {
    const adapter = new EmbeddingServiceAdapter({
      cacheEnabled: false,
      batchSize: 2,
      retryAttempts: 1,
      retryDelay: 0,
      circuitBreakerEnabled: breaker,
    });
    vi.spyOn(adapter, 'initialize').mockResolvedValue(undefined);

    await expect(adapter.generateEmbeddings(['a', 'bb'])).rejects.toThrow(
      'Embedding strategy not initialized'
    );
  });

  it('a batch answering the wrong number of vectors is logged and embedded per text', async () => {
    const warnSpy = vi.spyOn(structuredLogger, 'warn');
    const adapter = new EmbeddingServiceAdapter({
      cacheEnabled: false,
      batchSize: 3,
      retryAttempts: 1,
      retryDelay: 0,
      circuitBreakerEnabled: breaker,
    });
    const strategy = fakeStrategy();
    // The batch endpoint drops the last text of every batch.
    strategy.batchGenerateEmbeddings.mockImplementation((texts: string[]) =>
      Promise.resolve(
        texts.slice(0, -1).map(t => ({ values: [t.length], dimensions: 1, model: 'fake' }))
      )
    );
    (adapter as unknown as { strategy: unknown }).strategy = strategy;

    const result = await adapter.generateEmbeddings(['a', 'bb', 'ccc', 'dddd']);

    expect(result).toEqual([[1], [2], [3], [4]]);
    expect(warnSpy).toHaveBeenCalledWith(
      'embedding-adapter',
      'Batch processing failed, falling back to individual processing',
      expect.objectContaining({ message: 'Batch returned 2 embeddings for 3 texts' })
    );
  });
});
