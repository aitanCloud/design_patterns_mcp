/**
 * SPEC FR-3 / §9 Observability: get_pattern_details renders the pattern's code examples. Malformed
 * examples JSON, or an entry without code, is logged with the pattern id and skipped; it never
 * fails the tool, and one bad entry does not hide the good ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatPatternDetailsText } from '../../src/mcp/pattern-details-formatter.js';
import { logger } from '../../src/services/logger.js';
import type { PatternRow } from '../../src/mcp/types.js';

function row(examples: string | undefined): PatternRow {
  return { id: 'observer', name: 'Observer', category: 'Behavioral', examples };
}

describe('formatPatternDetailsText examples (FR-3)', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders each example with its language and code', () => {
    const text = formatPatternDetailsText(
      row(JSON.stringify({ typescript: { description: 'TS', code: 'class Subject {}' } })),
      []
    );
    expect(text).toContain('### Typescript');
    expect(text).toContain('```typescript\nclass Subject {}\n```');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('logs malformed examples JSON with the pattern id and renders the rest', () => {
    const text = formatPatternDetailsText(row('{ not json'), []);
    expect(text).toContain('# Observer (Behavioral)');
    expect(text).not.toContain('Code Examples');
    expect(warnSpy).toHaveBeenCalledWith(
      'pattern-details-formatter',
      expect.stringContaining('observer'),
      expect.any(Error)
    );
  });

  it('skips an entry without code, logs it, and keeps the good entries', () => {
    const text = formatPatternDetailsText(
      row(JSON.stringify({ python: null, go: { code: 'type Subject struct{}' } })),
      []
    );
    expect(text).toContain('```go\ntype Subject struct{}\n```');
    expect(text).not.toContain('### Python');
    expect(warnSpy).toHaveBeenCalledWith(
      'pattern-details-formatter',
      expect.stringContaining('python'),
      expect.objectContaining({ patternId: 'observer' })
    );
  });

  it('ignores a pattern without examples silently', () => {
    const text = formatPatternDetailsText(row(undefined), []);
    expect(text).not.toContain('Code Examples');
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
