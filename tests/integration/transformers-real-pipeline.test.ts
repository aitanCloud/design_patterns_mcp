/**
 * SPEC BR-10 / §9 (D2 evidence): the real Transformers.js pipeline, not a mock, loads
 * Xenova/all-MiniLM-L6-v2 and produces usable embeddings with the dependency overrides in
 * package.json (protobufjs 7, sharp 0.35, forced over @xenova/transformers 2.17's ^6 / ^0.32).
 *
 * Runs whenever the model is in Transformers.js's local cache (the gate's own
 * generate-embeddings step downloads it on a networked first run); a machine that has never
 * downloaded it skips, saying why, rather than failing on a network fetch.
 */
import { existsSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { TransformersEmbeddingStrategy } from '../../src/strategies/embedding-strategy.js';

const MODEL_CACHE = path.resolve(
  import.meta.dirname,
  '../../node_modules/@xenova/transformers/.cache/Xenova/all-MiniLM-L6-v2'
);
const modelCached = existsSync(MODEL_CACHE);

function cosine(a: number[], b: number[]): number {
  return a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0);
}

describe.skipIf(!modelCached)(
  `real Transformers.js pipeline${modelCached ? '' : ` (skipped: no cached model at ${MODEL_CACHE})`}`,
  () => {
    it('loads the model and embeds text into normalised 384-d vectors that rank by meaning', async () => {
      const strategy = new TransformersEmbeddingStrategy();
      expect(await strategy.isAvailable()).toBe(true);

      const [observer, pubsub, sorting] = await Promise.all([
        strategy.generateEmbedding('notify subscribers when an object changes state'),
        strategy.generateEmbedding('publish events to listeners that registered interest'),
        strategy.generateEmbedding('quicksort partitions an array around a pivot'),
      ]);

      for (const e of [observer, pubsub, sorting]) {
        expect(e.values).toHaveLength(384);
        expect(e.values.every(Number.isFinite)).toBe(true);
        expect(Math.sqrt(cosine(e.values, e.values))).toBeCloseTo(1, 3);
      }
      expect(cosine(observer.values, pubsub.values)).toBeGreaterThan(
        cosine(observer.values, sorting.values) + 0.1
      );

      const batch = await strategy.batchGenerateEmbeddings(['singleton', 'factory method']);
      expect(batch).toHaveLength(2);
      expect(batch[0]?.values).toHaveLength(384);
    }, 60_000);
  }
);
