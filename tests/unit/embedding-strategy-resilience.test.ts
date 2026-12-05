/**
 * D5: failure paths of the network-backed embedding strategies.
 * SPEC BR-7 (timeouts, bounded retry of transient failures, logged causes),
 * BR-8 (validated embedding bodies), BR-10 (Transformers.js load failures logged,
 * bounded re-attempts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transformers = vi.hoisted(() => ({ pipeline: vi.fn() }));
vi.mock('@xenova/transformers', () => ({ pipeline: transformers.pipeline }));

import { OllamaEmbeddingStrategy } from '../../src/strategies/embedding-strategy.js';
import { logger } from '../../src/services/logger.js';

const OK_VECTOR = Array.from({ length: 384 }, (_, i) => i / 384);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A fetch that never answers unless its AbortSignal fires. */
function hangingFetch(_url: string, init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => {
      // AbortSignal.timeout() aborts with a DOMException named TimeoutError, as fetch does.
      const reason: unknown = init.signal?.reason;
      reject(reason instanceof Error ? reason : new Error('aborted'));
    });
  });
}

const FAST = { timeoutMs: 50, maxRetries: 2, retryBaseDelayMs: 1 };

describe('OllamaEmbeddingStrategy (BR-7, BR-8)', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('times out a request that never answers instead of hanging', async () => {
    vi.stubGlobal('fetch', vi.fn(hangingFetch));
    const strategy = new OllamaEmbeddingStrategy('http://ollama.test', { ...FAST, maxRetries: 0 });

    await expect(strategy.generateEmbedding('q')).rejects.toThrow(/timed out after 50 ms/);
  }, 2000);

  it('retries a transient 503 and succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(503, { error: 'loading model' }))
      .mockResolvedValueOnce(jsonResponse(200, { embedding: OK_VECTOR }));
    vi.stubGlobal('fetch', fetchMock);
    const strategy = new OllamaEmbeddingStrategy('http://ollama.test', FAST);

    const result = await strategy.generateEmbedding('q');

    expect(result.values).toEqual(OK_VECTOR);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(
      'embedding-strategy',
      expect.stringContaining('retrying'),
      expect.objectContaining({ attempt: 1 })
    );
  });

  it('gives up after the bounded number of retries', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(500, {})));
    vi.stubGlobal('fetch', fetchMock);
    const strategy = new OllamaEmbeddingStrategy('http://ollama.test', FAST);

    await expect(strategy.generateEmbedding('q')).rejects.toThrow(/HTTP 500/);
    expect(fetchMock).toHaveBeenCalledTimes(3); // 1 attempt + 2 retries
  });

  it('does not retry a permanent 4xx', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(404, { error: 'model not found' }));
    vi.stubGlobal('fetch', fetchMock);
    const strategy = new OllamaEmbeddingStrategy('http://ollama.test', FAST);

    await expect(strategy.generateEmbedding('q')).rejects.toThrow(/HTTP 404/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a body without an embedding', {}],
    ['an empty embedding', { embedding: [] }],
    ['a non-numeric embedding', { embedding: [0.1, 'x'] }],
    ['a non-finite embedding', { embedding: [0.1, null] }],
  ])('rejects %s with a named error, not a TypeError', async (_label, body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(200, body)));
    const strategy = new OllamaEmbeddingStrategy('http://ollama.test', FAST);

    await expect(strategy.generateEmbedding('q')).rejects.toThrow(
      /Ollama returned an invalid embedding/
    );
  });

  it('logs why it is unavailable instead of swallowing the error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    const strategy = new OllamaEmbeddingStrategy('http://ollama.test', FAST);

    await expect(strategy.isAvailable()).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith(
      'embedding-strategy',
      expect.stringContaining('Ollama unavailable'),
      expect.objectContaining({ error: 'fetch failed' })
    );
  });
});

describe('TransformersEmbeddingStrategy model load (BR-10)', () => {
  // The load state is per process, so each test gets a fresh module (and the logger
  // instance that fresh module uses).
  let TransformersEmbeddingStrategy: typeof import('../../src/strategies/embedding-strategy.js').TransformersEmbeddingStrategy;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.resetModules();
    transformers.pipeline.mockReset();
    ({ TransformersEmbeddingStrategy } =
      await import('../../src/strategies/embedding-strategy.js'));
    const fresh = await import('../../src/services/logger.js');
    warn = vi.spyOn(fresh.logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shares the attempt budget across instances (the factory makes new ones)', async () => {
    transformers.pipeline.mockRejectedValue(new Error('hub unreachable'));

    for (let i = 0; i < 5; i++) {
      await expect(new TransformersEmbeddingStrategy().isAvailable()).resolves.toBe(false);
    }
    expect(transformers.pipeline).toHaveBeenCalledTimes(
      TransformersEmbeddingStrategy.MAX_INIT_ATTEMPTS
    );
  });

  it('a later instance reuses the model an earlier one loaded', async () => {
    transformers.pipeline.mockResolvedValue(vi.fn());

    await expect(new TransformersEmbeddingStrategy().isAvailable()).resolves.toBe(true);
    await expect(new TransformersEmbeddingStrategy().isAvailable()).resolves.toBe(true);
    expect(transformers.pipeline).toHaveBeenCalledTimes(1);
  });

  it('after a timeout, waits on the abandoned load instead of starting a second download', async () => {
    vi.useFakeTimers();
    let resolveLoad: (v: unknown) => void = () => undefined;
    transformers.pipeline.mockReturnValueOnce(new Promise(r => (resolveLoad = r)));
    const strategy = new TransformersEmbeddingStrategy();

    const first = strategy.isAvailable();
    await vi.advanceTimersByTimeAsync(TransformersEmbeddingStrategy.INIT_TIMEOUT_MS);
    await expect(first).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith(
      'embedding-strategy',
      expect.stringContaining('Transformers.js model load failed'),
      expect.objectContaining({ error: expect.stringContaining('timed out') as unknown })
    );

    const second = strategy.isAvailable();
    resolveLoad(vi.fn());
    await expect(second).resolves.toBe(true);
    expect(transformers.pipeline).toHaveBeenCalledTimes(1);
  });

  it('logs the load failure cause and retries the load on a later call', async () => {
    const extractor = vi.fn().mockResolvedValue({ data: new Float32Array(OK_VECTOR) });
    transformers.pipeline
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(extractor);
    const strategy = new TransformersEmbeddingStrategy();

    await expect(strategy.isAvailable()).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith(
      'embedding-strategy',
      expect.stringContaining('Transformers.js model load failed'),
      expect.objectContaining({ error: 'network down', attempt: 1 })
    );

    await expect(strategy.isAvailable()).resolves.toBe(true);
    expect(transformers.pipeline).toHaveBeenCalledTimes(2);
  });

  it('stops re-attempting after MAX_INIT_ATTEMPTS failures', async () => {
    transformers.pipeline.mockRejectedValue(new Error('network down'));
    const strategy = new TransformersEmbeddingStrategy();

    for (let i = 0; i < 5; i++) {
      await expect(strategy.isAvailable()).resolves.toBe(false);
    }
    expect(transformers.pipeline).toHaveBeenCalledTimes(
      TransformersEmbeddingStrategy.MAX_INIT_ATTEMPTS
    );
  });

  it('shares one in-flight load between concurrent callers', async () => {
    let resolveLoad: (v: unknown) => void = () => undefined;
    transformers.pipeline.mockReturnValueOnce(new Promise(r => (resolveLoad = r)));
    const strategy = new TransformersEmbeddingStrategy();

    const both = Promise.all([strategy.isAvailable(), strategy.isAvailable()]);
    resolveLoad(vi.fn());
    await expect(both).resolves.toEqual([true, true]);
    expect(transformers.pipeline).toHaveBeenCalledTimes(1);
  });
});
