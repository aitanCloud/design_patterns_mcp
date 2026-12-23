/**
 * Affine quantization shared by EmbeddingCompressor (8-bit) and AdvancedEmbeddingCompressor
 * (4/8/16-bit), SPEC §9. A constant embedding (max === min) once gave scale 0, a zero point of
 * ±Infinity/NaN and garbage codes; it must round-trip exactly with finite parameters.
 */
import { describe, it, expect } from 'vitest';
import { EmbeddingCompressor, dequantizeLinear } from '../../src/services/embedding-compressor.js';
import {
  AdvancedEmbeddingCompressor,
  CompressionTechnique,
} from '../../src/services/advanced-embedding-compressor.js';

describe('affine quantization', () => {
  const compressor = new EmbeddingCompressor();

  it.each([[0.5], [-0.25], [0], [3]])(
    'quantize8Bit round-trips a constant embedding of %d',
    value => {
      const embedding = [value, value, value, value];
      const q = compressor.quantize8Bit(embedding);

      expect(Number.isFinite(q.scale)).toBe(true);
      expect(Number.isFinite(q.zeroPoint)).toBe(true);
      const restored = compressor.dequantize8Bit(q.quantized, q.scale, q.zeroPoint);
      restored.forEach(v => expect(v).toBeCloseTo(value, 6));
    }
  );

  it('quantize8Bit keeps the usual range behaviour for varied values', () => {
    const embedding = [-1, -0.5, 0, 0.5, 1];
    const q = compressor.quantize8Bit(embedding);

    expect(q.scale).toBeCloseTo(2 / 255, 9);
    const restored = dequantizeLinear(q.quantized, q.scale, q.zeroPoint);
    restored.forEach((v, i) => expect(Math.abs(v - embedding[i])).toBeLessThanOrEqual(q.scale));
  });

  it.each([CompressionTechnique.QUANTIZATION_4BIT, CompressionTechnique.QUANTIZATION_8BIT])(
    'advanced %s round-trips a constant embedding',
    async technique => {
      const advanced = new AdvancedEmbeddingCompressor();
      const embedding = new Array<number>(16).fill(0.75);

      const result = await advanced.compress(embedding, technique);

      expect(Number.isFinite(result.metadata.quantizationScale)).toBe(true);
      expect(Number.isFinite(result.metadata.quantizationZeroPoint)).toBe(true);
      expect(result.stats.reconstructionError).toBeCloseTo(0, 9);
    }
  );
});
