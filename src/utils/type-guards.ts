/**
 * Type Guards and Runtime Type Checking Utilities
 * Provides comprehensive type guards for runtime safety
 */

/**
 * A caught value as an `Error`: an `Error` unchanged, anything else wrapped with its string
 * form. The one helper for logging or rethrowing a `catch` value (SPEC §9).
 */
export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Type guard for checking if a value is a non-null object
 */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Type guard for checking if a value is a string
 */
export function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/**
 * Type guard for checking if a value is a number
 */
export function isNumber(value: unknown): value is number {
  return typeof value === 'number' && !isNaN(value);
}

/**
 * Type guard for checking if a value is an array
 */
export function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/**
 * Type guard for checking if a value is an array with specific item type
 */
export function isTypedArray<T>(
  value: unknown,
  itemGuard: (item: unknown) => item is T
): value is T[] {
  return Array.isArray(value) && value.every(itemGuard);
}

/**
 * Type guard for Pattern objects
 */
export interface PatternData {
  id: string;
  name: string;
  category: string;
  description: string;
  complexity?: string;
  tags?: string[];
  when_to_use?: string[];
  benefits?: string[];
  drawbacks?: string[];
  use_cases?: string[];
}

export function isPatternData(value: unknown): value is PatternData {
  return (
    isObject(value) &&
    isString(value.id) &&
    isString(value.name) &&
    isString(value.category) &&
    isString(value.description) &&
    (value.complexity === undefined || isString(value.complexity)) &&
    (value.tags === undefined || isTypedArray(value.tags, isString)) &&
    (value.when_to_use === undefined || isTypedArray(value.when_to_use, isString)) &&
    (value.benefits === undefined || isTypedArray(value.benefits, isString)) &&
    (value.drawbacks === undefined || isTypedArray(value.drawbacks, isString)) &&
    (value.use_cases === undefined || isTypedArray(value.use_cases, isString))
  );
}
