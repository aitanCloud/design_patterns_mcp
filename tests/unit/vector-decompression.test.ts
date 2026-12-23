/**
 * `VectorOperationsService.decompressEmbedding` with the advanced compressor: 8- and 16-bit
 * codes go through the shared `dequantizeLinear` (one copy, SPEC §9), arrays pass through,
 * anything else is an error.
 */
import { describe, expect, it } from 'vitest';
import { VectorOperationsService } from '../../src/services/vector-operations.js';
import { AdvancedEmbeddingCompressor } from '../../src/services/advanced-embedding-compressor.js';

const service = new VectorOperationsService(
  {} as never,
  {} as never,
  new AdvancedEmbeddingCompressor()
);
const metadata = { quantizationScale: 0.5, quantizationZeroPoint: 2 };

describe('decompressEmbedding (advanced compressor)', () => {
  it('dequantizes Int8, Uint8 and Int16 codes as (q - zeroPoint) * scale', () => {
    expect(service.decompressEmbedding(new Int8Array([10, -6]), metadata)).toEqual([4, -4]);
    expect(service.decompressEmbedding(new Uint8Array([2, 4]), metadata)).toEqual([0, 1]);
    expect(service.decompressEmbedding(new Int16Array([302, -98]), metadata)).toEqual([150, -50]);
  });

  it('defaults scale 1 and zero point 0, passes arrays through, rejects other formats', () => {
    expect(service.decompressEmbedding(new Int8Array([3]), {})).toEqual([3]);
    expect(service.decompressEmbedding([0.25, 0.5] as never, metadata)).toEqual([0.25, 0.5]);
    expect(() => service.decompressEmbedding(new Float32Array([1]) as never, metadata)).toThrow(
      'Unsupported compressed format'
    );
  });
});
