/**
 * D5: DatabaseManager file failure paths.
 * SPEC BR-5: a read-only (or fileMustExist) database whose file is missing fails at
 * initialize() naming the path, instead of silently starting empty.
 * SPEC BR-6: writing the database back on close() is atomic; a failed write leaves
 * the previous file intact and no temp file behind, and the error is logged + rethrown.
 */
import fs from 'fs';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseManager } from '../../src/services/database-manager.js';
import { logger } from '../../src/services/logger.js';

describe('DatabaseManager file safety', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'dbm-safety-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('BR-5: refuses to open a missing file read-only', async () => {
    const file = path.join(dir, 'missing.db');
    const db = new DatabaseManager({ filename: file, options: { readonly: true } });

    await expect(db.initialize()).rejects.toThrow(`Database file does not exist: ${file}`);
  });

  it('BR-5: refuses to open a missing file when fileMustExist is set', async () => {
    const file = path.join(dir, 'missing.db');
    const db = new DatabaseManager({ filename: file, options: { fileMustExist: true } });

    await expect(db.initialize()).rejects.toThrow(`Database file does not exist: ${file}`);
  });

  it('still creates a new writable database when the file is missing', async () => {
    const file = path.join(dir, 'new.db');
    const db = new DatabaseManager({ filename: file });
    await db.initialize();
    db.execute('CREATE TABLE t (x INTEGER)');
    await db.close();

    expect(readFileSync(file).length).toBeGreaterThan(0);
    expect(readdirSync(dir)).toEqual(['new.db']);
  });

  it('BR-6: a failed write-back leaves the previous file intact and no temp file', async () => {
    const file = path.join(dir, 'data.db');
    const first = new DatabaseManager({ filename: file });
    await first.initialize();
    first.execute('CREATE TABLE t (x INTEGER)');
    first.execute('INSERT INTO t VALUES (1)');
    await first.close();
    const before = readFileSync(file);

    const second = new DatabaseManager({ filename: file });
    await second.initialize();
    second.execute('INSERT INTO t VALUES (2)');

    const realWriteFile = fs.promises.writeFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (target, _data) => {
      // Simulate a disk that fills up part-way through the write.
      await realWriteFile(target, 'partial');
      throw new Error('ENOSPC: no space left on device');
    });
    const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    await expect(second.close()).rejects.toThrow('ENOSPC');

    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readdirSync(dir)).toEqual(['data.db']);
    expect(errorLog).toHaveBeenCalled();
  });

  it('BR-6: write-back keeps the file mode of the database it replaces', async () => {
    const file = path.join(dir, 'private.db');
    const first = new DatabaseManager({ filename: file });
    await first.initialize();
    first.execute('CREATE TABLE t (x INTEGER)');
    await first.close();
    fs.chmodSync(file, 0o600);

    const second = new DatabaseManager({ filename: file });
    await second.initialize();
    second.execute('INSERT INTO t VALUES (1)');
    await second.close();

    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('BR-6: write-back through a symlink updates the target and keeps the link', async () => {
    fs.mkdirSync(path.join(dir, 'real'));
    const target = path.join(dir, 'real', 'data.db');
    const link = path.join(dir, 'link.db');
    const first = new DatabaseManager({ filename: target });
    await first.initialize();
    first.execute('CREATE TABLE t (x INTEGER)');
    await first.close();
    fs.symlinkSync(target, link);

    const second = new DatabaseManager({ filename: link });
    await second.initialize();
    second.execute('INSERT INTO t VALUES (42)');
    await second.close();

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    const reopened = new DatabaseManager({ filename: target, options: { readonly: true } });
    await reopened.initialize();
    expect(reopened.query<{ x: number }>('SELECT x FROM t')).toEqual([{ x: 42 }]);
    await reopened.close();
    expect(readdirSync(dir).sort()).toEqual(['link.db', 'real']);
  });

  it('BR-6: a symlink whose target does not exist yet is followed, not replaced', async () => {
    fs.mkdirSync(path.join(dir, 'real'));
    const target = path.join(dir, 'real', 'data.db');
    const link = path.join(dir, 'link.db');
    fs.symlinkSync(path.join('real', 'data.db'), link); // relative, dangling

    const db = new DatabaseManager({ filename: link });
    await db.initialize();
    db.execute('CREATE TABLE t (x INTEGER)');
    await db.close();

    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.statSync(target).size).toBeGreaterThan(0);
  });

  it('BR-6: the temp file is created with the old mode, never readable in between', async () => {
    const file = path.join(dir, 'private.db');
    const first = new DatabaseManager({ filename: file });
    await first.initialize();
    first.execute('CREATE TABLE t (x INTEGER)');
    await first.close();
    fs.chmodSync(file, 0o600);

    const writeFile = vi.spyOn(fs.promises, 'writeFile');
    const realRename = fs.promises.rename.bind(fs.promises);
    const tempModes: number[] = [];
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      tempModes.push(fs.statSync(from).mode & 0o777); // the temp file, just before it lands
      return realRename(from, to);
    });
    const second = new DatabaseManager({ filename: file });
    await second.initialize();
    await second.close();

    expect(writeFile).toHaveBeenCalledWith(
      expect.stringContaining('.private.db.'),
      expect.anything(),
      expect.objectContaining({ mode: 0o600, flag: 'wx' })
    );
    expect(tempModes).toEqual([0o600]);
  });

  it('BR-6: a relative dangling link is resolved from the link\'s real directory', async () => {
    // alias -> x/y, and x/y/link.db -> ../real/data.db, so the kernel means x/real/data.db.
    fs.mkdirSync(path.join(dir, 'x', 'y'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'x', 'real'));
    fs.mkdirSync(path.join(dir, 'real')); // the wrong place a string-only resolve would pick
    fs.symlinkSync(path.join('x', 'y'), path.join(dir, 'alias'));
    fs.symlinkSync(path.join('..', 'real', 'data.db'), path.join(dir, 'x', 'y', 'link.db'));

    const db = new DatabaseManager({ filename: path.join(dir, 'alias', 'link.db') });
    await db.initialize();
    db.execute('CREATE TABLE t (x INTEGER)');
    await db.close();

    expect(fs.existsSync(path.join(dir, 'x', 'real', 'data.db'))).toBe(true);
    expect(readdirSync(path.join(dir, 'real'))).toEqual([]);
  });
});

describe('DatabaseManager :memory:', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not write a file named ":memory:" when a writable in-memory database closes', async () => {
    const writeFile = vi.spyOn(fs.promises, 'writeFile');
    const db = new DatabaseManager({ filename: ':memory:' });
    await db.initialize();
    db.execute('CREATE TABLE t (x INTEGER)');
    await db.close();

    expect(writeFile).not.toHaveBeenCalled();
  });
});
