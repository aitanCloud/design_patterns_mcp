/**
 * BR-21: the stdio server and the exported HTTP handlers run one implementation of each
 * search/count tool (`src/mcp/tool-handlers.ts`), so they cannot drift. Before, the HTTP copy
 * let a database failure in count_patterns escape as a raw Error instead of the server's
 * McpError(InternalError, "Pattern count failed: ...").
 */
import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { createHttpToolHandlers } from '../../src/mcp/http-tool-handlers.js';

const projectRoot = path.resolve(import.meta.dirname, '../..');

function textOf(result: { content: Array<{ type: string; text?: string }> }): string | undefined {
  return result.content[0]?.text;
}

function handlersWith(db: { queryOne: unknown; query: unknown }) {
  return createHttpToolHandlers(db as never, {} as never, {} as never);
}

describe('shared MCP tool handlers (SPEC BR-21)', () => {
  it('HTTP count_patterns reports a database failure as McpError InternalError, like stdio', () => {
    const db = {
      queryOne: vi.fn(() => {
        throw new Error('disk I/O error');
      }),
      query: vi.fn(),
    };
    let caught: unknown;
    try {
      handlersWith(db).handleCountPatterns({});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).code).toBe(ErrorCode.InternalError);
    expect((caught as McpError).message).toContain('Pattern count failed: disk I/O error');
  });

  it('count_patterns text: total and per-category breakdown', () => {
    const db = {
      queryOne: vi.fn(() => ({ total: 3 })),
      query: vi.fn(() => [
        { category: 'GoF', count: 2 },
        { category: 'Cloud', count: 1 },
      ]),
    };
    const handlers = handlersWith(db);
    expect(textOf(handlers.handleCountPatterns({}))).toBe(
      'Total design patterns in database: **3**'
    );
    expect(textOf(handlers.handleCountPatterns({ includeDetails: true }))).toBe(
      '## Total Design Patterns: 3\n\n### Breakdown by Category:\n' +
        '- **GoF**: 2 patterns\n- **Cloud**: 1 patterns\n\n*Total patterns from all sources: 3*'
    );
  });

  it('the stdio server delegates to the shared handlers instead of keeping copies', () => {
    const server = readFileSync(path.join(projectRoot, 'src/mcp-server.ts'), 'utf-8');
    const http = readFileSync(path.join(projectRoot, 'src/mcp/http-tool-handlers.ts'), 'utf-8');
    for (const source of [server, http]) {
      expect(source).toContain('runFindPatternsTool');
      expect(source).toContain('runSearchPatternsTool');
      expect(source).toContain('runCountPatternsTool');
      expect(source).not.toContain('SELECT COUNT(*) as total FROM patterns');
      expect(source).not.toContain('formatSearchResultsFromRecommendations(');
    }
  });
});
