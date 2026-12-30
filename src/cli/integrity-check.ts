#!/usr/bin/env node
/**
 * Pattern Relationship Integrity Check CLI
 * Verifies all pattern relationships are valid. Exits 1 when a check fails, cannot run, or its
 * repair cannot be saved; with --json, stdout is one JSON document, or empty when
 * --schema fails first (SPEC BR-27).
 */
import { DatabaseManager } from '../services/database-manager.js';
import { RelationshipIntegrityChecker } from '../services/relationship-integrity-checker.js';
import { validatePatternFile, formatValidationResult } from '../utils/pattern-schema-validation.js';
import { toError } from '../utils/type-guards.js';
import fs from 'fs';
import path from 'path';
import { resolveDatabasePathFromEnv, resolvePatternsPath } from '../core/path-resolver.js';

interface CLIOptions {
  fix: boolean;
  verbose: boolean;
  schemaCheck: boolean;
  jsonOutput: boolean;
}

async function main(): Promise<boolean> {
  const options: CLIOptions = parseArguments();

  const db = new DatabaseManager({
    filename: resolveDatabasePathFromEnv(),
    options: { fileMustExist: true, readonly: !options.fix },
  });
  await db.initialize();

  try {
    if (options.schemaCheck && !runSchemaValidation(options)) return false;
    return await runIntegrityCheck(db, options);
  } finally {
    // With --fix this writes the file back, which is what saves the repair.
    await db.close();
  }
}

function parseArguments(): CLIOptions {
  const args = process.argv.slice(2);
  return {
    fix: args.includes('--fix'),
    verbose: args.includes('--verbose') || args.includes('-v'),
    schemaCheck: args.includes('--schema') || args.includes('-s'),
    jsonOutput: args.includes('--json'),
  };
}

/** Whether every catalog file is valid. With --json the report goes to stderr. */
function runSchemaValidation({ verbose, jsonOutput }: CLIOptions): boolean {
  const print = jsonOutput ? console.error : console.log;
  print('Running schema validation...');
  print('');

  const patternsPath = resolvePatternsPath(import.meta.url);
  const files = fs.readdirSync(patternsPath).filter(f => f.endsWith('.json'));

  let totalErrors = 0;
  let totalWarnings = 0;
  const results: Array<{ file: string; valid: boolean; errors: number; warnings: number }> = [];

  for (const file of files) {
    const filePath = path.join(patternsPath, file);
    const content = fs.readFileSync(filePath, 'utf-8');
    const result = validatePatternFile(filePath, content);

    if (verbose || !result.valid) {
      print(formatValidationResult(result, file));
      print('');
    }

    totalErrors += result.errors.length;
    totalWarnings += result.warnings.length;
    results.push({
      file,
      valid: result.valid,
      errors: result.errors.length,
      warnings: result.warnings.length,
    });
  }

  print('═'.repeat(50));
  print('SCHEMA VALIDATION SUMMARY');
  print('═'.repeat(50));
  print(`Total files: ${files.length}`);
  print(`Valid: ${results.filter(r => r.valid).length}`);
  print(`Invalid: ${results.filter(r => !r.valid).length}`);
  print(`Total errors: ${totalErrors}`);
  print(`Total warnings: ${totalWarnings}`);
  print('');

  if (totalErrors > 0) {
    print('Schema validation FAILED');
  } else if (verbose) {
    print('Schema validation passed');
  }

  return totalErrors === 0;
}

/** Whether the relationships are valid, after the repair when --fix is given. */
async function runIntegrityCheck(db: DatabaseManager, options: CLIOptions): Promise<boolean> {
  const checker = new RelationshipIntegrityChecker(db);
  const result = await checker.checkIntegrity();

  if (options.jsonOutput) {
    if (!result.valid && options.fix) await checker.fixBrokenReferences();
    const final = options.fix ? await checker.checkIntegrity() : result;
    console.log(JSON.stringify(final, null, 2));
    return final.valid;
  }

  console.log('Running relationship integrity check...');
  console.log('');

  console.log(checker.formatReport(result));
  console.log('');

  if (result.brokenReferences.length > 0 && options.fix) {
    console.log('Fixing broken references...');
    const fixResult = await checker.fixBrokenReferences();
    console.log(`Fixed: ${fixResult.fixed}`);
    console.log(`Failed: ${fixResult.failed}`);

    if (fixResult.errors.length > 0) {
      console.log('');
      console.log('Errors:');
      for (const error of fixResult.errors) {
        console.log(`  - ${error}`);
      }
    }

    console.log('');
    console.log('Running check again to verify...');
    const recheck = await checker.checkIntegrity();
    console.log(
      recheck.valid ? 'All issues fixed!' : 'Some issues remain. Consider manual review.'
    );
    return recheck.valid;
  }

  if (!result.valid) {
    console.log('Integrity check FAILED');
    console.log('');
    console.log('To fix automatically, run:');
    console.log('  bun run integrity-check --fix');
    return false;
  }

  console.log(`Check completed in ${result.duration}ms`);
  return true;
}

main().then(
  ok => {
    process.exitCode = ok ? 0 : 1;
  },
  (error: unknown) => {
    console.error('Integrity check failed:', toError(error).message);
    process.exitCode = 1;
  }
);
