/**
 * Pattern Data Seeder for Design Patterns MCP Server
 * Loads pattern data from JSON files and seeds the database
 */
import { DatabaseManager } from './database-manager.js';
import { Pattern } from '../models/pattern.js';
import { logger } from './logger.js';
import { toError, isObject } from '../utils/type-guards.js';
import { extractPatternEntries, validatePattern } from '../utils/pattern-schema-validation.js';
import fs from 'fs';
import path from 'path';
import { resolvePatternsPath } from '../core/path-resolver.js';

interface SeederConfig {
  patternsPath: string;
  skipExisting: boolean;
}

interface RawRelationship {
  targetPatternId?: string;
  target_pattern_id?: string;
  patternId?: string;
  name?: string;
  type?: string;
  strength?: number;
  description?: string;
}

interface RawImplementation {
  language?: string;
  approach?: string;
  code?: string;
  explanation?: string;
  dependencies?: string[];
}

type PatternRow = Array<string | null>;

export class PatternSeeder {
  private db: DatabaseManager;
  private config: SeederConfig;
  /** What the running seedAll() could not seed. */
  private errors: string[] = [];

  constructor(db: DatabaseManager, config: SeederConfig) {
    this.db = db;
    this.config = config;
  }

  /**
   * Seed all pattern data. Never rejects. A catalog file, pattern, implementation or relationship
   * that fails is logged and listed in `errors` (`success: false`) and the rest is still seeded
   * (SPEC BR-26). A relationship whose target does not exist is a warning, not a failure.
   */
  seedAll(): Promise<SeederResult> {
    this.errors = [];
    let totalPatterns = 0;
    let totalImplementations = 0;
    let totalRelationships = 0;

    try {
      // Get all pattern JSON files
      const patternFiles = this.getPatternFiles();

      // First pass: Load all patterns and collect relationships
      const allPatterns: Array<{
        id: string;
        row: PatternRow;
        implementations: RawImplementation[];
      }> = [];
      const allRelationships: Array<{
        sourceId: string;
        relationship: unknown;
      }> = [];

      for (const file of patternFiles) {
        const loadedData = this.loadPatternFile(file);
        if (loadedData === null) continue;

        const patternsList = extractPatternEntries(loadedData);
        if (!patternsList) {
          this.recordFailure(
            `Skipping pattern file ${file}`,
            new Error('expected a list of patterns, { "patterns": [...] } or one pattern')
          );
          continue;
        }

        for (const pattern of patternsList) {
          const schemaResult = validatePattern(pattern);
          if (!this.isValidPattern(pattern)) {
            this.recordFailure(
              `Skipping invalid pattern in file ${file}`,
              new Error(schemaResult.errors.map(e => e.message).join(', '))
            );
            continue;
          }

          if (!schemaResult.valid) {
            logger.warn('pattern-seeder', `Schema validation warnings in file ${file}`, {
              errors: schemaResult.errors.map(e => `${e.field}: ${e.message}`),
              warnings: schemaResult.warnings.map(w => `${w.field}: ${w.message}`),
            });
          }

          // Checked here, not when inserted, so a run that finds the pattern stored reports it too
          let row: PatternRow;
          try {
            row = this.patternRow(pattern);
          } catch (error) {
            this.recordFailure(`Skipping pattern ${pattern.id} in file ${file}`, error);
            continue;
          }

          const implementations = this.listOf(
            pattern.implementations,
            'implementations',
            pattern.id
          ).filter((entry): entry is RawImplementation => {
            try {
              this.assertImplementation(entry);
              return true;
            } catch (error) {
              this.recordFailure(`Skipping an implementation of pattern ${pattern.id}`, error);
              return false;
            }
          });
          allPatterns.push({ id: pattern.id, row, implementations });

          // Legacy relatedPatterns format: a name or id, or a whole pattern object
          const related = pattern.relatedPatterns ?? pattern.related_patterns;
          for (const rel of this.listOf(related, 'relatedPatterns', pattern.id)) {
            const target = isObject(rel) ? (rel.id ?? rel.name) : rel;
            allRelationships.push({ sourceId: pattern.id, relationship: target });
          }

          // New relationships format
          for (const rel of this.listOf(pattern.relationships, 'relationships', pattern.id)) {
            allRelationships.push({ sourceId: pattern.id, relationship: rel });
          }
        }
      }

      if (allPatterns.length === 0) {
        throw new Error(`No patterns found in ${this.config.patternsPath}`);
      }

      // Second pass: Insert all patterns with their implementations. Most catalog ids are defined
      // in two files; the first definition the database accepts is the whole pattern. A pattern
      // that `skipExisting` keeps is left as it is, implementations included.
      const stored = new Set<string>();
      this.db.transaction(() => {
        for (const { id, row, implementations } of allPatterns) {
          if (stored.has(id)) continue;
          try {
            const inserted = this.insertPattern(id, row);
            stored.add(id);
            if (!inserted) continue;
          } catch (error) {
            this.recordFailure(`Failed to insert pattern ${id}`, error);
            continue;
          }
          totalPatterns++;
          for (const implementation of implementations) {
            if (this.insertImplementation(id, implementation)) totalImplementations++;
          }
        }
      });

      // Third pass: Insert all relationships (after all patterns exist)
      this.db.transaction(() => {
        for (const { sourceId, relationship } of allRelationships) {
          if (this.insertRelationship(sourceId, relationship)) totalRelationships++;
        }
      });

      const success = this.errors.length === 0;
      const counts = `${totalPatterns} patterns, ${totalImplementations} implementations, and ${totalRelationships} relationships`;
      return Promise.resolve({
        success,
        message: success
          ? `Successfully seeded ${counts}`
          : `Seeded ${counts}, with ${this.errors.length} errors`,
        errors: this.errors,
        totalPatterns,
        totalImplementations,
        totalRelationships,
      });
    } catch (error) {
      this.recordFailure('Seeding failed', error);
      return Promise.resolve({
        success: false,
        message: `Seeding failed: ${toError(error).message}`,
        errors: this.errors,
      });
    }
  }

  /** Log a failure with its cause and keep it for the result's `errors`. */
  private recordFailure(what: string, error: unknown): void {
    const cause = toError(error);
    logger.error('pattern-seeder', what, cause);
    this.errors.push(`${what}: ${cause.message}`);
  }

  /** A pattern's optional list field; a value that is not a list is recorded as a failure. */
  private listOf(value: unknown, field: string, patternId: string): unknown[] {
    if (value === undefined || value === null) return [];
    if (Array.isArray(value)) return value as unknown[];
    this.recordFailure(
      `Skipping ${field} of pattern ${patternId}`,
      new Error(`expected a list, got ${typeof value}`)
    );
    return [];
  }

  /** Throws unless every field that is set has the type; names the field, not its content. */
  private assertFields(
    entry: Record<string, unknown>,
    fields: string[],
    type: 'string' | 'number'
  ): void {
    for (const field of fields) {
      const value = entry[field];
      if (value !== undefined && value !== null && typeof value !== type) {
        throw new Error(`${field} must be a ${type}, got ${typeof value}`);
      }
    }
  }

  private assertImplementation(entry: unknown): asserts entry is RawImplementation {
    if (!isObject(entry) || Array.isArray(entry)) throw new Error('expected an object');
    this.assertFields(entry, ['language', 'approach', 'code', 'explanation'], 'string');
    const dependencies = entry.dependencies ?? [];
    if (!Array.isArray(dependencies) || dependencies.some(name => typeof name !== 'string')) {
      throw new Error('dependencies must be a list of strings');
    }
  }

  /**
   * Type guard for Pattern
   */
  private isValidPattern(data: unknown): data is Pattern {
    if (!isObject(data)) return false;

    // Check required fields based on Pattern interface
    const requiredFields = ['id', 'name', 'category', 'description'];
    const candidate = data;
    for (const field of requiredFields) {
      if (!(field in candidate) || typeof candidate[field] !== 'string') {
        return false;
      }
    }

    return true;
  }

  /** The pattern's column values, in `insertPattern` order. Throws on a wrong type or date. */
  private patternRow(pattern: Pattern): PatternRow {
    const complexity: unknown = pattern.complexity;
    if (typeof complexity !== 'string') {
      throw new Error(`complexity must be a string, got ${typeof complexity}`);
    }
    const timestamp = (field: 'createdAt' | 'updatedAt'): string => {
      const date = pattern[field] ? new Date(pattern[field]) : new Date();
      if (Number.isNaN(date.getTime())) throw new Error(`${field} is not a date`);
      return date.toISOString();
    };

    return [
      pattern.id,
      pattern.name,
      pattern.category,
      pattern.description,
      JSON.stringify(pattern.when_to_use || []),
      JSON.stringify(pattern.benefits || []),
      JSON.stringify(pattern.drawbacks || []),
      JSON.stringify(pattern.use_cases || []),
      complexity,
      JSON.stringify(pattern.tags || []),
      pattern.examples ? JSON.stringify(pattern.examples) : null,
      timestamp('createdAt'),
      timestamp('updatedAt'),
    ];
  }

  /** Insert a pattern. False when it exists and `skipExisting` keeps it; a refused row throws. */
  private insertPattern(id: string, row: PatternRow): boolean {
    if (this.config.skipExisting) {
      const existing = this.db.queryOne<{ id: string }>('SELECT id FROM patterns WHERE id = ?', [
        id,
      ]);
      if (existing) {
        return false; // Skip existing
      }
    }

    const sql = `
      INSERT OR REPLACE INTO patterns (
        id, name, category, description, when_to_use, benefits,
        drawbacks, use_cases, complexity, tags, examples, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    this.db.execute(sql, row);
    return true;
  }

  /**
   * Insert an implementation of a pattern this run inserted.
   */
  private insertImplementation(patternId: string, implementation: RawImplementation): boolean {
    try {
      const sql = `
        INSERT INTO pattern_implementations (
          id, pattern_id, language, approach, code, explanation,
          dependencies, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `;

      const params = [
        crypto.randomUUID(),
        patternId,
        implementation.language ?? 'unknown',
        implementation.approach ?? 'default',
        implementation.code ?? '',
        implementation.explanation ?? '',
        JSON.stringify(implementation.dependencies ?? []),
        new Date().toISOString(),
      ];

      this.db.execute(sql, params);
      return true;
    } catch (error) {
      this.recordFailure(`Failed to insert implementation for pattern ${patternId}`, error);
      return false;
    }
  }

  /**
   * Insert a pattern relationship
   */
  private insertRelationship(sourcePatternId: string, entry: unknown): boolean {
    try {
      let targetPatternId: string | undefined;
      let type: string;
      let strength: number;
      let description: string;

      // Handle different relationship formats
      if (typeof entry === 'string') {
        // Legacy format: the entry is the target pattern's name or id
        targetPatternId = entry;
        type = 'related';
        strength = 1.0;
        description = `Related to ${entry}`;
      } else if (isObject(entry)) {
        // New format: the entry is an object
        const targets = ['targetPatternId', 'target_pattern_id', 'patternId', 'name'];
        this.assertFields(entry, [...targets, 'type', 'description'], 'string');
        this.assertFields(entry, ['strength'], 'number');
        const relationship: RawRelationship = entry;
        targetPatternId =
          relationship.targetPatternId ??
          relationship.target_pattern_id ??
          relationship.patternId ??
          relationship.name;
        type = relationship.type ?? 'related';
        strength = relationship.strength ?? 1.0;
        description = relationship.description ?? `Related to ${String(targetPatternId)}`;
      } else {
        throw new Error(`expected a pattern name, id or object, got ${String(entry)}`);
      }

      // Find target pattern ID by name if needed
      let actualTargetId: string;
      if (typeof targetPatternId === 'string' && targetPatternId.length > 0) {
        // Check if it's already an ID (assume IDs don't contain spaces and are lowercase)
        const isId = /^[a-z0-9_-]+$/.test(targetPatternId) && !targetPatternId.includes(' ');

        if (!isId) {
          // It's a pattern name, find the ID
          const targetPattern = this.db.queryOne<{ id: string }>(
            'SELECT id FROM patterns WHERE name = ?',
            [targetPatternId]
          );

          if (!targetPattern) {
            logger.warn(
              'pattern-seeder',
              `Target pattern not found: ${targetPatternId} (referenced by ${sourcePatternId})`
            );
            return false;
          }
          actualTargetId = targetPattern.id;
        } else {
          // Assume it's already an ID - but verify it exists
          actualTargetId = targetPatternId;
          const targetPatternExists = this.db.queryOne<{ id: string }>(
            'SELECT id FROM patterns WHERE id = ?',
            [actualTargetId]
          );
          if (!targetPatternExists) {
            logger.warn(
              'pattern-seeder',
              `Target pattern ID not found: ${actualTargetId} (referenced by ${sourcePatternId})`
            );
            return false;
          }
        }
      } else {
        throw new Error('no target pattern id or name');
      }

      // Check if relationship already exists
      const existing = this.db.queryOne<{ id: string }>(
        'SELECT id FROM pattern_relationships WHERE source_pattern_id = ? AND target_pattern_id = ?',
        [sourcePatternId, actualTargetId]
      );

      if (existing) {
        return false; // Skip duplicate
      }

      const sql = `
        INSERT INTO pattern_relationships (
          id, source_pattern_id, target_pattern_id, type,
          strength, description, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `;

      const params = [
        crypto.randomUUID(),
        sourcePatternId,
        actualTargetId,
        type,
        strength,
        description,
        new Date().toISOString(),
      ];

      this.db.execute(sql, params);
      return true;
    } catch (error) {
      this.recordFailure(`Failed to insert relationship for pattern ${sourcePatternId}`, error);
      return false;
    }
  }

  /**
   * The catalog's JSON files, by name: the first file to define an id wins (`skipExisting`), so
   * the order must not depend on the file system. An unreadable directory throws.
   */
  private getPatternFiles(): string[] {
    return fs
      .readdirSync(this.config.patternsPath)
      .filter(file => file.endsWith('.json'))
      .sort()
      .map(file => path.join(this.config.patternsPath, file));
  }

  /**
   * The parsed file, or null when it cannot be read or parsed (recorded as a failure).
   */
  private loadPatternFile(filePath: string): object | null {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!isObject(parsed)) {
        throw new Error(`expected an object or array, got ${typeof parsed}`);
      }
      return parsed;
    } catch (error) {
      this.recordFailure(`Failed to load pattern file ${filePath}`, error);
      return null;
    }
  }
}

interface SeederResult {
  /** False when anything in the catalog could not be read or stored; `errors` says what. */
  success: boolean;
  message: string;
  errors: string[];
  totalPatterns?: number;
  totalImplementations?: number;
  totalRelationships?: number;
}

// Default seeder configuration
const DEFAULT_SEEDER_CONFIG: SeederConfig = {
  patternsPath: resolvePatternsPath(import.meta.url),
  skipExisting: true,
};

// Factory function for creating seeder
export function createPatternSeeder(
  db: DatabaseManager,
  config?: Partial<SeederConfig>
): PatternSeeder {
  const finalConfig = { ...DEFAULT_SEEDER_CONFIG, ...config };
  return new PatternSeeder(db, finalConfig);
}
