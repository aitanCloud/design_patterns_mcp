/**
 * SPEC FR-7: the gate's database build never leaves a half-built database behind. A step
 * that fails or times out after `migrate` created the file must not make every later run
 * skip setup and test against a database with missing seed data or embeddings.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildDatabase } from '../global-setup.js';

describe('global setup database build (FR-7)', () => {
  let dir: string;
  let db: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'gsetup-'));
    db = path.join(dir, 'design-patterns.db');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('removes the partial database when a later step fails, so the next run rebuilds it', () => {
    const ran: string[] = [];
    const failingAtSeed = (label: string): void => {
      ran.push(label);
      writeFileSync(db, 'partial'); // migrate (and seed, before it dies) write the file
      if (label.includes('seed')) throw new Error('[global-setup] db setup: seed failed');
    };

    expect(() => buildDatabase(db, failingAtSeed)).toThrow('seed failed');
    expect(ran).toEqual(['db setup: migrate', 'db setup: seed']);
    expect(existsSync(db)).toBe(false);

    const ok = (label: string): void => {
      writeFileSync(db, `built through ${label}`);
    };
    buildDatabase(db, ok);
    expect(readFileSync(db, 'utf8')).toBe('built through db setup: setup-relationships');
  });

  it('fails, and leaves nothing, when every step passes but no database appears', () => {
    expect(() => buildDatabase(db, () => undefined)).toThrow(/does not exist/);
    expect(existsSync(db)).toBe(false);
  });
});
