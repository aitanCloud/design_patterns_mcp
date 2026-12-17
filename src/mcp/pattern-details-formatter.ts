/**
 * Formats pattern detail responses for MCP tools.
 */

import { parseTags, parseArrayProperty } from '../utils/parse-tags.js';
import type { PatternExample, PatternImplementation, PatternRow } from './types.js';
import { logger } from '../services/logger.js';
import { toError } from '../utils/type-guards.js';

function isRenderableExample(
  value: unknown
): value is Pick<PatternExample, 'code' | 'description'> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { code?: unknown }).code === 'string'
  );
}

/**
 * The "Code Examples" section (SPEC FR-3). Malformed JSON, or an entry without string `code`, is
 * logged with the pattern id and skipped, so one bad entry never hides the others or fails the
 * tool.
 */
function formatExamples(pattern: PatternRow): string {
  if (!pattern.examples) return '';

  let examples: unknown;
  try {
    examples = JSON.parse(pattern.examples);
  } catch (error) {
    logger.warn(
      'pattern-details-formatter',
      `Malformed examples JSON for pattern ${pattern.id}; examples omitted`,
      toError(error)
    );
    return '';
  }
  if (typeof examples !== 'object' || examples === null || Array.isArray(examples)) {
    logger.warn(
      'pattern-details-formatter',
      `Examples for pattern ${pattern.id} are not an object keyed by language; examples omitted`,
      { patternId: pattern.id }
    );
    return '';
  }

  let text = '';
  for (const [lang, example] of Object.entries(examples as Record<string, unknown>)) {
    if (!isRenderableExample(example)) {
      logger.warn(
        'pattern-details-formatter',
        `Example "${lang}" of pattern ${pattern.id} has no code; skipped`,
        { patternId: pattern.id, language: lang }
      );
      continue;
    }
    text += `\n### ${lang.charAt(0).toUpperCase() + lang.slice(1)}\n`;
    if (example.description) {
      text += `${example.description}\n\n`;
    }
    text += `\`\`\`${lang}\n${example.code}\n\`\`\`\n`;
  }

  return text === '' ? '' : `\n\n**Code Examples:**\n${text}`;
}

export function formatPatternDetailsText(
  pattern: PatternRow,
  implementations: PatternImplementation[]
): string {
  const examplesText = formatExamples(pattern);

  return (
    `# ${pattern.name} (${pattern.category})\n\n` +
    `**Description:** ${pattern.description ?? 'No description available'}\n\n` +
    `**When to Use:** ${parseArrayProperty(pattern.when_to_use).join(', ')}\n\n` +
    `**Benefits:** ${parseArrayProperty(pattern.benefits).join(', ')}\n\n` +
    `**Drawbacks:** ${parseArrayProperty(pattern.drawbacks).join(', ')}\n\n` +
    `**Use Cases:** ${parseArrayProperty(pattern.use_cases).join(', ')}\n\n` +
    `**Complexity:** ${pattern.complexity ?? 'Unknown'}\n\n` +
    `**Tags:** ${parseTags(pattern.tags).join(', ')}\n` +
    examplesText +
    (implementations.length > 0
      ? `\n\n**Implementations:**\n` +
        implementations
          .map(
            impl =>
              `\n### ${impl.language}\n\`\`\`${impl.language.toLowerCase()}\n${impl.code}\n\`\`\`\n${impl.explanation}`
          )
          .join('\n')
      : '')
  );
}
