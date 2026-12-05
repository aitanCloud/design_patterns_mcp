// Test setup file
import { beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, existsSync, copyFileSync } from 'fs';
import { join } from 'path';

interface TestCache {
  clear(): void;
}

interface TestDatabaseManager {
  close(): Promise<void>;
}

declare global {
  // eslint-disable-next-line no-var
  var testCache: TestCache | undefined;
  // eslint-disable-next-line no-var
  var testDatabaseManager: TestDatabaseManager | undefined;
}

const TEST_TEMP_ROOT = join(__dirname, 'temp');
const MAIN_DB_PATH = join(__dirname, '..', 'data', 'design-patterns.db');

// SPEC FR-7: this setup file runs once per test file, in parallel workers. Each run
// gets its own directory and database copy and removes only that directory, so one
// file's teardown can never truncate or delete the database another file is loading.
mkdirSync(TEST_TEMP_ROOT, { recursive: true });
const TEST_DATA_DIR = mkdtempSync(join(TEST_TEMP_ROOT, 'run-'));
const TEST_DB_PATH = join(TEST_DATA_DIR, 'test-patterns.db');

beforeAll(() => {
  // Copy main database to this file's private location if it exists
  if (existsSync(MAIN_DB_PATH)) {
    copyFileSync(MAIN_DB_PATH, TEST_DB_PATH);
  }

  // Set test environment variable
  process.env.NODE_ENV = 'test';
  process.env.TEST_DB_PATH = TEST_DB_PATH;
});

// Reset test environment before each test
beforeEach(() => {
  // Clear any test-specific caches
  if (globalThis.testCache) {
    globalThis.testCache.clear();
  }
});

// Clean up after tests
afterAll(async () => {
  if (globalThis.testDatabaseManager) {
    try {
      await globalThis.testDatabaseManager.close();
    } catch {
      // Ignore close errors during teardown
    }
  }

  // Brief yield so file handles can close before rmSync
  await new Promise(resolve => setTimeout(resolve, 50));

  if (existsSync(TEST_DATA_DIR)) {
    try {
      rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    } catch {
      // Non-fatal: temp dir may still be locked on some platforms
    }
  }

  delete process.env.TEST_DB_PATH;
});