/**
 * Transport-independent implementations of the search and count tools (SPEC BR-21).
 * The stdio server (`src/mcp-server.ts`) and the exported HTTP handlers
 * (`createHttpToolHandlers`) both call these, so the two cannot drift.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { DatabaseManager } from '../services/database-manager.js';
import type { SearchMediator, SearchStrategy } from '../handlers/search-mediator.js';
import { InputValidator } from '../utils/input-validation.js';
import { toError } from '../utils/type-guards.js';
import {
  buildPatternRequest,
  formatFindPatternsResult,
  formatSearchResultsFromRecommendations,
} from './tool-formatters.js';

type Database = Pick<DatabaseManager, 'query' | 'queryOne'>;

function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

/** `find_patterns`: ranked recommendations for a problem description (FR-1). */
export async function runFindPatternsTool(
  searchMediator: SearchMediator,
  args: unknown
): Promise<CallToolResult> {
  const validatedArgs = InputValidator.validateFindPatternsArgs(args);
  const request = buildPatternRequest(validatedArgs.query, {
    categories: validatedArgs.categories,
    maxResults: validatedArgs.maxResults,
    programmingLanguage: validatedArgs.programmingLanguage,
  });
  const recommendations = await searchMediator.search(request);
  return textResult(formatFindPatternsResult(recommendations));
}

/** `search_patterns`: keyword, semantic or hybrid search (FR-2). */
export async function runSearchPatternsTool(
  searchMediator: SearchMediator,
  args: unknown
): Promise<CallToolResult> {
  const validatedArgs = InputValidator.validateSearchPatternsArgs(args);
  const request = buildPatternRequest(validatedArgs.query, { maxResults: validatedArgs.limit });
  const searchResult = await searchMediator.searchByType(
    request,
    validatedArgs.searchType as SearchStrategy
  );
  return textResult(
    formatSearchResultsFromRecommendations(
      validatedArgs.query,
      searchResult.searchTypeUsed,
      searchResult.degraded,
      searchResult.recommendations
    )
  );
}

/**
 * `count_patterns`: the total, optionally per category (FR-4). A database failure is an
 * McpError(InternalError) naming the cause; a bad input keeps the validator's error (BR-2).
 */
export function runCountPatternsTool(db: Database, args: unknown): CallToolResult {
  const validatedArgs = InputValidator.validateCountPatternsArgs(args);
  try {
    const totalResult = db.queryOne<{ total: number }>('SELECT COUNT(*) as total FROM patterns');
    const total = totalResult?.total ?? 0;
    if (!validatedArgs.includeDetails) {
      return textResult(`Total design patterns in database: **${total}**`);
    }
    const breakdown = db.query<{ category: string; count: number }>(
      'SELECT category, COUNT(*) as count FROM patterns GROUP BY category ORDER BY count DESC'
    );
    return textResult(
      `## Total Design Patterns: ${total}\n\n` +
        `### Breakdown by Category:\n` +
        breakdown.map(item => `- **${item.category}**: ${item.count} patterns`).join('\n') +
        '\n\n' +
        `*Total patterns from all sources: ${total}*`
    );
  } catch (error) {
    throw new McpError(ErrorCode.InternalError, `Pattern count failed: ${toError(error).message}`);
  }
}
