/**
 * Stateless HTTP tool handlers (reusable across server instances). Each delegates to the
 * transport-independent implementation the stdio server uses (SPEC BR-21).
 */

import type { DatabaseManager } from '../services/database-manager.js';
import type { MCPRateLimiter } from '../utils/rate-limiter.js';
import type { SearchMediator } from '../handlers/search-mediator.js';
import { CANONICAL_TOOL_DEFINITIONS } from './canonical-tools.js';
import {
  runCountPatternsTool,
  runFindPatternsTool,
  runSearchPatternsTool,
} from './tool-handlers.js';

export function createHttpToolHandlers(
  db: DatabaseManager,
  searchMediator: SearchMediator,
  _rateLimiter: MCPRateLimiter
) {
  return {
    tools: CANONICAL_TOOL_DEFINITIONS,
    handleFindPatterns: (args: unknown) => runFindPatternsTool(searchMediator, args),
    handleSearchPatterns: (args: unknown) => runSearchPatternsTool(searchMediator, args),
    handleCountPatterns: (args: unknown) => runCountPatternsTool(db, args),
  };
}
