/**
 * Strategy Pattern for Embedding Generation
 * Defines different algorithms for generating text embeddings
 */

import { logger } from '../services/logger.js';

export interface EmbeddingVector {
  dimensions: number;
  values: number[];
  model: string;
  normalized: boolean;
}

export interface EmbeddingStrategy {
  readonly name: string;
  readonly dimensions: number;
  readonly model: string;

  generateEmbedding(text: string): Promise<EmbeddingVector>;
  batchGenerateEmbeddings(texts: string[]): Promise<EmbeddingVector[]>;
  isAvailable(): Promise<boolean>;
}

/** 32-bit string hash used by the simple-hash embedding (absolute value). */
function simpleHash(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return Math.abs(hash);
}

/**
 * The deterministic simple-hash embedding (L2-normalised). This is the only copy:
 * stored `simple-hash` pattern embeddings and every query-side fallback must come
 * from this function so they live in the same vector space.
 */
export function simpleHashEmbedding(text: string, dimensions = 384): number[] {
  const words = text.toLowerCase().split(/\s+/);
  const embedding: number[] = Array<number>(dimensions).fill(0);

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const wordHash = simpleHash(word);

    for (let j = 0; j < Math.min(word.length, 10); j++) {
      const charCode = word.charCodeAt(j);
      const position = (wordHash + j + i * 7) % embedding.length;
      embedding[position] += (charCode / 255) * 0.5 + Math.sin(wordHash * j) * 0.3;
    }
  }

  const norm = Math.sqrt(embedding.reduce((sum, val) => sum + val * val, 0));
  return embedding.map(val => val / (norm || 1));
}

/**
 * Simple Hash-based Embedding Strategy (fallback)
 */
export class SimpleHashEmbeddingStrategy implements EmbeddingStrategy {
  readonly name = 'simple-hash';
  readonly dimensions = 384;
  readonly model = 'simplified-hash';

  async generateEmbedding(text: string): Promise<EmbeddingVector> {
    return Promise.resolve({
      dimensions: this.dimensions,
      values: simpleHashEmbedding(text, this.dimensions),
      model: this.model,
      normalized: true,
    });
  }

  async batchGenerateEmbeddings(texts: string[]): Promise<EmbeddingVector[]> {
    return Promise.all(texts.map(text => this.generateEmbedding(text)));
  }

  async isAvailable(): Promise<boolean> {
    return Promise.resolve(true); // Always available as fallback
  }
}

type FeatureExtractor = {
  (texts: string[], options?: Record<string, unknown>): Promise<{ data: number[] | Float32Array }>;
  (text: string, options?: Record<string, unknown>): Promise<{ data: number[] | Float32Array }>;
};

/**
 * Transformers.js model load state, shared by every TransformersEmbeddingStrategy in the
 * process (SPEC BR-10). The embedding factory creates new strategy instances freely, so a
 * per-instance budget would not bound anything, and each instance would load its own copy.
 */
const modelLoad: {
  extractor: FeatureExtractor | null;
  attempts: number;
  /** The current initialize() attempt, shared by concurrent callers. */
  inFlight: Promise<void> | null;
  /**
   * The underlying pipeline() download, which a timeout cannot cancel. While it is still
   * running, a retry waits on it again instead of starting a second download.
   */
  download: Promise<FeatureExtractor> | null;
} = { extractor: null, attempts: 0, inFlight: null, download: null };

/**
 * Transformers.js Embedding Strategy (primary)
 */
export class TransformersEmbeddingStrategy implements EmbeddingStrategy {
  readonly name = 'transformers-js';
  readonly dimensions = 384;
  readonly model = 'all-MiniLM-L6-v2';

  /** Model loads attempted per process before giving up (SPEC BR-10). */
  static readonly MAX_INIT_ATTEMPTS = 3;
  /** Upper bound on one model load (download + ONNX init). */
  static readonly INIT_TIMEOUT_MS = 120_000;

  async generateEmbedding(text: string): Promise<EmbeddingVector> {
    await this.initialize();

    const extractor = modelLoad.extractor;
    if (!extractor) {
      throw new Error('Transformers.js pipeline not available');
    }

    try {
      const response = await extractor([text], {
        pooling: 'mean',
        normalize: true,
      });

      const data = response.data;

      // Runtime validation for the dynamic import result
      if (!Array.isArray(data) && !(data instanceof Float32Array)) {
        throw new Error('Invalid embedding data: expected array or Float32Array of numbers');
      }

      const arrayData = Array.isArray(data) ? data : Array.from(data);
      if (!arrayData.every(v => typeof v === 'number')) {
        throw new Error('Invalid embedding data: expected array of numbers');
      }

      const values = arrayData;

      return {
        dimensions: this.dimensions,
        values,
        model: this.model,
        normalized: true,
      };
    } catch (error) {
      throw new Error(
        `Embedding generation failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        { cause: error }
      );
    }
  }

  async batchGenerateEmbeddings(texts: string[]): Promise<EmbeddingVector[]> {
    await this.initialize();

    const extractor = modelLoad.extractor;
    if (!extractor) {
      throw new Error('Transformers.js pipeline not available');
    }

    try {
      const response = await extractor(texts, {
        pooling: 'mean',
        normalize: true,
      });

      const data = response.data;

      if (!Array.isArray(data) && !(data instanceof Float32Array)) {
        throw new Error('Invalid embedding data: expected array or Float32Array of numbers');
      }

      const embeddingData = Array.isArray(data) ? data : Array.from(data);

      // Handle batch response
      const embeddings: EmbeddingVector[] = [];
      for (let i = 0; i < texts.length; i++) {
        const values = embeddingData.slice(i * this.dimensions, (i + 1) * this.dimensions);
        embeddings.push({
          dimensions: this.dimensions,
          values,
          model: this.model,
          normalized: true,
        });
      }

      return embeddings;
    } catch (error) {
      throw new Error(
        `Batch embedding generation failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        { cause: error }
      );
    }
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.initialize();
      return modelLoad.extractor !== null;
    } catch {
      return false;
    }
  }

  /**
   * Load the model once per process. A failure is logged with its cause and leaves the
   * strategy unavailable (the factory falls back); a later call may retry, at most
   * MAX_INIT_ATTEMPTS times per process across all instances. Concurrent callers share
   * one attempt, and a timed-out download is awaited again rather than duplicated.
   */
  private async initialize(): Promise<void> {
    if (modelLoad.extractor) return;
    if (modelLoad.inFlight) return modelLoad.inFlight;
    if (modelLoad.attempts >= TransformersEmbeddingStrategy.MAX_INIT_ATTEMPTS) return;

    modelLoad.inFlight = this.loadPipeline().finally(() => {
      modelLoad.inFlight = null;
    });
    return modelLoad.inFlight;
  }

  private async loadPipeline(): Promise<void> {
    modelLoad.attempts++;
    const attempt = modelLoad.attempts;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `model load timed out after ${TransformersEmbeddingStrategy.INIT_TIMEOUT_MS} ms`
              )
            ),
          TransformersEmbeddingStrategy.INIT_TIMEOUT_MS
        );
      });
      modelLoad.extractor = await Promise.race([this.startOrJoinDownload(), timeout]);
    } catch (error) {
      const exhausted = attempt >= TransformersEmbeddingStrategy.MAX_INIT_ATTEMPTS;
      logger.warn(
        'embedding-strategy',
        'Transformers.js model load failed; using fallback strategy',
        {
          error: error instanceof Error ? error.message : String(error),
          attempt,
          maxAttempts: TransformersEmbeddingStrategy.MAX_INIT_ATTEMPTS,
          willRetry: !exhausted,
        }
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private startOrJoinDownload(): Promise<FeatureExtractor> {
    // Dynamic import: @xenova/transformers (and its native sharp binding) may be missing.
    modelLoad.download ??= import('@xenova/transformers')
      .then(
        transformersModule =>
          transformersModule.pipeline(
            'feature-extraction',
            'Xenova/all-MiniLM-L6-v2'
          ) as unknown as Promise<FeatureExtractor>
      )
      .then(
        extractor => {
          // A download that finishes after its attempt timed out still serves later calls.
          modelLoad.extractor = extractor;
          modelLoad.download = null;
          return extractor;
        },
        (error: unknown) => {
          modelLoad.download = null;
          throw error;
        }
      );
    return modelLoad.download;
  }
}

/** Timeouts and retry bounds for Ollama calls (SPEC BR-7). */
export interface OllamaStrategyOptions {
  /** Per-request timeout. */
  timeoutMs?: number;
  /** Retries after the first attempt, for transient failures only. */
  maxRetries?: number;
  /** Backoff base: retry n waits retryBaseDelayMs * 2^(n-1). */
  retryBaseDelayMs?: number;
}

/** An HTTP failure, marked transient (408, 429, 5xx) or permanent. */
class OllamaHttpError extends Error {
  constructor(
    readonly status: number,
    detail: string
  ) {
    super(`Ollama API error: HTTP ${status}${detail ? ` ${detail}` : ''}`);
    this.name = 'OllamaHttpError';
  }

  get transient(): boolean {
    return this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

function isTransient(error: unknown): boolean {
  if (error instanceof OllamaHttpError) return error.transient;
  // fetch() network failures are TypeErrors; our own timeout is a TimeoutError.
  return error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError');
}

/** BR-8: a non-empty array of finite numbers, or an error naming the provider. */
function validateEmbedding(body: unknown): number[] {
  const embedding = (body as { embedding?: unknown } | null)?.embedding;
  if (
    !Array.isArray(embedding) ||
    embedding.length === 0 ||
    !embedding.every(v => typeof v === 'number' && Number.isFinite(v))
  ) {
    const shape = Array.isArray(embedding)
      ? `array of ${embedding.length}`
      : embedding === undefined
        ? 'missing'
        : typeof embedding;
    throw new Error(`Ollama returned an invalid embedding (${shape})`);
  }
  return embedding as number[];
}

/**
 * Ollama Embedding Strategy (alternative)
 */
export class OllamaEmbeddingStrategy implements EmbeddingStrategy {
  readonly name = 'ollama';
  readonly dimensions = 384;
  readonly model = 'all-minilm:l6-v2';

  private baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;

  constructor(baseUrl = 'http://localhost:11434', options: OllamaStrategyOptions = {}) {
    this.baseUrl = baseUrl;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 250;
  }

  async generateEmbedding(text: string): Promise<EmbeddingVector> {
    try {
      const body = await this.withRetry('embeddings', () => this.postEmbedding(text));
      const values = validateEmbedding(body);
      return {
        dimensions: values.length,
        values,
        model: this.model,
        normalized: false, // Ollama may not normalize by default
      };
    } catch (error) {
      throw new Error(
        `Ollama embedding generation failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        { cause: error }
      );
    }
  }

  async batchGenerateEmbeddings(texts: string[]): Promise<EmbeddingVector[]> {
    // Ollama doesn't support batch processing, so we process sequentially
    const embeddings: EmbeddingVector[] = [];

    for (const text of texts) {
      const embedding = await this.generateEmbedding(text);
      embeddings.push(embedding);
    }

    return embeddings;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const response = await this.request('/api/tags', { method: 'GET' }, 5000);
      if (!response.ok) {
        throw new OllamaHttpError(response.status, response.statusText);
      }

      const data = (await response.json()) as { models?: { name: string }[] };
      const hasModel =
        data.models?.some(
          (model: { name: string }) =>
            model.name.includes('all-minilm') || model.name.includes('embedding')
        ) ?? false;
      if (!hasModel) {
        logger.warn('embedding-strategy', 'Ollama unavailable: no embedding model installed', {
          baseUrl: this.baseUrl,
        });
      }
      return hasModel;
    } catch (error) {
      logger.warn('embedding-strategy', 'Ollama unavailable', {
        baseUrl: this.baseUrl,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async postEmbedding(text: string): Promise<unknown> {
    const response = await this.request(
      '/api/embeddings',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, prompt: text }),
      },
      this.timeoutMs
    );
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new OllamaHttpError(response.status, detail.slice(0, 200));
    }
    try {
      return await response.json();
    } catch (error) {
      throw new Error('Ollama returned a body that is not JSON', { cause: error });
    }
  }

  /** fetch with a timeout whose error says so (AbortSignal.timeout alone gives "aborted"). */
  private async request(pathname: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    try {
      return await fetch(`${this.baseUrl}${pathname}`, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      ) {
        const timeout = new Error(`request to ${pathname} timed out after ${timeoutMs} ms`, {
          cause: error,
        });
        timeout.name = 'TimeoutError';
        throw timeout;
      }
      throw error;
    }
  }

  /** Retry transient failures with exponential backoff, at most maxRetries times. */
  private async withRetry<T>(operation: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (error) {
        if (attempt >= this.maxRetries || !isTransient(error)) throw error;
        const delayMs = this.retryBaseDelayMs * 2 ** attempt;
        logger.warn('embedding-strategy', `Ollama ${operation} failed, retrying`, {
          attempt: attempt + 1,
          maxRetries: this.maxRetries,
          delayMs,
          error: error instanceof Error ? error.message : String(error),
        });
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }
}
